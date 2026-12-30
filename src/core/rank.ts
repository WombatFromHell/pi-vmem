import type { VmemMessageLike } from "./types.ts";

/**
 * Ported from pi-vcc `src/core/rank.ts`: which blocks earn space in a summary.
 * pi-vcc measured the difference — its LARGE bucket scored -5.0 pp against
 * full-context success, CRITICAL -2.3 pp — so selection, not just budgeting,
 * is what keeps a compacted session on task.
 *
 * Scores follow pi-vcc's shape: state changes and failures outrank narration.
 */

export type BlockKind = "error" | "edit" | "command" | "test" | "note";

export interface RankedBlock {
  readonly kind: BlockKind;
  readonly text: string;
  readonly score: number;
  /** Position in the summarized range; breaks score ties deterministically. */
  readonly index: number;
}

const SCORES: Record<BlockKind, number> = { error: 100, edit: 80, command: 60, test: 70, note: 20 };

const EDIT_TOOLS = new Set(["write", "edit", "multiedit", "apply_patch", "notebook_edit"]);
const TEST_TOOLS = new Set(["test", "vitest", "jest"]);

const argsOf = (block: Record<string, unknown>): Record<string, unknown> => {
  const args = block.arguments ?? block.input;
  return args && typeof args === "object" && !Array.isArray(args)
    ? (args as Record<string, unknown>)
    : {};
};

const textOfContent = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => {
      if (typeof b === "string") return b;
      const t = (b as { text?: unknown })?.text;
      return typeof t === "string" ? t : "";
    })
    .filter((t) => t.length > 0)
    .join("\n");
};

/** Pull the signal-bearing blocks out of a summarized range, in range order. */
export function extractBlocks(messages: readonly VmemMessageLike[]): RankedBlock[] {
  const blocks: RankedBlock[] = [];
  messages.forEach((message, index) => {
    const content = message.content;
    if (message.role === "toolResult") {
      const text = textOfContent(content).trim();
      if (message.isError && text) {
        blocks.push({ kind: "error", text, score: SCORES.error, index });
      }
      return;
    }
    if (message.role !== "assistant" || !Array.isArray(content)) return;
    for (const part of content) {
      if (!part || typeof part !== "object") continue;
      const block = part as Record<string, unknown>;
      if (block.type !== "toolCall") continue;
      const name = typeof block.name === "string" ? block.name : "";
      const args = argsOf(block);
      const command = typeof args.command === "string" ? args.command : "";
      const path = typeof args.path === "string" ? args.path : "";
      const kind: BlockKind = EDIT_TOOLS.has(name)
        ? "edit"
        : TEST_TOOLS.has(name)
          ? "test"
          : command || name === "bash"
            ? "command"
            : "note";
      const text = (command || path || name).trim();
      if (text) blocks.push({ kind, text, score: SCORES[kind], index });
    }
  });
  return blocks;
}

/**
 * Greedy selection: highest score first, earliest position on ties, each block
 * charged against the budget. Deterministic by construction — no clock, no
 * randomness, no Set iteration order.
 */
export function selectBlocks(blocks: readonly RankedBlock[], budgetChars: number): RankedBlock[] {
  const ordered = [...blocks].sort((a, b) => b.score - a.score || a.index - b.index);
  const chosen: RankedBlock[] = [];
  const seen = new Set<string>();
  let used = 0;
  for (const block of ordered) {
    // pi-vcc deduplicates repeated commands/tool calls by normalized content;
    // otherwise polling commands fill the anchor budget with copies of one line.
    const key = `${block.kind}:${block.text.replace(/\s+/g, " ").trim()}`;
    if (seen.has(key)) continue;
    const cost = block.text.length + 4;
    if (used + cost > budgetChars) continue;
    seen.add(key);
    used += cost;
    chosen.push(block);
  }
  return chosen.sort((a, b) => a.index - b.index);
}
