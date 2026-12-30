import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { buildDeterministicSummary } from "../src/core/compaction-summary.ts";
import type { VmemMessageLike } from "../src/core/types.ts";

/**
 * Smoke test for repeated algorithmic compactions after tool folds.
 *
 * Observed failure: each summary re-inlined the entire previous summary under
 * Carried Forward, so nested "## Carried Forward"/"## Task"/"## Recall"
 * checkpoints and the same anchors/handles/recall rows repeated on every
 * compaction. pi-vcc merges previous sections with per-section dedup, and
 * SoL-Pi keeps checkpoint/observation state out of the context as stable ids.
 */
describe("repeated compaction does not re-carry redundant context", () => {
  const handle =
    '[Paged out #obs_001 | bash npm test | 12 lines, 640B | Call read_ref("obs_001") if needed]';
  const command = "npm test -- --watch=false";

  const assistantWithRepeatedCalls = (): VmemMessageLike => ({
    role: "assistant",
    content: [
      { type: "toolCall", name: "bash", arguments: { command } },
      // Same polling command twice in one turn: rank selection must dedup too.
      { type: "toolCall", name: "bash", arguments: { command } },
    ],
  });

  const parseHeaders = (summary: string): string[] =>
    [...summary.matchAll(/^## (.+)$/gm)].map((match) => match[1]!);

  it("keeps one section copy, stable task, and stable size across five compactions", () => {
    let previousSummary: string | undefined;
    const lengths: number[] = [];
    const summaries: string[] = [];

    for (let round = 1; round <= 5; round++) {
      const messages: VmemMessageLike[] = [
        ...(round === 1 ? [{ role: "user", content: "fix the folding deadlock" }] : []),
        assistantWithRepeatedCalls(),
        {
          role: "toolResult",
          toolName: "bash",
          content: [{ type: "text", text: handle }],
          isError: false,
        },
      ];
      const summary = buildDeterministicSummary({
        messagesToSummarize: messages,
        turnPrefixMessages: [],
        isSplitTurn: false,
        fileOps: {
          read: new Set(["src/core/engine.ts"]),
          written: new Set(),
          edited: new Set(["src/core/compaction-summary.ts"]),
        },
        previousSummary,
        recallRefs: [1, 2, 3],
      });

      summaries.push(summary);
      lengths.push(summary.length);
      previousSummary = summary;

      const headers = parseHeaders(summary);
      assert.equal(
        new Set(headers).size,
        headers.length,
        `round ${round}: section headers must not nest or repeat (${headers.join(", ")})`,
      );
      assert.equal(
        (summary.match(/^## Carried Forward$/gm) ?? []).length,
        1,
        `round ${round}: exactly one Carried Forward header`,
      );
      assert.doesNotMatch(summary, /^## Carried Forward\n## /m, "no nested markdown checkpoint");
      assert.doesNotMatch(summary, /^## Recall\n## /m, "no nested recall checkpoint");

      assert.match(
        summary,
        /^## Task\nfix the folding deadlock$/m,
        `round ${round}: task survives later ranges with no user message`,
      );
      assert.equal(
        (
          summary.match(
            new RegExp(`^- command: ${command.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "gm"),
          ) ?? []
        ).length,
        1,
        `round ${round}: repeated command anchor emitted once`,
      );
      assert.equal(
        (summary.match(/^- obs_001:/gm) ?? []).length,
        1,
        `round ${round}: folded observation listed once`,
      );
      for (const row of [1, 2, 3]) {
        assert.equal(
          (summary.match(new RegExp(`^- #${row}:`, "gm")) ?? []).length,
          1,
          `round ${round}: recall row #${row} listed once`,
        );
      }
    }

    assert.equal(
      summaries[4],
      summaries[3],
      "after merging once, identical later compactions must be byte-identical (no ballooning)",
    );
    assert.ok(
      lengths[4]! <= lengths[1]! + 200,
      `summary must not grow with each compaction (round1=${lengths[0]}, round5=${lengths[4]})`,
    );
  });
});
