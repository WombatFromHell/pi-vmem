import { extractBlocks, selectBlocks } from "./rank.ts";
import type { VmemMessageLike } from "./types.ts";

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
const ANCHOR_BUDGET_CHARS = 1200;

/**
 * Summary budget scales with transcript size (pi-vcc's ranked-brief shape):
 * small sessions stay at the floor, large ones earn more up to the ceiling.
 */
const BUDGET_FLOOR_TOKENS = 1100;
const BUDGET_CEILING_TOKENS = 2000;
const BUDGET_TOKENS_PER_BLOCK = 15;
const HANDLE_RE = /\[Paged out #(obs_\d+)/g;

export interface DeterministicSummaryInput {
  readonly messagesToSummarize: readonly VmemMessageLike[];
  readonly turnPrefixMessages: readonly VmemMessageLike[];
  readonly isSplitTurn: boolean;
  readonly previousSummary?: string;
  readonly fileOps?: {
    readonly read: ReadonlySet<string>;
    readonly written: ReadonlySet<string>;
    readonly edited: ReadonlySet<string>;
  };
  /** Calibrated ratio; defaults to 4 when the session has not been measured. */
  readonly charsPerToken?: number;
  /** Hard cap; defaults to the size-relative budget. */
  readonly maxChars?: number;
  /** customType values excluded from summarizer input (pi-vcc parity). */
  readonly skipCustomTypes?: readonly string[];
  /** Raw-session rows to expose as executable vmem_recall expand links. */
  readonly recallRefs?: readonly number[];
}

export const summaryBudgetChars = (blocks: number, charsPerToken = 4): number => {
  const cpt = charsPerToken > 0 ? charsPerToken : 4;
  const scaled = BUDGET_TOKENS_PER_BLOCK * Math.max(0, blocks);
  const tokens = Math.min(BUDGET_CEILING_TOKENS, Math.max(BUDGET_FLOOR_TOKENS, scaled));
  return Math.round(tokens * cpt);
};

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

const section = (header: string, body: string[]): string => [`## ${header}`, ...body].join("\n");

const NO_TASK = "(no user message in the summarized range)";
const NO_STATE = "- (no assistant messages in range)";
const SUMMARY_HEADERS = new Set([
  "Task",
  "Files Modified / Examined",
  "Execution Anchors",
  "Paged Out",
  "Recall",
  "Current State",
  "Carried Forward",
]);

/**
 * Parse a previous deterministic summary into its sections. Old summaries
 * nested a raw copy of the prior summary inside Carried Forward; stop at the
 * first repeated header so that legacy nested checkpoint text is not carried
 * forward into the next summary again.
 */
function parsePreviousSummary(text: string): {
  structured: boolean;
  sections: Map<string, string[]>;
} {
  const sections = new Map<string, string[]>();
  let structured = false;
  let current: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const match = /^##\s+(.+?)\s*$/.exec(line);
    if (match) {
      const header = match[1]!;
      if (sections.has(header)) break;
      if (SUMMARY_HEADERS.has(header)) structured = true;
      current = header;
      sections.set(header, []);
      continue;
    }
    if (current !== undefined) sections.get(current)!.push(line);
  }
  return { structured, sections };
}

const bulletItems = (body: readonly string[] | undefined): string[] =>
  (body ?? [])
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- ") && line !== "- (none)" && line !== NO_STATE);

const mergeBullets = (fresh: readonly string[], previous: readonly string[]): string[] => {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const line of [...fresh, ...previous]) {
    if (seen.has(line)) continue;
    seen.add(line);
    merged.push(line);
  }
  return merged;
};

export function buildDeterministicSummary(input: DeterministicSummaryInput): string {
  const {
    turnPrefixMessages,
    isSplitTurn,
    previousSummary,
    fileOps,
    charsPerToken,
    maxChars,
    skipCustomTypes,
  } = input;
  // Boilerplate injected per turn by other extensions is regenerated every
  // turn, so summarizing it wastes budget. Filtering here only changes what
  // the summary sees, never which messages Pi kept.
  const skip = new Set(skipCustomTypes ?? []);
  const messagesToSummarize =
    skip.size > 0
      ? input.messagesToSummarize.filter(
          (m) => !(m.customType !== undefined && skip.has(m.customType)),
        )
      : input.messagesToSummarize;

  const carried = previousSummary?.trim();
  const parsedPrevious = carried ? parsePreviousSummary(carried) : undefined;
  // Structured summaries merge section-by-section (pi-vcc's dedup-on-merge
  // shape) instead of re-inlining the whole previous summary, which nested
  // headers and duplicated anchors/handles/recall rows on every compaction.
  const previousSections = parsedPrevious?.structured ? parsedPrevious.sections : undefined;
  const previousItems = (header: string): string[] => bulletItems(previousSections?.get(header));
  const previousText = (header: string): string =>
    (previousSections?.get(header) ?? []).join("\n").trim();

  const task = messagesToSummarize.find(
    (m) => m.role === "user" && textOf(m.content).trim().length > 0,
  );
  const freshTask = task ? textOf(task.content).trim() : NO_TASK;
  const previousTask = previousText("Task");
  const taskLine =
    freshTask !== NO_TASK
      ? freshTask
      : previousTask && previousTask !== NO_TASK
        ? previousTask
        : freshTask;

  const files: string[] = [];
  for (const [label, set] of [
    ["edited", fileOps?.edited],
    ["written", fileOps?.written],
    ["read", fileOps?.read],
  ] as const) {
    for (const path of [...(set ?? [])].sort()) files.push(`- ${label}: ${clip(path, 200)}`);
  }
  files.splice(0, files.length, ...mergeBullets(files, previousItems("Files Modified / Examined")));

  const toolCounts = new Map<string, number>();
  const handles: string[] = [];
  const state: string[] = [];
  if (isSplitTurn)
    state.push("- Summarized range ends mid-turn (partial turn); the kept tail continues it.");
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
  for (const line of previousItems("Paged Out")) {
    for (const match of line.matchAll(/\b(obs_\d+)\b/g)) {
      const handle = match[1];
      if (handle && !handles.includes(handle)) handles.push(handle);
    }
  }

  // Ranked, not counted: pi-vcc measured that *which* blocks survive is what
  // keeps a compacted session on task, so commands are selected under a
  // sub-budget by score instead of being tallied.
  const freshAnchors = selectBlocks(extractBlocks(messagesToSummarize), ANCHOR_BUDGET_CHARS).map(
    (block) => `- ${block.kind}: ${clip(block.text.replace(/\s+/g, " "), 160)}`,
  );
  const anchorCandidates = mergeBullets(freshAnchors, previousItems("Execution Anchors"));
  const anchors: string[] = [];
  let anchorChars = 0;
  for (const line of anchorCandidates) {
    if (anchors.length > 0 && anchorChars + line.length + 1 > ANCHOR_BUDGET_CHARS) continue;
    anchors.push(line);
    anchorChars += line.length + 1;
  }

  const freshStateLines = state
    .slice(-MAX_STATE_MESSAGES)
    .map((text) => `- ${clip(text.replace(/\s+/g, " "), MAX_STATE_CHARS)}`);
  if (isSplitTurn && turnPrefixMessages.length > 0)
    freshStateLines.push(`- Turn prefix carried: ${turnPrefixMessages.length} message(s).`);
  const stateLines = mergeBullets(freshStateLines, previousItems("Current State")).slice(
    0,
    MAX_STATE_MESSAGES,
  );

  const paged = handles.slice(0, MAX_PAGED_HANDLES);
  const previousRecallRefs: number[] = [];
  for (const line of previousItems("Recall")) {
    const match = /^-\s+#(\d+):/.exec(line);
    if (match) previousRecallRefs.push(Number(match[1]));
  }
  const recallRefs = [...new Set([...(input.recallRefs ?? []), ...previousRecallRefs])]
    .filter((n) => Number.isInteger(n) && n > 0)
    .sort((a, b) => a - b)
    .slice(0, MAX_PAGED_HANDLES);

  const carriedLines = !carried
    ? ["- (none)"]
    : previousSections
      ? ["- (merged into sections above)"]
      : [
          clip(carried, MAX_CARRIED_CHARS),
          ...(carried.length > MAX_CARRIED_CHARS ? ["…[truncated]"] : []),
        ];

  const budget = maxChars ?? summaryBudgetChars(messagesToSummarize.length, charsPerToken);
  // Drop order is fixed: anchors carry the least signal per byte, then the
  // file list, then the handle index. Task / Current State / Carried Forward
  // always survive — they are what makes the summary actionable.
  const sections: Array<{ header: string; body: string[]; dropAt: number }> = [
    { header: "Task", body: [taskLine], dropAt: Number.MAX_SAFE_INTEGER },
    {
      header: "Files Modified / Examined",
      body: files.length > 0 ? files.slice(0, MAX_FILE_LIST) : ["- (none)"],
      dropAt: 1,
    },
    { header: "Execution Anchors", body: anchors.length > 0 ? anchors : ["- (none)"], dropAt: 0 },
    {
      header: "Paged Out",
      body:
        paged.length > 0
          ? [
              `${paged.length} handle(s) dropped with the summarized range; restore with read_ref("<id>"):`,
              ...paged.map((id) => `- ${id}: read_ref("${id}")`),
            ]
          : ["- (none)"],
      dropAt: 2,
    },
    ...(recallRefs.length > 0
      ? [
          {
            header: "Recall",
            body: [
              `${recallRefs.length} raw session row reference(s); expand with vmem_recall({ expand: [N] }):`,
              ...recallRefs.map((n) => `- #${n}: vmem_recall({ expand: [${n}] })`),
            ],
            dropAt: 2,
          },
        ]
      : []),
    {
      header: "Current State",
      body: stateLines.length > 0 ? stateLines : ["- (no assistant messages in range)"],
      dropAt: Number.MAX_SAFE_INTEGER,
    },
    { header: "Carried Forward", body: carriedLines, dropAt: Number.MAX_SAFE_INTEGER },
  ];

  let kept = sections;
  while (kept.map((s) => section(s.header, s.body)).join("\n\n").length > budget) {
    const droppable = kept.filter((s) => s.dropAt !== Number.MAX_SAFE_INTEGER);
    if (droppable.length === 0) break;
    const worst = droppable.reduce((a, b) => (a.dropAt <= b.dropAt ? a : b));
    kept = kept.filter((s) => s !== worst);
  }
  return kept.map((s) => section(s.header, s.body)).join("\n\n");
}
