import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildDeterministicSummary } from "../src/core/compaction-summary.ts";
import type { VctxMessageLike } from "../src/core/types.ts";

const user = (text: string): VctxMessageLike => ({ role: "user", content: text });
const assistant = (text: string): VctxMessageLike => ({ role: "assistant", content: text });
const toolResult = (toolName: string, text: string, isError = false): VctxMessageLike => ({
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
    for (const header of ["## Task", "## Files", "## Execution Anchors", "## Paged Out", "## Current State", "## Carried Forward"]) {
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
      fileOps: fileOps(
        ["src/b.ts", "src/a.ts", "src/b.ts"],
        ["src/z.ts"],
        ["src/m.ts"],
      ),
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
        toolResult("bash", "[Paged out #obs_042 | bash ls | 12 lines, 1.0KB | Call read_ref(\"obs_042\") if needed]"),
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