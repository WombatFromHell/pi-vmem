import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { extractBlocks, selectBlocks } from "../src/core/rank.ts";
import type { VmemMessageLike } from "../src/core/types.ts";

const assistantCalls = (
  ...calls: Array<{ name: string; arguments: unknown }>
): VmemMessageLike => ({
  role: "assistant",
  content: calls.map((c) => ({ type: "toolCall", name: c.name, arguments: c.arguments })),
});
const error = (text: string): VmemMessageLike => ({
  role: "toolResult",
  toolName: "bash",
  isError: true,
  content: [{ type: "text", text }],
});

describe("ranked block selection", () => {
  it("classifies edits, tests, commands and errors", () => {
    const blocks = extractBlocks([
      assistantCalls({ name: "edit", arguments: { path: "src/a.ts" } }),
      assistantCalls({ name: "bash", arguments: { command: "npm test" } }),
      assistantCalls({ name: "test", arguments: { pattern: "x" } }),
      error("boom"),
    ]);
    assert.deepEqual(
      blocks.map((b) => b.kind),
      ["edit", "command", "test", "error"],
    );
    assert.ok(blocks[3]!.score > blocks[0]!.score, "errors outrank edits");
  });

  it("selects under budget by score, then returns them in range order", () => {
    const blocks = extractBlocks([
      assistantCalls({ name: "bash", arguments: { command: "ls" } }),
      error("test suite failed"),
      assistantCalls({ name: "edit", arguments: { path: "src/b.ts" } }),
    ]);
    const chosen = selectBlocks(blocks, 25);
    assert.ok(chosen.length < blocks.length, "budget binds");
    assert.ok(
      chosen.some((b) => b.kind === "error"),
      "the error survives",
    );
    const indexes = chosen.map((b) => b.index);
    assert.deepEqual(
      indexes,
      [...indexes].sort((a, b) => a - b),
      "range order",
    );
  });

  it("is deterministic regardless of input order of equal-score blocks", () => {
    const a = extractBlocks([
      assistantCalls({ name: "bash", arguments: { command: "x" } }),
      assistantCalls({ name: "bash", arguments: { command: "y" } }),
    ]);
    const b = extractBlocks([
      assistantCalls({ name: "bash", arguments: { command: "y" } }),
      assistantCalls({ name: "bash", arguments: { command: "x" } }),
    ]);
    assert.deepEqual(
      selectBlocks(a, 100)
        .map((x) => x.text)
        .sort(),
      selectBlocks(b, 100)
        .map((x) => x.text)
        .sort(),
    );
  });

  it("ignores non-toolCall assistant content", () => {
    assert.deepEqual(extractBlocks([{ role: "assistant", content: "just talking" }]), []);
  });
});
