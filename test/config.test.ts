import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_ENGINE_SETTINGS } from "../src/core/gate.ts";
import { hasExplicitOverride, parseVmemConfig, resolveVmemConfig } from "../src/core/config.ts";

const env = (raw: Record<string, string> = {}): NodeJS.ProcessEnv =>
  raw as unknown as NodeJS.ProcessEnv;

describe("pi-vmem-config.json resolution", () => {
  it("falls back to defaults when the file is missing or unparseable", () => {
    for (const raw of [undefined, "", "{not json", "[]", "42"]) {
      const resolved = resolveVmemConfig(parseVmemConfig(raw), env());
      assert.equal(resolved.mode, DEFAULT_ENGINE_SETTINGS.mode);
      assert.equal(resolved.minBatchTokens, DEFAULT_ENGINE_SETTINGS.minBatchTokens);
      assert.equal(resolved.localHighWaterRatio, DEFAULT_ENGINE_SETTINGS.localHighWaterRatio);
      assert.equal(resolved.hardCeilingRatio, DEFAULT_ENGINE_SETTINGS.hardCeilingRatio);
      assert.equal(resolved.compaction.enabled, true);
      assert.equal(resolved.compaction.mode, "vmem");
    }
  });

  it("applies file values over defaults and ignores unknown keys", () => {
    const file = parseVmemConfig(
      JSON.stringify({
        mode: "local",
        localHighWaterRatio: 0.4,
        hotWindowTurns: 5,
        compaction: { mode: "delegate" },
        futureKnob: { nested: true },
      }),
    );
    const resolved = resolveVmemConfig(file, env());
    assert.equal(resolved.mode, "local");
    assert.equal(resolved.localHighWaterRatio, 0.4);
    assert.equal(resolved.hotWindowTurns, 5);
    assert.equal(resolved.compaction.mode, "delegate");
    assert.equal(resolved.compaction.enabled, true);
    assert.equal("futureKnob" in resolved, false);
  });

  it('reads the pre-rename "vctx" compaction mode as "vmem"', () => {
    const fromFile = resolveVmemConfig(
      parseVmemConfig(JSON.stringify({ compaction: { mode: "vctx" } })),
      env(),
    );
    assert.equal(fromFile.compaction.mode, "vmem");
    const fromEnv = resolveVmemConfig(parseVmemConfig("{}"), env({ VMEM_COMPACTION: "vctx" }));
    assert.equal(fromEnv.compaction.mode, "vmem");
    assert.equal(
      resolveVmemConfig(parseVmemConfig("{}"), env({ VMEM_COMPACTION: "delegate" })).compaction
        .mode,
      "delegate",
      "the alias must not swallow other modes",
    );
  });

  it("lets env win over the file, and rejects out-of-range env values", () => {
    const file = parseVmemConfig(
      JSON.stringify({ localHighWaterRatio: 0.4, minBatchTokens: 5_000 }),
    );
    assert.equal(
      resolveVmemConfig(file, env({ VMEM_LOCAL_HIGH_WATER: "0.7" })).localHighWaterRatio,
      0.7,
    );
    // Out of range -> file value, not the default and not a wedge.
    assert.equal(
      resolveVmemConfig(file, env({ VMEM_LOCAL_HIGH_WATER: "5" })).localHighWaterRatio,
      0.4,
    );
    assert.equal(
      resolveVmemConfig(file, env({ VMEM_MIN_BATCH_TOKENS: "abc" })).minBatchTokens,
      5_000,
    );
    assert.equal(resolveVmemConfig(file, env({ VMEM_MODE: "sideways" })).mode, "auto");
  });

  it("parses boolean env spellings", () => {
    for (const off of ["0", "false", "NO", " off "]) {
      assert.equal(
        resolveVmemConfig({}, env({ VMEM_INTERCEPT_COMPACT: off })).compaction.enabled,
        false,
        off,
      );
    }
    for (const on of ["1", "TRUE", "yes", "on"]) {
      assert.equal(
        resolveVmemConfig({}, env({ VMEM_INTERCEPT_COMPACT: on })).compaction.enabled,
        true,
        on,
      );
    }
    assert.equal(
      resolveVmemConfig({ compaction: { enabled: false } }, env({ VMEM_INTERCEPT_COMPACT: "1" }))
        .compaction.enabled,
      true,
    );
  });

  it("reports which knobs were set explicitly, from either source", () => {
    const file = parseVmemConfig(JSON.stringify({ minBatchTokens: 5_000 }));
    assert.equal(hasExplicitOverride("minBatchTokens", file, env()), true);
    assert.equal(hasExplicitOverride("cachePriceRatio", file, env()), false);
    assert.equal(
      hasExplicitOverride("cachePriceRatio", file, env({ VMEM_CACHE_PRICE_RATIO: "0.1" })),
      true,
    );
    // Blank env is not an override.
    assert.equal(
      hasExplicitOverride("cachePriceRatio", file, env({ VMEM_CACHE_PRICE_RATIO: "  " })),
      false,
    );
  });
});
it("reads skipCustomTypes from the file and lets env override it", () => {
  const file = parseVmemConfig(JSON.stringify({ skipCustomTypes: ["a", "b", 3] }));
  assert.deepEqual(file.skipCustomTypes, ["a", "b"]);
  assert.deepEqual(resolveVmemConfig(file, {}).skipCustomTypes, ["a", "b"]);
  assert.deepEqual(resolveVmemConfig(file, { VMEM_SKIP_CUSTOM_TYPES: "x, y " }).skipCustomTypes, [
    "x",
    "y",
  ]);
  assert.deepEqual(resolveVmemConfig({}, {}).skipCustomTypes, []);
});

it("reads the cadence knobs from env, then defaults", () => {
  const resolved = resolveVmemConfig(
    {},
    {
      VMEM_MIN_REQUESTS_BETWEEN: "3",
      VMEM_FIRST_FOLD_SCALE: "1.5",
    },
  );
  assert.equal(resolved.minimumRequestsSinceCompaction, 3);
  assert.equal(resolved.firstCompactionRequestScale, 1.5);

  const fallback = resolveVmemConfig({}, {});
  assert.equal(
    fallback.minimumRequestsSinceCompaction,
    DEFAULT_ENGINE_SETTINGS.minimumRequestsSinceCompaction,
  );
  assert.equal(
    fallback.firstCompactionRequestScale,
    DEFAULT_ENGINE_SETTINGS.firstCompactionRequestScale,
  );
});
