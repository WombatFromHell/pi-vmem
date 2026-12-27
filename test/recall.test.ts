import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { recallSearch, recallExpand } from "../src/core/recall.ts";

/**
 * Deterministic recall over the raw session JSONL: the session file is the
 * archive (folding is projection-only), so search must cover folded, unfolded
 * and compaction-dropped content, fail open on anything malformed, and stay
 * linear on large sessions.
 */

const TS = "2025-01-01T00:00:00.000Z";
const HEADER = JSON.stringify({ type: "session", id: "s1", timestamp: TS, cwd: "/repo" });

function message(id: string, parentId: string | null, message: Record<string, unknown>): string {
  return JSON.stringify({ type: "message", id, parentId, timestamp: TS, message });
}

function user(id: string, parentId: string | null, text: string): string {
  return message(id, parentId, { role: "user", content: text });
}

function assistant(id: string, parentId: string | null, content: unknown[]): string {
  return message(id, parentId, { role: "assistant", content });
}

function toolResult(id: string, parentId: string | null, toolName: string, text: string): string {
  return message(id, parentId, {
    role: "toolResult",
    toolCallId: `tc-${id}`,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 0,
  });
}

function customMessage(
  id: string,
  parentId: string | null,
  customType: string,
  text: string,
): string {
  return JSON.stringify({
    type: "custom_message",
    id,
    parentId,
    timestamp: TS,
    customType,
    content: text,
    display: true,
  });
}

let dir: string;
let fileSeq = 0;

function sessionFile(lines: string[]): string {
  const file = path.join(dir, `session-${fileSeq++}.jsonl`);
  writeFileSync(file, [HEADER, ...lines].join("\n") + "\n");
  return file;
}

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), "vmem-recall-"));
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("recallSearch — indexing and lineage", () => {
  it("numbers message entries root→leaf and skips non-message entries", async () => {
    const file = sessionFile([
      user("e1", null, "alpha one"),
      JSON.stringify({
        type: "compaction",
        id: "c1",
        parentId: "e1",
        timestamp: TS,
        summary: "NEEDLE_COMPACT",
        firstKeptEntryId: "e1",
        tokensBefore: 1,
      }),
      assistant("e2", "c1", [{ type: "text", text: "beta two" }]),
      toolResult("e3", "e2", "bash", "gamma three"),
    ]);
    const alpha = await recallSearch(file, { query: "alpha" });
    assert.equal(alpha.hits.length, 1);
    assert.equal(alpha.hits[0]!.n, 1);
    const beta = await recallSearch(file, { query: "beta" });
    assert.equal(beta.hits[0]!.n, 2);
    assert.equal(beta.hits[0]!.role, "assistant");
    const gamma = await recallSearch(file, { query: "gamma" });
    assert.equal(gamma.hits[0]!.n, 3);
    // Compaction summaries live in context already; they are links, not rows.
    const compact = await recallSearch(file, { query: "NEEDLE_COMPACT" });
    assert.equal(compact.totalHits, 0);
  });

  it("excludes sibling branches: only the leaf's ancestry is indexed", async () => {
    const file = sessionFile([
      user("a", null, "ROOT_A"),
      user("b", "a", "BETA_B"),
      user("c", "b", "GAMMA_C"),
      user("d", "a", "DELTA_D"), // last entry = leaf, parented at a: b and c are off-path
    ]);
    assert.equal((await recallSearch(file, { query: "ROOT_A" })).totalHits, 1);
    assert.equal((await recallSearch(file, { query: "DELTA_D" })).totalHits, 1);
    assert.equal((await recallSearch(file, { query: "BETA_B" })).totalHits, 0);
    assert.equal((await recallSearch(file, { query: "GAMMA_C" })).totalHits, 0);
  });

  it("honors an explicitly selected leaf and invalidates the index on branch navigation", async () => {
    const file = sessionFile([
      user("a", null, "ROOT_SHARED"),
      user("b", "a", "BETA_BRANCH"),
      user("c", "b", "GAMMA_BRANCH"),
      user("d", "a", "DELTA_BRANCH"),
    ]);
    const beta = await recallSearch(file, { query: "BETA_BRANCH", leafId: "b" });
    assert.equal(beta.totalHits, 1);
    assert.equal(beta.hits[0]!.id, "b");
    const delta = await recallSearch(file, { query: "BETA_BRANCH", leafId: "d" });
    assert.equal(delta.totalHits, 0);
    const expanded = await recallExpand(file, 2, { leafId: "d" });
    assert.equal(expanded.found, true);
    assert.ok(expanded.text.includes("DELTA_BRANCH"));
    assert.ok(!expanded.text.includes("BETA_BRANCH"));
  });

  it("honors skipCustomTypes and never indexes plain custom entries", async () => {
    const file = sessionFile([
      user("e1", null, "base row"),
      customMessage("e2", "e1", "noise", "NEEDLE_NOISE"),
      JSON.stringify({
        type: "custom",
        id: "e3",
        parentId: "e2",
        timestamp: TS,
        customType: "vmem-journal",
        data: { marker: "NEEDLE_JOURNAL" },
      }),
    ]);
    const kept = await recallSearch(file, { query: "NEEDLE_NOISE" });
    assert.equal(kept.totalHits, 1);
    assert.equal(kept.hits[0]!.role, "noise");
    const skipped = await recallSearch(file, { query: "NEEDLE_NOISE", skipCustomTypes: ["noise"] });
    assert.equal(skipped.totalHits, 0);
    const journal = await recallSearch(file, { query: "NEEDLE_JOURNAL" });
    assert.equal(journal.totalHits, 0);
  });

  it("extracts text blocks and clipped tool-call args; skips thinking and image blocks", async () => {
    const file = sessionFile([
      assistant("e1", null, [
        { type: "text", text: "plain text here" },
        { type: "thinking", thinking: "NEEDLE_THINK", thinkingSignature: "sig" },
        { type: "image", data: "AAAA", mimeType: "image/png" },
        {
          type: "toolCall",
          id: "tc1",
          name: "bash",
          arguments: { command: "ls -la", pad: "A".repeat(5000) },
        },
      ]),
    ]);
    assert.equal((await recallSearch(file, { query: "plain" })).totalHits, 1);
    assert.equal((await recallSearch(file, { query: "bash" })).totalHits, 1);
    assert.equal((await recallSearch(file, { query: "ls -la" })).totalHits, 1);
    assert.equal((await recallSearch(file, { query: "NEEDLE_THINK" })).totalHits, 0);
    // Args are clipped, so a run longer than the clip is not fully present.
    assert.equal((await recallSearch(file, { query: "A".repeat(4) })).totalHits, 1);
    assert.equal((await recallSearch(file, { query: "A".repeat(3000) })).totalHits, 0);
  });

  it("terminates on a corrupted parentId cycle", { timeout: 5000 }, async () => {
    const file = sessionFile([user("e1", "e2", "CYCLE_ONE"), user("e2", "e1", "CYCLE_TWO")]);
    const result = await recallSearch(file, { query: "CYCLE_ONE" });
    assert.equal(result.totalHits, 1);
    assert.equal(result.hits[0]!.role, "user");
  });
});

describe("recallSearch — ranking and snippets", () => {
  it("OR-matches terms, scores by distinct terms, tie-breaks by recency", async () => {
    const file = sessionFile([
      user("e1", null, "alpha old"),
      assistant("e2", "e1", [{ type: "text", text: "alpha beta middle" }]),
      user("e3", "e2", "beta new"),
    ]);
    const result = await recallSearch(file, { query: "alpha beta" });
    assert.equal(result.totalHits, 3);
    assert.equal(result.hits[0]!.n, 2); // both terms
    assert.equal(result.hits[0]!.score, 2);
    assert.equal(result.hits[1]!.n, 3); // one term, newer
    assert.equal(result.hits[1]!.score, 1);
    assert.equal(result.hits[2]!.n, 1); // one term, older
  });

  it("deduplicates repeated query terms before scoring", async () => {
    const file = sessionFile([user("e1", null, "alpha only"), user("e2", "e1", "beta only")]);
    const result = await recallSearch(file, { query: "alpha alpha beta" });
    assert.equal(result.hits[0]!.n, 2);
    assert.equal(result.hits[0]!.score, 1);
    assert.equal(result.hits[1]!.n, 1);
    assert.equal(result.hits[1]!.score, 1);
  });

  it("caps hits with an honest totalHits and hitsCapped flag", async () => {
    const lines: string[] = [];
    let parentId: string | null = null;
    for (let i = 0; i < 15; i++) {
      const id = `e${i}`;
      lines.push(user(id, parentId, `common term ${i}`));
      parentId = id;
    }
    const file = sessionFile(lines);
    const capped = await recallSearch(file, { query: "common" });
    assert.equal(capped.hits.length, 10);
    assert.equal(capped.totalHits, 15);
    assert.equal(capped.hitsCapped, true);
    const narrow = await recallSearch(file, { query: "common", maxHits: 3 });
    assert.equal(narrow.hits.length, 3);
    assert.equal(narrow.totalHits, 15);
  });

  it("produces collapsed, surrogate-safe snippets around the match", async () => {
    const file = sessionFile([
      user("e1", null, "line1\n\tline2 NEEDLE_EMOJI 🎉🎉 tail 中文 and more padding text here"),
    ]);
    const result = await recallSearch(file, { query: "NEEDLE_EMOJI" });
    const snippet = result.hits[0]!.snippet;
    assert.ok(snippet.includes("NEEDLE_EMOJI"));
    assert.ok(snippet.includes("🎉"), "window must not split the emoji pair");
    assert.ok(!/[\n\t]/.test(snippet), "snippet whitespace is collapsed");
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(snippet), "no lone high surrogates");
    assert.ok(!/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(snippet), "no lone low surrogates");
  });

  it("reports an honest result for empty queries", async () => {
    const file = sessionFile([user("e1", null, "whatever")]);
    const result = await recallSearch(file, { query: "   " });
    assert.equal(result.totalHits, 0);
    assert.deepEqual(result.hits, []);
    assert.ok(result.note, "empty query must carry a note");
  });
});

describe("recallSearch — robustness", () => {
  it("skips malformed and partially written lines without throwing", async () => {
    const file = path.join(dir, `session-malformed-${fileSeq++}.jsonl`);
    writeFileSync(
      file,
      [
        HEADER,
        user("e1", null, "GOOD_ONE"),
        "{bad json",
        assistant("e2", "e1", [{ type: "text", text: "GOOD_TWO" }]),
        '{"type":"message","id":"trunc"',
      ].join("\n"), // last line: mid-write, no newline
    );
    const result = await recallSearch(file, { query: "GOOD_ONE GOOD_TWO" });
    assert.equal(result.totalHits, 2);
    const garbageOnly = path.join(dir, `session-garbage-${fileSeq++}.jsonl`);
    writeFileSync(garbageOnly, "not json at all\n{{{");
    const empty = await recallSearch(garbageOnly, { query: "x" });
    assert.equal(empty.totalHits, 0);
  });

  it("returns an honest empty result for a missing or empty file", async () => {
    const missing = await recallSearch(path.join(dir, "no-such-session.jsonl"), { query: "x" });
    assert.equal(missing.totalHits, 0);
    assert.deepEqual(missing.hits, []);
    assert.ok(missing.note, "missing file must carry a note");
    const emptyFile = path.join(dir, `session-empty-${fileSeq++}.jsonl`);
    writeFileSync(emptyFile, "");
    const empty = await recallSearch(emptyFile, { query: "x" });
    assert.equal(empty.totalHits, 0);
    assert.ok(empty.note);
  });

  it("re-indexes when the session file grows (cache invalidation)", async () => {
    const file = sessionFile([user("e1", null, "CACHE_FIRST")]);
    assert.equal((await recallSearch(file, { query: "CACHE_FIRST" })).totalHits, 1);
    appendFileSync(file, "\n" + user("e2", "e1", "CACHE_SECOND"));
    assert.equal((await recallSearch(file, { query: "CACHE_SECOND" })).totalHits, 1);
    assert.equal((await recallSearch(file, { query: "CACHE_FIRST" })).totalHits, 1);
  });

  it("stays linear on a 20k-row session (parse + search + expand smoke)", {
    timeout: 30000,
  }, async () => {
    const lines: string[] = [];
    let parentId: string | null = null;
    for (let i = 0; i < 20000; i++) {
      const id = `e${i}`;
      const uniq = i === 19999 ? " UNIQROW19999" : "";
      lines.push(user(id, parentId, `row ${i} the quick brown fox jumps over the lazy dog${uniq}`));
      parentId = id;
    }
    const file = sessionFile(lines);
    const started = Date.now();
    const result = await recallSearch(file, { query: "UNIQROW19999" });
    const expanded = await recallExpand(file, 20000);
    const elapsed = Date.now() - started;
    assert.equal(result.totalHits, 1);
    assert.equal(expanded.found, true);
    assert.ok(expanded.text.includes("UNIQROW19999"));
    assert.ok(elapsed < 5000, `20k-row search+expand took ${elapsed}ms`);
  });
});

describe("recallExpand", () => {
  it("returns the full text of a row with honest metadata", async () => {
    const file = sessionFile([
      user("e1", null, "expand target line one"),
      user("e2", "e1", "second row"),
    ]);
    const result = await recallExpand(file, 2);
    assert.equal(result.found, true);
    assert.equal(result.truncated, false);
    assert.equal(result.totalRows, 2);
    assert.ok(result.text.includes("second row"));
    assert.ok(result.text.includes("#2"), "output carries the row number");
  });

  it("caps at maxBytes with an honest truncation flag", async () => {
    const long = Array.from({ length: 500 }, (_, i) => `line ${i} ${"z".repeat(200)}`).join("\n");
    const file = sessionFile([user("e1", null, long)]);
    const result = await recallExpand(file, 1, { maxBytes: 1000 });
    assert.equal(result.found, true);
    assert.equal(result.truncated, true);
    assert.ok(!result.text.includes("line 499"), "head slice only — tail must not be present");
  });

  it("supports startLine/endLine ranges within a row", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
    const file = sessionFile([user("e1", null, lines)]);
    const result = await recallExpand(file, 1, { startLine: 3, endLine: 4 });
    assert.equal(result.found, true);
    assert.ok(result.text.includes("line 3"));
    assert.ok(result.text.includes("line 4"));
    assert.ok(!result.text.includes("line 5"));
  });

  it("reports unknown row numbers honestly", async () => {
    const file = sessionFile([user("e1", null, "only row")]);
    const result = await recallExpand(file, 999);
    assert.equal(result.found, false);
    assert.equal(result.totalRows, 1);
    assert.ok(result.text.includes("1"), "not-found text states the real row count");
  });

  it("cannot expand rows filtered out by skipCustomTypes", async () => {
    const file = sessionFile([
      user("e1", null, "kept row"),
      customMessage("e2", "e1", "noise", "filtered row"),
    ]);
    const result = await recallExpand(file, 2, { skipCustomTypes: ["noise"] });
    assert.equal(result.found, false);
    assert.equal(result.totalRows, 1);
  });

  it("returns an honest not-found for a missing file", async () => {
    const result = await recallExpand(path.join(dir, "no-such-session.jsonl"), 1);
    assert.equal(result.found, false);
    assert.ok(result.text.length > 0);
  });
});
