import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { CacheDebt } from "../src/core/debt.ts";

describe("cache debt", () => {
  it("charges the write premium a fold incurs", () => {
    const debt = new CacheDebt();
    debt.accrue(1_000, 0.1); // a read is 10% of a write
    assert.equal(debt.outstanding, 9_000, "1000 tokens rewritten cost 9000 tokens of premium");
  });

  it("is repaid by requests that read instead of rewriting", () => {
    const debt = new CacheDebt();
    debt.accrue(1_000, 0.1);
    debt.repay(4_000);
    assert.equal(debt.outstanding, 5_000);
    debt.repay(9_900);
    assert.equal(debt.outstanding, 0, "repayment never goes negative");
  });

  it("ignores nonsense inputs", () => {
    const debt = new CacheDebt();
    debt.accrue(0, 0.1);
    debt.accrue(1_000, 0);
    debt.accrue(1_000, 1); // no premium when reads cost the same as writes
    debt.repay(-5);
    assert.equal(debt.outstanding, 0);
  });

  it("survives a restart", () => {
    const debt = new CacheDebt();
    debt.accrue(1_000, 0.25);
    const restored = new CacheDebt();
    restored.restore(debt.snapshot());
    assert.equal(restored.outstanding, debt.outstanding);
    restored.restore(undefined);
    assert.equal(restored.outstanding, 3_000, "a missing snapshot changes nothing");
  });
});
