import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sliceTextLines } from "../src/core/store.ts";
import { recallExpand, recallSearch } from "../src/core/recall.ts";

interface RawEntry {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  message?: unknown;
}

interface LegacyRow {
  n: number;
  id: string;
  role: string;
  toolName?: string;
  text: string;
  searchText: string;
}

export interface LegacySearchOptions {
  query: string;
  maxHits?: number;
  leafId?: string | null;
}

export interface LegacySearchResult {
  hits: Array<{
    n: number;
    id: string;
    role: string;
    toolName?: string;
    score: number;
    snippet: string;
  }>;
  totalHits: number;
  hitsCapped: boolean;
  totalRows: number;
  note?: string;
}

export interface LegacyExpandOptions {
  maxBytes?: number;
  startLine?: number;
  endLine?: number;
  leafId?: string | null;
}

export interface LegacyExpandResult {
  found: boolean;
  n: number;
  role?: string;
  text: string;
  totalRows: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
}

/** Create a temporary directory on the workspace volume with more free space. */
export function makeRecallTempDir(prefix: string): string {
  const workspace = path.basename(process.cwd());
  const roots = [
    `/var/mnt/data0/temp/${workspace}`,
    `/var/mnt/data1/temp/${workspace}`,
  ];
  let selected = roots[0]!;
  let mostFree = -1;
  for (const root of roots) {
    mkdirSync(root, { recursive: true });
    const stat = statfsSync(root);
    const free = Number(stat.bavail) * Number(stat.bsize);
    if (free > mostFree) {
      selected = root;
      mostFree = free;
    }
  }
  return mkdtempSync(path.join(selected, prefix));
}

export function writeRecallFixture(
  workDir: string,
  name: string,
  lines: readonly string[],
): string {
  mkdirSync(workDir, { recursive: true });
  const file = path.join(workDir, name);
  writeFileSync(file, lines.join("\n") + "\n", "utf8");
  return file;
}

export function messageLine(
  id: string,
  parentId: string | null,
  text: string,
): string {
  return JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2025-01-01T00:00:00.000Z",
    message: { role: "user", content: text },
  });
}

// Benchmark-only reconstructed ablation; never use this cache in production.
const legacyCache = new Map<
  string,
  { mtimeMs: number; size: number; skipKey: string; rows: LegacyRow[] }
>();

function loadLegacyRows(
  sessionFile: string,
  leafId?: string | null,
): LegacyRow[] | null {
  let stat;
  try {
    stat = statSync(sessionFile);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;

  // shortcut: leafId is deliberately omitted to reproduce the legacy stale-branch cache bug.
  const cached = legacyCache.get(sessionFile);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size)
    return cached.rows;

  let text: string;
  try {
    text = readFileSync(sessionFile, "utf8");
  } catch {
    return null;
  }
  const entries = new Map<string, RawEntry>();
  let lastLeafId: string | null = null;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry: RawEntry;
    try {
      entry = JSON.parse(line) as RawEntry;
    } catch {
      continue;
    }
    if (typeof entry?.id !== "string") continue;
    entries.set(entry.id, entry);
    lastLeafId = entry.id;
  }
  const selectedLeafId =
    leafId === undefined
      ? lastLeafId
      : leafId && entries.has(leafId)
        ? leafId
        : null;
  const rows = buildLegacyRows(entries, selectedLeafId);
  if (legacyCache.size >= 4)
    legacyCache.delete(legacyCache.keys().next().value as string);
  legacyCache.set(sessionFile, {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    skipKey: "",
    rows,
  });
  return rows;
}

function buildLegacyRows(
  entries: Map<string, RawEntry>,
  leafId: string | null,
): LegacyRow[] {
  const pathIds: string[] = [];
  const visited = new Set<string>();
  let current = leafId;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    pathIds.push(current);
    const entry = entries.get(current);
    if (!entry) break;
    current = typeof entry.parentId === "string" ? entry.parentId : null;
  }
  pathIds.reverse();
  const rows: LegacyRow[] = [];
  for (const id of pathIds) {
    const entry = entries.get(id);
    if (
      !entry ||
      entry.type !== "message" ||
      !entry.message ||
      typeof entry.message !== "object"
    )
      continue;
    const message = entry.message as {
      role?: unknown;
      content?: unknown;
      toolName?: unknown;
    };
    if (typeof message.role !== "string") continue;
    const parts: string[] = [];
    if (typeof message.toolName === "string") parts.push(message.toolName);
    collectLegacyContent(message.content, parts);
    const text = parts.join("\n");
    rows.push({
      n: rows.length + 1,
      id,
      role: message.role,
      toolName:
        typeof message.toolName === "string" ? message.toolName : undefined,
      text,
      searchText: text.toLowerCase(),
    });
  }
  return rows;
}

function collectLegacyContent(content: unknown, out: string[]): void {
  if (typeof content === "string") {
    out.push(content);
    return;
  }
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const value = block as { type?: unknown; text?: unknown };
    if (value.type === "text" && typeof value.text === "string")
      out.push(value.text);
  }
}

export async function legacyRecallSearch(
  sessionFile: string,
  options: LegacySearchOptions,
): Promise<LegacySearchResult> {
  const terms = options.query
    .toLowerCase()
    .split(/\s+/)
    .map((term) => term.trim())
    .filter((term) => term.length > 0);
  if (terms.length === 0) {
    return {
      hits: [],
      totalHits: 0,
      hitsCapped: false,
      totalRows: 0,
      note: "Empty query; provide search terms.",
    };
  }
  const rows = loadLegacyRows(sessionFile, options.leafId);
  if (!rows) {
    return {
      hits: [],
      totalHits: 0,
      hitsCapped: false,
      totalRows: 0,
      note: `Session file not readable: ${sessionFile}`,
    };
  }
  const scored: Array<{ row: LegacyRow; score: number }> = [];
  for (const row of rows) {
    let score = 0;
    // Deliberately do not deduplicate: this is the legacy ranking ablation.
    for (const term of terms) if (row.searchText.includes(term)) score++;
    if (score > 0) scored.push({ row, score });
  }
  scored.sort((a, b) => b.score - a.score || b.row.n - a.row.n);
  const maxHits = Math.max(1, Math.floor(options.maxHits ?? 10));
  return {
    hits: scored.slice(0, maxHits).map(({ row, score }) => ({
      n: row.n,
      id: row.id,
      role: row.role,
      toolName: row.toolName,
      score,
      snippet: row.text.replace(/\s+/g, " "),
    })),
    totalHits: scored.length,
    hitsCapped: scored.length > maxHits,
    totalRows: rows.length,
  };
}

export async function legacyRecallExpand(
  sessionFile: string,
  n: number,
  options: LegacyExpandOptions = {},
): Promise<LegacyExpandResult> {
  const rows = loadLegacyRows(sessionFile, options.leafId);
  const totalRows = rows?.length ?? 0;
  const row = rows?.[n - 1];
  if (!row) {
    return {
      found: false,
      n,
      text: rows
        ? `Row #${n} not found. This session has ${totalRows} recallable row(s).`
        : `Session file not readable: ${sessionFile}`,
      totalRows,
      totalLines: 0,
      startLine: 1,
      endLine: 0,
      truncated: false,
    };
  }
  const sliced = sliceTextLines(
    row.text,
    options.startLine,
    options.endLine,
    options.maxBytes,
  );
  return {
    found: true,
    n: row.n,
    role: row.role,
    text: `#${row.n} ${row.role}${row.toolName ? ` ${row.toolName}` : ""} (${row.id})\n${sliced.text}`,
    totalRows,
    totalLines: sliced.totalLines,
    startLine: sliced.startLine,
    endLine: sliced.endLine,
    truncated: sliced.truncated ?? false,
  };
}

export type RecallArm = "legacy" | "current";
export type RecallCaseId =
  "branch-navigation" | "repeated-terms" | "expansion-fidelity";

export interface NormalizedSearch {
  totalHits: number;
  totalRows: number;
  hits: Array<{ n: number; id: string; score: number }>;
}

export interface NormalizedExpand {
  found: boolean;
  n: number;
  text: string;
  totalRows: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
}

export type RecallAction =
  | {
      kind: "search";
      query: string;
      leafId?: string;
      expected: NormalizedSearch;
    }
  | {
      kind: "expand";
      n: number;
      leafId?: string;
      maxBytes?: number;
      expected: NormalizedExpand;
    };

export interface RecallCase {
  id: RecallCaseId;
  lines: readonly string[];
  actions: readonly RecallAction[];
}

export interface RecallActionResult {
  kind: "search" | "expand";
  expected: NormalizedSearch | NormalizedExpand;
  actual: NormalizedSearch | NormalizedExpand;
  passed: boolean;
  latencyMs: number;
  topHitCorrect?: boolean;
  expansionCorrect?: boolean;
}

export interface RecallCaseRun {
  caseId: RecallCaseId;
  arm: RecallArm;
  runIndex: number;
  passed: boolean;
  actions: RecallActionResult[];
  latencyMs: number;
  rowsIndexed: number;
}

export const RECALL_CASES: readonly RecallCase[] = [
  {
    id: "branch-navigation",
    lines: [
      messageLine("a", null, "ROOT_SHARED"),
      messageLine("b", "a", "BETA_BRANCH"),
      messageLine("c", "b", "GAMMA_BRANCH"),
      messageLine("d", "a", "DELTA_BRANCH"),
    ],
    actions: [
      {
        kind: "search",
        query: "BETA_BRANCH",
        leafId: "b",
        expected: {
          totalHits: 1,
          totalRows: 2,
          hits: [{ n: 2, id: "b", score: 1 }],
        },
      },
      {
        kind: "expand",
        n: 2,
        leafId: "b",
        expected: {
          found: true,
          n: 2,
          text: "#2 user (b)\nBETA_BRANCH",
          totalRows: 2,
          totalLines: 1,
          startLine: 1,
          endLine: 1,
          truncated: false,
        },
      },
      {
        kind: "search",
        query: "BETA_BRANCH",
        leafId: "d",
        expected: { totalHits: 0, totalRows: 2, hits: [] },
      },
      {
        kind: "search",
        query: "DELTA_BRANCH",
        leafId: "d",
        expected: {
          totalHits: 1,
          totalRows: 2,
          hits: [{ n: 2, id: "d", score: 1 }],
        },
      },
      {
        kind: "expand",
        n: 2,
        leafId: "d",
        expected: {
          found: true,
          n: 2,
          text: "#2 user (d)\nDELTA_BRANCH",
          totalRows: 2,
          totalLines: 1,
          startLine: 1,
          endLine: 1,
          truncated: false,
        },
      },
    ],
  },
  {
    id: "repeated-terms",
    lines: [
      messageLine("e1", null, "alpha only"),
      messageLine("e2", "e1", "beta only"),
    ],
    actions: [
      {
        kind: "search",
        query: "alpha alpha beta",
        expected: {
          totalHits: 2,
          totalRows: 2,
          hits: [
            { n: 2, id: "e2", score: 1 },
            { n: 1, id: "e1", score: 1 },
          ],
        },
      },
    ],
  },
  {
    id: "expansion-fidelity",
    lines: [
      messageLine("x1", null, "abcdefghijklmnopqrstuvwxyz\nsecond line"),
      messageLine("x2", "x1", "other row"),
    ],
    actions: [
      {
        kind: "expand",
        n: 1,
        leafId: "x2",
        maxBytes: 10,
        expected: {
          found: true,
          n: 1,
          text: "#1 user (x1)\nabcdefghij",
          totalRows: 2,
          totalLines: 2,
          startLine: 1,
          endLine: 1,
          truncated: true,
        },
      },
      {
        kind: "expand",
        n: 2,
        leafId: "x2",
        expected: {
          found: true,
          n: 2,
          text: "#2 user (x2)\nother row",
          totalRows: 2,
          totalLines: 1,
          startLine: 1,
          endLine: 1,
          truncated: false,
        },
      },
    ],
  },
];

interface SearchResultLike {
  hits: Array<{ n: number; id: string; score: number }>;
  totalHits: number;
  totalRows: number;
}

interface ExpandResultLike {
  found: boolean;
  n: number;
  text: string;
  totalRows: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
}

function normalizeSearch(result: SearchResultLike): NormalizedSearch {
  return {
    totalHits: result.totalHits,
    totalRows: result.totalRows,
    hits: result.hits.map(({ n, id, score }) => ({ n, id, score })),
  };
}

function normalizeExpand(result: ExpandResultLike): NormalizedExpand {
  return {
    found: result.found,
    n: result.n,
    text: result.text,
    totalRows: result.totalRows,
    totalLines: result.totalLines,
    startLine: result.startLine,
    endLine: result.endLine,
    truncated: result.truncated,
  };
}

async function executeRecallAction(
  arm: RecallArm,
  file: string,
  action: RecallAction,
): Promise<RecallActionResult> {
  const started = performance.now();
  if (action.kind === "search") {
    const result =
      arm === "current"
        ? await recallSearch(file, {
            query: action.query,
            leafId: action.leafId,
          })
        : await legacyRecallSearch(file, {
            query: action.query,
            leafId: action.leafId,
          });
    const actual = normalizeSearch(result);
    const passed = isDeepStrictEqual(actual, action.expected);
    return {
      kind: "search",
      expected: action.expected,
      actual,
      passed,
      latencyMs: performance.now() - started,
      topHitCorrect:
        (actual.hits[0]?.id ?? null) === (action.expected.hits[0]?.id ?? null),
    };
  }
  const result =
    arm === "current"
      ? await recallExpand(file, action.n, {
          leafId: action.leafId,
          maxBytes: action.maxBytes,
        })
      : await legacyRecallExpand(file, action.n, {
          leafId: action.leafId,
          maxBytes: action.maxBytes,
        });
  const actual = normalizeExpand(result);
  const passed = isDeepStrictEqual(actual, action.expected);
  return {
    kind: "expand",
    expected: action.expected,
    actual,
    passed,
    latencyMs: performance.now() - started,
    expansionCorrect: passed,
  };
}

export async function runRecallCase(
  arm: RecallArm,
  caseId: RecallCaseId,
  workDir: string,
  runIndex = 0,
): Promise<RecallCaseRun> {
  const spec = RECALL_CASES.find((candidate) => candidate.id === caseId);
  if (!spec) throw new Error(`Unknown recall case: ${caseId}`);
  const file = writeRecallFixture(
    workDir,
    `${caseId}-${arm}-${runIndex}.jsonl`,
    spec.lines,
  );
  const actions: RecallActionResult[] = [];
  let latencyMs = 0;
  let rowsIndexed = 0;
  for (const action of spec.actions) {
    const result = await executeRecallAction(arm, file, action);
    actions.push(result);
    latencyMs += result.latencyMs;
    rowsIndexed = Math.max(rowsIndexed, result.actual.totalRows);
  }
  return {
    caseId,
    arm,
    runIndex,
    passed: actions.every((action) => action.passed),
    actions,
    latencyMs,
    rowsIndexed,
  };
}

export interface RecallArmSummary {
  passedCases: number;
  totalCases: number;
  exactCasePassRate: number;
  topHitCorrectRate: number;
  expansionCorrectRate: number;
  medianLatencyMs: number;
  p95LatencyMs: number;
  rowsIndexed: number;
}

export interface RecallCaseArmReport {
  passed: boolean;
  passRate: number;
  runs: RecallCaseRun[];
}

export interface RecallCaseReport {
  id: RecallCaseId;
  legacy: RecallCaseArmReport;
  current: RecallCaseArmReport;
}

export interface RecallAbReport {
  schemaVersion: 1;
  measuredQuestion: string;
  timingRuns: number;
  baseline: string;
  summary: {
    legacy: RecallArmSummary;
    current: RecallArmSummary;
    exactCasePassRateDelta: number;
    topHitCorrectnessDelta: number;
    expansionCorrectnessDelta: number;
  };
  verdict: "improved" | "no difference" | "regression";
  cases: RecallCaseReport[];
}

export interface RecallAbOptions {
  runs?: number;
  workDir?: string;
  outputDir?: string;
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 1 : numerator / denominator;
}

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * p) - 1),
  );
  return sorted[index] ?? 0;
}

function makeCaseArmReport(runs: RecallCaseRun[]): RecallCaseArmReport {
  return {
    passed: runs.every((run) => run.passed),
    passRate: ratio(runs.filter((run) => run.passed).length, runs.length),
    runs,
  };
}

function makeArmSummary(
  cases: readonly RecallCaseReport[],
  arm: RecallArm,
): RecallArmSummary {
  const runs = cases.flatMap((report) => report[arm].runs);
  const actions = runs.flatMap((run) => run.actions);
  const searches = actions.filter((action) => action.kind === "search");
  const expansions = actions.filter((action) => action.kind === "expand");
  const passedCases = cases.filter((report) => report[arm].passed).length;
  return {
    passedCases,
    totalCases: cases.length,
    exactCasePassRate: ratio(passedCases, cases.length),
    topHitCorrectRate: ratio(
      searches.filter((action) => action.topHitCorrect).length,
      searches.length,
    ),
    expansionCorrectRate: ratio(
      expansions.filter((action) => action.expansionCorrect).length,
      expansions.length,
    ),
    medianLatencyMs: percentile(
      runs.map((run) => run.latencyMs),
      0.5,
    ),
    p95LatencyMs: percentile(
      runs.map((run) => run.latencyMs),
      0.95,
    ),
    rowsIndexed:
      runs.length === 0 ? 0 : Math.max(...runs.map((run) => run.rowsIndexed)),
  };
}

function chooseVerdict(
  current: RecallArmSummary,
  legacy: RecallArmSummary,
): RecallAbReport["verdict"] {
  if (
    current.exactCasePassRate > legacy.exactCasePassRate &&
    current.topHitCorrectRate >= legacy.topHitCorrectRate &&
    current.expansionCorrectRate >= legacy.expansionCorrectRate
  ) {
    return "improved";
  }
  if (
    current.exactCasePassRate < legacy.exactCasePassRate ||
    current.topHitCorrectRate < legacy.topHitCorrectRate ||
    current.expansionCorrectRate < legacy.expansionCorrectRate
  ) {
    return "regression";
  }
  return "no difference";
}

function formatPercent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function formatDelta(value: number): string {
  return `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)} pp`;
}

function markdownReport(report: RecallAbReport): string {
  const lines = [
    "# Recall A/B report",
    "",
    `Measured question: ${report.measuredQuestion}`,
    "",
    `Timing runs per arm/case: ${report.timingRuns}. The legacy arm is a benchmark-only reconstructed ablation; no model calls are made.`,
    "",
    `## Verdict: ${report.verdict}`,
    "",
    `Exact-case pass-rate delta (current - legacy): ${formatDelta(report.summary.exactCasePassRateDelta)}. Top-hit correctness delta: ${formatDelta(report.summary.topHitCorrectnessDelta)}. Expansion correctness delta: ${formatDelta(report.summary.expansionCorrectnessDelta)}.`,
    "",
    "| Arm | Exact cases passed | Top-hit correctness | Expansion correctness | Median latency (ms) | p95 latency (ms) | Max rows indexed |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const arm of ["legacy", "current"] as const) {
    const summary = report.summary[arm];
    lines.push(
      `| ${arm} | ${summary.passedCases}/${summary.totalCases} (${formatPercent(summary.exactCasePassRate)}) | ${formatPercent(summary.topHitCorrectRate)} | ${formatPercent(summary.expansionCorrectRate)} | ${summary.medianLatencyMs.toFixed(3)} | ${summary.p95LatencyMs.toFixed(3)} | ${summary.rowsIndexed} |`,
    );
  }
  lines.push(
    "",
    "## Cases",
    "",
    "| Case | Arm | Passed | Pass rate |",
    "| --- | --- | --- | ---: |",
  );
  for (const reportCase of report.cases) {
    for (const arm of ["legacy", "current"] as const) {
      const result = reportCase[arm];
      lines.push(
        `| ${reportCase.id} | ${arm} | ${result.passed ? "yes" : "no"} | ${formatPercent(result.passRate)} |`,
      );
    }
  }
  lines.push("", "## Failed actions (expected vs actual)", "");
  let failures = 0;
  for (const reportCase of report.cases) {
    for (const arm of ["legacy", "current"] as const) {
      for (const run of reportCase[arm].runs) {
        for (const action of run.actions) {
          if (action.passed) continue;
          failures++;
          lines.push(
            `- \`${reportCase.id}\` / \`${arm}\` / run ${run.runIndex + 1} / ${action.kind}: expected \`${JSON.stringify(action.expected)}\`; actual \`${JSON.stringify(action.actual)}\`.`,
          );
        }
      }
    }
  }
  if (failures === 0) lines.push("None.");
  return lines.join("\n") + "\n";
}

export async function runRecallAbBenchmark(
  options: RecallAbOptions = {},
): Promise<RecallAbReport> {
  const timingRuns = Math.max(1, Math.floor(options.runs ?? 5));
  const ownsWorkDir = options.workDir === undefined;
  const workDir = options.workDir ?? makeRecallTempDir("recall-ab-");
  const outputDir =
    options.outputDir ?? path.resolve(import.meta.dirname, "results");
  mkdirSync(outputDir, { recursive: true });
  try {
    const runs: RecallCaseRun[] = [];
    for (let runIndex = 0; runIndex < timingRuns; runIndex++) {
      for (const spec of RECALL_CASES) {
        for (const arm of ["legacy", "current"] as const) {
          runs.push(await runRecallCase(arm, spec.id, workDir, runIndex));
        }
      }
    }
    const cases: RecallCaseReport[] = RECALL_CASES.map((spec) => ({
      id: spec.id,
      legacy: makeCaseArmReport(
        runs.filter((run) => run.caseId === spec.id && run.arm === "legacy"),
      ),
      current: makeCaseArmReport(
        runs.filter((run) => run.caseId === spec.id && run.arm === "current"),
      ),
    }));
    const legacy = makeArmSummary(cases, "legacy");
    const current = makeArmSummary(cases, "current");
    const report: RecallAbReport = {
      schemaVersion: 1,
      measuredQuestion:
        "Does the current recall implementation improve exact active-lineage retrieval and distinct-term ranking compared with a frozen benchmark-only legacy ablation?",
      timingRuns,
      baseline:
        "benchmark-only reconstructed legacy ablation; not a historical version",
      summary: {
        legacy,
        current,
        exactCasePassRateDelta:
          current.exactCasePassRate - legacy.exactCasePassRate,
        topHitCorrectnessDelta:
          current.topHitCorrectRate - legacy.topHitCorrectRate,
        expansionCorrectnessDelta:
          current.expansionCorrectRate - legacy.expansionCorrectRate,
      },
      verdict: chooseVerdict(current, legacy),
      cases,
    };
    writeFileSync(
      path.join(outputDir, "recall-ab-report.json"),
      JSON.stringify(report, null, 2) + "\n",
      "utf8",
    );
    writeFileSync(
      path.join(outputDir, "recall-ab-report.md"),
      markdownReport(report),
      "utf8",
    );
    return report;
  } finally {
    if (ownsWorkDir) rmSync(workDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const report = await runRecallAbBenchmark();
    if (report.cases.some((reportCase) => !reportCase.current.passed))
      process.exitCode = 1;
    console.log(
      `Recall A/B verdict: ${report.verdict}; reports written to ${path.resolve(import.meta.dirname, "results")}`,
    );
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
