import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildDeterministicSummary, summaryBudgetChars } from "../src/core/compaction-summary.ts";
import type { VmemMessageLike } from "../src/core/types.ts";

const user = (text: string): VmemMessageLike => ({ role: "user", content: text });
const assistant = (text: string): VmemMessageLike => ({ role: "assistant", content: text });
const toolResult = (toolName: string, text: string, isError = false): VmemMessageLike => ({
  role: "toolResult",
  toolName,
  content: [{ type: "text", text }],
  isError,
});

const fileOps = (read: string[], written: string[], edited: string[]) => ({
  read: new Set(read),
  written: new Set(written),
  edited: new Set(edited),
});

describe("deterministic compaction summary", () => {
  it("emits every section", () => {
    const out = buildDeterministicSummary({
      messagesToSummarize: [user("fix the compaction deadlock"), assistant("fixed it in gate.ts")],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: fileOps(["src/core/gate.ts"], ["src/core/engine.ts"], []),
    });
    for (const header of [
      "## Task",
      "## Files",
      "## Execution Anchors",
      "## Paged Out",
      "## Current State",
      "## Carried Forward",
    ]) {
      assert.match(out, new RegExp(`^${header}`, "m"), header);
    }
  });

  it("takes the task from the first user message and skips system-ish noise", () => {
    const out = buildDeterministicSummary({
      messagesToSummarize: [user("  rebuild the summary builder  "), assistant("working")],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: fileOps([], [], []),
    });
    assert.match(out, /^## Task\nrebuild the summary builder$/m);
  });

  it("sorts and dedupes file operations, and keeps each op in its own section", () => {
    const out = buildDeterministicSummary({
      messagesToSummarize: [user("t"), assistant("a")],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: fileOps(["src/b.ts", "src/a.ts", "src/b.ts"], ["src/z.ts"], ["src/m.ts"]),
    });
    const read = out.match(/## Files Modified \/ Examined\n([\s\S]*?)\n\n##/)?.[1] ?? "";
    assert.match(read, /src\/a\.ts/);
    assert.ok(read.indexOf("src/a.ts") < read.indexOf("src/b.ts"), "sorted");
    assert.equal((read.match(/src\/b\.ts/g) ?? []).length, 1, "deduped");
    assert.match(out, /- edited: src\/m\.ts/);
    assert.match(out, /- written: src\/z\.ts/);
  });

  it("carries the previous summary, capped with a marker", () => {
    const out = buildDeterministicSummary({
      messagesToSummarize: [user("t"), assistant("a")],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: fileOps([], [], []),
      previousSummary: "x".repeat(900),
    });
    const carried = out.match(/## Carried Forward\n([\s\S]*)$/)?.[1] ?? "";
    assert.ok(carried.includes("x".repeat(500)), "keeps 500 chars");
    assert.ok(!carried.includes("x".repeat(501)), "caps at 500");
    assert.match(carried, /truncated/);
  });

  it("lists paged-out handles from folded tool results", () => {
    const out = buildDeterministicSummary({
      messagesToSummarize: [
        user("t"),
        toolResult(
          "bash",
          '[Paged out #obs_042 | bash ls | 12 lines, 1.0KB | Call read_ref("obs_042") if needed]',
        ),
        assistant("a"),
      ],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: fileOps([], [], []),
    });
    const section = out.match(/## Paged Out\n([\s\S]*?)\n\n##/)?.[1] ?? "";
    assert.match(section, /obs_042/);
    assert.match(section, /read_ref/);
  });

  it("notes a split turn", () => {
    const out = buildDeterministicSummary({
      messagesToSummarize: [user("t"), assistant("a")],
      turnPrefixMessages: [assistant("cut mid-turn")],
      isSplitTurn: true,
      fileOps: fileOps([], [], []),
    });
    assert.match(out, /partial turn/);
  });

  it("is deterministic across identical calls", () => {
    const args = {
      messagesToSummarize: [user("t"), assistant("a"), toolResult("bash", "out")],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: fileOps(["src/a.ts"], ["src/b.ts"], []),
      previousSummary: "prev",
    };
    assert.equal(buildDeterministicSummary(args), buildDeterministicSummary(args));
  });

  it("is invariant to Set insertion order", () => {
    const args = {
      messagesToSummarize: [user("t"), assistant("a")],
      turnPrefixMessages: [],
      isSplitTurn: false,
    };
    const one = buildDeterministicSummary({
      ...args,
      fileOps: fileOps(["src/a.ts", "src/m.ts", "src/z.ts"], ["src/w.ts"], ["src/e.ts"]),
    });
    const two = buildDeterministicSummary({
      ...args,
      fileOps: fileOps(["src/z.ts", "src/a.ts", "src/m.ts"], ["src/w.ts"], ["src/e.ts"]),
    });
    assert.equal(one, two, "sorted, not insertion-ordered");
  });

  it("survives empty input", () => {
    const out = buildDeterministicSummary({
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: fileOps([], [], []),
    });
    assert.ok(out.length > 0);
    assert.match(out, /^## Task/m);
  });
});

it("excludes configured customTypes from the summary input", () => {
  const boilerplate = {
    role: "custom",
    customType: "auto-continue",
    content: '[Paged out #obs_007 | bash ls | 3 lines, 10B | Call read_ref("obs_007") if needed]',
  } as unknown as VmemMessageLike;
  const out = buildDeterministicSummary({
    messagesToSummarize: [user("real task"), boilerplate, assistant("real answer")],
    turnPrefixMessages: [],
    isSplitTurn: false,
    fileOps: fileOps([], [], []),
    skipCustomTypes: ["auto-continue"],
  });
  assert.ok(!out.includes("obs_007"), "skipped message contributes nothing");
  assert.match(out, /^## Task\nreal task$/m);
});

it("keeps custom messages when nothing is configured to skip", () => {
  const boilerplate = {
    role: "custom",
    customType: "auto-continue",
    content: '[Paged out #obs_007 | bash ls | 3 lines, 10B | Call read_ref("obs_007") if needed]',
  } as unknown as VmemMessageLike;
  const out = buildDeterministicSummary({
    messagesToSummarize: [user("real task"), boilerplate],
    turnPrefixMessages: [],
    isSplitTurn: false,
    fileOps: fileOps([], [], []),
  });
  assert.match(out, /obs_007/);
});

describe("size-relative summary budget", () => {
  it("scales with the number of summarized blocks between a floor and a ceiling", () => {
    const cpt = 4;
    assert.equal(summaryBudgetChars(10, cpt), 1100 * cpt, "floor");
    assert.equal(summaryBudgetChars(1000, cpt), 2000 * cpt, "ceiling");
    assert.equal(summaryBudgetChars(100, cpt), 1500 * cpt, "15 tokens per block");
  });

  it("drops the least valuable sections first when over budget", () => {
    const big = Array.from({ length: 60 }, (_, i) => `src/file${String(i).padStart(3, "0")}.ts`);
    const args = {
      messagesToSummarize: [
        user("do a lot of work"),
        ...Array.from({ length: 20 }, (_, i) =>
          assistant(`assistant message number ${i} with some length to it`),
        ),
      ],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: fileOps(big, [], []),
    };
    const full = buildDeterministicSummary(args);
    const tight = buildDeterministicSummary({ ...args, maxChars: 1200 });
    assert.ok(tight.length < full.length, "shrinks");
    assert.ok(tight.length <= 1200 + 400, "lands near the budget");
    assert.match(tight, /^## Task/m, "keeps Task");
    assert.match(tight, /^## Current State/m, "keeps Current State");
    assert.match(tight, /^## Carried Forward/m, "keeps Carried Forward");
    assert.ok(!tight.includes("## Execution Anchors"), "drops anchors first");
    assert.ok(!tight.includes("## Files Modified / Examined"), "drops files before state");
  });

  it("uses the calibrated chars-per-token for the budget", () => {
    const args = {
      messagesToSummarize: [user("t"), assistant("a")],
      turnPrefixMessages: [],
      isSplitTurn: false,
      fileOps: fileOps(
        Array.from({ length: 60 }, (_, i) => `src/${"x".repeat(60)}-${i}.ts`),
        [],
        [],
      ),
    };
    const atFour = buildDeterministicSummary(args);
    const atSix = buildDeterministicSummary({ ...args, charsPerToken: 6 });
    assert.notEqual(atFour, atSix, "denser ratio changes the cap");
  });
});
