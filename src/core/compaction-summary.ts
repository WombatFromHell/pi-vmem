import type { VctxMessageLike } from "./types.ts";

/**
 * Deterministic compaction summary — no LLM call, byte-identical for identical
 * input. Grounding: structured summaries beat free-form ones (SS > SU by
 * 6.7-8.7 pp; TRC+SS by a further 7.7-9.7 pp, consistent across three models).
 *
 * Determinism is a cache requirement, not a style rule: any byte change at or
 * after a prompt block invalidates every block after it. So every Set is
 * sorted, no clock is read, and no counter or random suffix appears.
 */

const MAX_CARRIED_CHARS = 500;
const MAX_STATE_MESSAGES = 4;
const MAX_STATE_CHARS = 240;
const MAX_PAGED_HANDLES = 40;
const MAX_FILE_LIST = 60;
const HANDLE_RE = /\[Paged out #(obs_\d+)/g;

export interface DeterministicSummaryInput {
  readonly messagesToSummarize: readonly VctxMessageLike[];
  readonly turnPrefixMessages: readonly VctxMessageLike[];
  readonly isSplitTurn: boolean;
  readonly previousSummary?: string;
  readonly fileOps?: {
    readonly read: ReadonlySet<string>;
    readonly written: ReadonlySet<string>;
    readonly edited: ReadonlySet<string>;
  };
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      const text = (block as { text?: unknown } | null)?.text;
      return typeof text === "string" ? text : "";
    })
    .filter((text) => text.length > 0)
    .join("\n");
};

const clip = (text: string, max: number): string =>
  text.length <= max ? text : `${text.slice(0, max)}…`;

const section = (header: string, body: string[]): string =>
  [`## ${header}`, ...body].join("\n");

export function buildDeterministicSummary(input: DeterministicSummaryInput): string {
  const { messagesToSummarize, turnPrefixMessages, isSplitTurn, previousSummary, fileOps } = input;

  const task = messagesToSummarize.find((m) => m.role === "user" && textOf(m.content).trim().length > 0);
  const taskLine = task ? textOf(task.content).trim() : "(no user message in the summarized range)";

  const files: string[] = [];
  for (const [label, set] of [["edited", fileOps?.edited], ["written", fileOps?.written], ["read", fileOps?.read]] as const) {
    for (const path of [...(set ?? [])].sort()) files.push(`- ${label}: ${clip(path, 200)}`);
  }

  const toolCounts = new Map<string, number>();
  const handles: string[] = [];
  const state: string[] = [];
  if (isSplitTurn) state.push("- Summarized range ends mid-turn (partial turn); the kept tail continues it.");
  for (const message of messagesToSummarize) {
    const text = textOf(message.content);
    if (message.role === "toolResult" && message.toolName) {
      toolCounts.set(message.toolName, (toolCounts.get(message.toolName) ?? 0) + 1);
    }
    for (const match of text.matchAll(HANDLE_RE)) {
      const handle = match[1];
      if (handle && !handles.includes(handle)) handles.push(handle);
    }
    if (message.role === "assistant" && text.trim().length > 0) state.push(text.trim());
  }

  const anchors = [...toolCounts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `- ${name}: ${count} call${count === 1 ? "" : "s"}`);

  const stateLines = state.slice(-MAX_STATE_MESSAGES).map((text) => `- ${clip(text.replace(/\s+/g, " "), MAX_STATE_CHARS)}`);
  if (isSplitTurn && turnPrefixMessages.length > 0) stateLines.push(`- Turn prefix carried: ${turnPrefixMessages.length} message(s).`);

  const paged = handles.slice(0, MAX_PAGED_HANDLES);

  const carried = previousSummary?.trim();
  const carriedLines = carried && carried.length > 0
    ? [clip(carried, MAX_CARRIED_CHARS), ...(carried.length > MAX_CARRIED_CHARS ? ["…[truncated]"] : [])]
    : ["- (none)"];

  return [
    section("Task", [taskLine]),
    section("Files Modified / Examined", files.length > 0 ? files.slice(0, MAX_FILE_LIST) : ["- (none)"]),
    section("Execution Anchors", anchors.length > 0 ? anchors : ["- (none)"]),
    section("Paged Out", paged.length > 0
      ? [`${paged.length} handle(s) dropped with the summarized range; restore with read_ref("<id>"):`, ...paged.map((id) => `- ${id}`)]
      : ["- (none)"]),
    section("Current State", stateLines.length > 0 ? stateLines : ["- (no assistant messages in range)"]),
    section("Carried Forward", carriedLines),
  ].join("\n\n");
}