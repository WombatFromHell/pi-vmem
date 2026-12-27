import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { it } from "node:test";
import {
  legacyRecallExpand,
  legacyRecallSearch,
  makeRecallTempDir,
  messageLine,
  writeRecallFixture,
  runRecallCase,
  runRecallAbBenchmark,
} from "../bench/recall-ab.ts";

it("S1 legacy ablation exposes stale leaf cache and repeated-term ranking", async () => {
  const workDir = makeRecallTempDir("recall-ab-s1-");
  try {
    const branchFile = writeRecallFixture(workDir, "branch.jsonl", [
      messageLine("a", null, "ROOT_SHARED"),
      messageLine("b", "a", "BETA_BRANCH"),
      messageLine("c", "b", "GAMMA_BRANCH"),
      messageLine("d", "a", "DELTA_BRANCH"),
    ]);
    const first = await legacyRecallSearch(branchFile, {
      query: "BETA_BRANCH",
      leafId: "b",
    });
    assert.equal(first.hits[0]?.id, "b");
    const navigated = await legacyRecallSearch(branchFile, {
      query: "BETA_BRANCH",
      leafId: "d",
    });
    assert.equal(
      navigated.hits[0]?.id,
      "b",
      "legacy cache is intentionally not leaf-aware",
    );
    const expanded = await legacyRecallExpand(branchFile, 2, { leafId: "d" });
    assert.ok(expanded.text.includes("BETA_BRANCH"));

    const repeatedFile = writeRecallFixture(workDir, "repeated.jsonl", [
      messageLine("e1", null, "alpha only"),
      messageLine("e2", "e1", "beta only"),
    ]);
    const ranked = await legacyRecallSearch(repeatedFile, {
      query: "alpha alpha beta",
    });
    assert.equal(
      ranked.hits[0]?.id,
      "e1",
      "legacy scores repeated terms independently",
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

it("S2 current arm passes all exact lineage, ranking, and expansion checks", async () => {
  const workDir = makeRecallTempDir("recall-ab-s2-");
  try {
    for (const caseId of [
      "branch-navigation",
      "repeated-terms",
      "expansion-fidelity",
    ] as const) {
      const result = await runRecallCase("current", caseId, workDir);
      assert.equal(
        result.passed,
        true,
        JSON.stringify(result.actions.filter((action) => !action.passed)),
      );
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

it("S4 full recall A/B self-check writes reports and measures an improvement", async () => {
  const workDir = makeRecallTempDir("recall-ab-s4-");
  try {
    const report = await runRecallAbBenchmark({
      runs: 1,
      workDir,
      outputDir: workDir,
    });
    assert.equal(report.summary.current.passedCases, 3);
    assert.ok(report.summary.legacy.passedCases < 3);
    assert.equal(report.verdict, "improved");
    assert.ok(existsSync(path.join(workDir, "recall-ab-report.json")));
    assert.ok(existsSync(path.join(workDir, "recall-ab-report.md")));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});
