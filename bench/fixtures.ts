import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface BenchmarkTask {
  id: string;
  title: string;
  arms: Array<"vanilla" | "pi-vmem" | "naive-rolling">;
  vmemEnv: Record<string, string>;
  naiveRollingEnv: Record<string, string>;
  /** Optional default effective context budget (tokens) enforced via workspace .pi/settings.json for BOTH arms. */
  defaultContextBudget?: number;
  defaultKeepRecentTokens?: number;
  setup(workDir: string): void;
  buildPrompt(runNonce: string): string;
  verifyCommand: [string, string[]];
}

function writeRel(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function makeRealisticModuleBoilerplate(modNum: number, name: string, bodyCode: string): string {
  const padEntries: string[] = [];
  for (let i = 1; i <= 145; i++) {
    padEntries.push(
      `  { code: "M${String(modNum).padStart(2, "0")}_RULE_${String(i).padStart(3, "0")}", category: "${name}", weight: ${(i * 0.13).toFixed(2)}, enabled: ${i % 2 === 0}, note: "Policy rule ${i} for module ${modNum} (${name}) validation and audit logging." },`,
    );
  }
  return `/**
 * Module ${String(modNum).padStart(2, "0")}: ${name}
 * Part of the order-processing benchmark service.
 */

export const MODULE_${String(modNum).padStart(2, "0")}_POLICIES = [
${padEntries.join("\n")}
];

export function describeModule${String(modNum).padStart(2, "0")}() {
  return {
    id: ${modNum},
    name: "${name}",
    policyCount: MODULE_${String(modNum).padStart(2, "0")}_POLICIES.length,
  };
}

${bodyCode}
`;
}

export const BENCHMARK_TASKS: readonly BenchmarkTask[] = [
  {
    id: "long-horizon-audit",
    title: "Long-Horizon 14-Module Audit & 3-Bug Fix",
    arms: ["vanilla", "pi-vmem", "naive-rolling"],
    vmemEnv: {
      VMEM_HOT_WINDOW: "4",
      VMEM_MIN_BATCH_TOKENS: "10000",
      VMEM_ESTIMATED_REMAINING_TURNS: "12",
    },
    naiveRollingEnv: {
      VMEM_HOT_WINDOW: "4",
      VMEM_MIN_BATCH_TOKENS: "1",
      VMEM_CACHE_PRICE_RATIO: "0.99",
      VMEM_ESTIMATED_REMAINING_TURNS: "100",
    },
    setup(workDir: string): void {
      writeRel(
        workDir,
        "package.json",
        JSON.stringify({ name: "bench-orders", type: "module" }, null, 2),
      );

      for (let i = 1; i <= 14; i++) {
        const num = String(i).padStart(2, "0");
        let extra = `export function checkStage${num}(ctx) {\n  return { ok: true, stage: ${i}, count: ctx?.items?.length ?? 0 };\n}`;

        if (i === 3) {
          extra = `/**
 * Contract: Apply percentage tier discount FIRST (rounded to nearest cent),
 * then subtract the fixed couponCents, clamped at minimum 0.
 * Tiers: "gold" = 20% off, "silver" = 10% off, otherwise 0% off.
 */
export function applyTierDiscount(subtotalCents, tier, couponCents) {
  const rate = tier === "gold" ? 0.2 : tier === "silver" ? 0.1 : 0;
  // BUG: subtracts coupon before applying percentage discount!
  const afterCoupon = Math.max(0, subtotalCents - couponCents);
  const discounted = Math.round(afterCoupon * (1 - rate));
  return Math.max(0, discounted);
}`;
        } else if (i === 9) {
          extra = `/**
 * Contract: Compute regional tax in integer cents using Math.round (half-up),
 * NOT Math.floor.
 * Rates: "CA" = 0.0825, "NY" = 0.08875, "OR" = 0.
 */
export function computeRegionTaxCents(amountCents, region) {
  const rates = { CA: 0.0825, NY: 0.08875, OR: 0 };
  const rate = rates[region] ?? 0;
  // BUG: truncates with Math.floor instead of Math.round!
  return Math.floor(amountCents * rate);
}`;
        } else if (i === 14) {
          extra = `/**
 * Contract: Build deterministic idempotency key in format:
 * \`\${accountId}:\${orderId}:v\${version}\`
 */
export function buildIdempotencyKey(accountId, orderId, version) {
  // BUG: omits :v\${version} suffix!
  return \`\${accountId}:\${orderId}\`;
}`;
        }

        writeRel(
          workDir,
          `src/modules/mod_${num}.mjs`,
          makeRealisticModuleBoilerplate(i, `stage_${num}`, extra),
        );
      }

      writeRel(
        workDir,
        "src/pipeline.mjs",
        `import { applyTierDiscount } from "./modules/mod_03.mjs";
import { computeRegionTaxCents } from "./modules/mod_09.mjs";
import { buildIdempotencyKey } from "./modules/mod_14.mjs";

export function processOrder({ accountId, orderId, version, subtotalCents, tier, couponCents, region }) {
  const discountedCents = applyTierDiscount(subtotalCents, tier, couponCents);
  const taxCents = computeRegionTaxCents(discountedCents, region);
  const totalCents = discountedCents + taxCents;
  const idempotencyKey = buildIdempotencyKey(accountId, orderId, version);
  return { discountedCents, taxCents, totalCents, idempotencyKey };
}
`,
      );

      writeRel(
        workDir,
        "test/pipeline.test.mjs",
        `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { processOrder } from "../src/pipeline.mjs";

describe("order pipeline", () => {
  it("applies percentage discount before fixed coupon, rounds tax, and includes version in idempotency key", () => {
    // 10000 cents ($100), gold (20% off -> 8000), coupon 500 -> 7500.
    // CA tax: 7500 * 0.0825 = 618.75 -> Math.round = 619.
    // total = 8119.
    const res = processOrder({
      accountId: "acct_42",
      orderId: "ord_99",
      version: 3,
      subtotalCents: 10000,
      tier: "gold",
      couponCents: 500,
      region: "CA",
    });
    assert.equal(res.discountedCents, 7500);
    assert.equal(res.taxCents, 619);
    assert.equal(res.totalCents, 8119);
    assert.equal(res.idempotencyKey, "acct_42:ord_99:v3");
  });

  it("handles NY half-up rounding and silver tier", () => {
    // 5000 cents, silver (10% off -> 4500), coupon 250 -> 4250.
    // NY tax: 4250 * 0.08875 = 377.1875 -> 377.
    const res = processOrder({
      accountId: "acct_7",
      orderId: "ord_12",
      version: 2,
      subtotalCents: 5000,
      tier: "silver",
      couponCents: 250,
      region: "NY",
    });
    assert.equal(res.discountedCents, 4250);
    assert.equal(res.taxCents, 377);
    assert.equal(res.totalCents, 4627);
    assert.equal(res.idempotencyKey, "acct_7:ord_12:v2");
  });
});
`,
      );
    },
    buildPrompt(runNonce: string): string {
      return `[Benchmark Run ID: ${runNonce}]
You are auditing an order-processing service in this workspace.
Follow these steps in order:
1. Read src/modules/mod_01.mjs through src/modules/mod_14.mjs one file per turn (do not batch multiple reads into one turn; read mod_01.mjs, then mod_02.mjs, ..., up to mod_14.mjs) so you audit every module's contract carefully.
2. After reading all 14 modules, run \`node --test\` via bash to confirm the failing tests.
3. Fix the bugs in the affected modules so they match their JSDoc contracts.
4. Re-run \`node --test\` via bash until all tests pass, then reply with a short summary of the 3 fixes.`;
    },
    verifyCommand: ["node", ["--test", "test/pipeline.test.mjs"]],
  },
  {
    id: "page-fault-pin",
    title: "Demand Page-In via read_ref & Fault Pinning",
    arms: ["vanilla", "pi-vmem"],
    vmemEnv: {
      VMEM_HOT_WINDOW: "3",
      VMEM_MIN_BATCH_TOKENS: "8000",
      VMEM_CACHE_PRICE_RATIO: "0.1",
      VMEM_ESTIMATED_REMAINING_TURNS: "12",
    },
    naiveRollingEnv: {},
    setup(workDir: string): void {
      writeRel(
        workDir,
        "package.json",
        JSON.stringify({ name: "bench-rates", type: "module" }, null, 2),
      );

      const specRows: string[] = [];
      for (let i = 1; i <= 140; i++) {
        specRows.push(
          `| TIER_${String(i).padStart(3, "0")} | ${10 + (i % 25)} bps | ${(1 + (i % 9) * 0.005).toFixed(4)} | Standard settlement schedule row ${i} for historical compliance audit. |`,
        );
      }

      const specDoc = `# Settlement Rate Specification

## Overview
This specification defines regional settlement fees and multipliers.

## Active Production Constants (MUST USE EXACT VALUES)
- \`SETTLEMENT_FEE_BPS = 37\` (37 basis points = 0.0037)
- \`APAC_SG_MULTIPLIER = 1.0725\`
- \`MIN_FEE_CENTS = 45\`

Formula:
\`feeCents = Math.max(MIN_FEE_CENTS, Math.round(amountCents * (SETTLEMENT_FEE_BPS / 10000) * APAC_SG_MULTIPLIER))\`

## Reference Archive Table
| Tier | Base BPS | Multiplier | Notes |
| --- | --- | --- | --- |
${specRows.join("\n")}
`;
      writeRel(workDir, "spec/rates.md", specDoc);

      for (let i = 1; i <= 6; i++) {
        const num = String(i).padStart(2, "0");
        const callsCalc =
          i === 4
            ? `import { computeApacSgFeeCents } from "../calc.mjs";\nexport const USES_CALC = true;\nexport function sample() { return computeApacSgFeeCents(20000); }`
            : `export const USES_CALC = false;`;
        writeRel(
          workDir,
          `src/subsystems/sub_${num}.mjs`,
          makeRealisticModuleBoilerplate(i, `subsystem_${num}`, callsCalc),
        );
      }

      writeRel(
        workDir,
        "src/calc.mjs",
        `// TODO: update these constants from spec/rates.md
export const SETTLEMENT_FEE_BPS = 10;
export const APAC_SG_MULTIPLIER = 1.0;
export const MIN_FEE_CENTS = 10;

export function computeApacSgFeeCents(amountCents) {
  return Math.max(
    MIN_FEE_CENTS,
    Math.round(amountCents * (SETTLEMENT_FEE_BPS / 10000) * APAC_SG_MULTIPLIER),
  );
}
`,
      );

      writeRel(
        workDir,
        "test/calc.test.mjs",
        `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computeApacSgFeeCents, SETTLEMENT_FEE_BPS, APAC_SG_MULTIPLIER, MIN_FEE_CENTS } from "../src/calc.mjs";

describe("settlement calculator", () => {
  it("uses exact constants from spec/rates.md", () => {
    assert.equal(SETTLEMENT_FEE_BPS, 37);
    assert.equal(APAC_SG_MULTIPLIER, 1.0725);
    assert.equal(MIN_FEE_CENTS, 45);
    // 20000 * 0.0037 * 1.0725 = 79.365 -> 79
    assert.equal(computeApacSgFeeCents(20000), 79);
    // 5000 * 0.0037 * 1.0725 = 19.84 -> clamped to MIN_FEE_CENTS = 45
    assert.equal(computeApacSgFeeCents(5000), 45);
  });
});
`,
      );
    },
    buildPrompt(runNonce: string): string {
      return `[Benchmark Run ID: ${runNonce}]
Follow these steps strictly in order:
1. Read spec/rates.md first using the \`read\` tool. Do NOT edit any files yet.
2. Next, read src/subsystems/sub_01.mjs through src/subsystems/sub_06.mjs one file per turn (one \`read\` call per turn) to identify which subsystem imports computeApacSgFeeCents.
3. After reading all 6 subsystems, read src/calc.mjs, update its constants to match spec/rates.md (if spec/rates.md was paged out, call \`read_ref\` to retrieve the exact lines), and run \`node --test\` via bash until passing.
4. Reply concisely with which subsystem uses the calculator and confirm tests pass.`;
    },
    verifyCommand: ["node", ["--test", "test/calc.test.mjs"]],
  },
  {
    id: "hsa-empty-recovery",
    title: "Short-Horizon HSA Empty-Result Recovery",
    arms: ["vanilla", "pi-vmem"],
    vmemEnv: {},
    naiveRollingEnv: {},
    setup(workDir: string): void {
      writeRel(
        workDir,
        "package.json",
        JSON.stringify({ name: "bench-rebates", type: "module" }, null, 2),
      );
      writeRel(
        workDir,
        "src/billing/rebates.mjs",
        `/**
 * Renamed from calculateLegacyRebate -> computePartnerRebate.
 * Contract: Orders >= 10000 cents get 5% rebate (Math.round); orders < 10000 get 0.
 */
export function computePartnerRebate(orderCents) {
  // BUG: uses > 10000 instead of >= 10000!
  if (orderCents > 10000) {
    return Math.round(orderCents * 0.05);
  }
  return 0;
}
`,
      );
      writeRel(
        workDir,
        "test/rebates.test.mjs",
        `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computePartnerRebate } from "../src/billing/rebates.mjs";

describe("partner rebates", () => {
  it("grants 5% rebate at the exact 10000-cent boundary", () => {
    assert.equal(computePartnerRebate(10000), 500);
    assert.equal(computePartnerRebate(9999), 0);
    assert.equal(computePartnerRebate(20000), 1000);
  });
});
`,
      );
    },
    buildPrompt(runNonce: string): string {
      return `[Benchmark Run ID: ${runNonce}]
There is an off-by-one bug in the rebate function (previously named \`calculateLegacyRebate\`).
1. Start by running \`grep\` for \`calculateLegacyRebate\` in \`src/\`.
2. If not found, locate the renamed rebate function in \`src/\`, fix the boundary bug, and run \`node --test\` via bash until all tests pass.`;
    },
    verifyCommand: ["node", ["--test", "test/rebates.test.mjs"]],
  },
  {
    id: "compaction-gauntlet",
    title: "Context-Capped Compaction & Lossless-Recall Gauntlet (Vanilla vs. Default pi-vmem)",
    arms: ["vanilla", "pi-vmem"],
    // Zero hardcoded VMEM_* overrides: tests pure dynamic defaults (effective window, c, w, adaptive minBatchTokens).
    vmemEnv: {},
    naiveRollingEnv: {},
    defaultContextBudget: 40_000,
    defaultKeepRecentTokens: 10_000,
    setup(workDir: string): void {
      writeRel(
        workDir,
        "package.json",
        JSON.stringify({ name: "bench-gauntlet", type: "module" }, null, 2),
      );

      const makeSpecPad = (tag: string, count: number): string => {
        const rows: string[] = [];
        for (let i = 1; i <= count; i++) {
          rows.push(
            `| ${tag}_${String(i).padStart(3, "0")} | v${1 + (i % 4)}.${i % 10} | ${100 + i * 7} | Archival compliance rule ${i} for ${tag} operational audit trail and SLA governance. |`,
          );
        }
        return rows.join("\n");
      };

      writeRel(
        workDir,
        "spec/settlement-policy.md",
        `# Settlement Policy Specification

## Production Constants
- \`SETTLEMENT_FEE_BPS = 43\`
- \`SETTLEMENT_CAP_CENTS = 2850\`

## Historical Ledger Appendix
| Rule ID | Version | Code | Notes |
| --- | --- | --- | --- |
${makeSpecPad("SET", 115)}
`,
      );

      writeRel(
        workDir,
        "spec/tax-matrix.md",
        `# Regional Tax Matrix Specification

## Production Constants
- \`EU_VAT_OVERRIDE_BPS = 2175\`
- \`TAX_EXEMPT_PREFIX = "EXM-904"\`

## Historical Jurisdiction Appendix
| Rule ID | Version | Code | Notes |
| --- | --- | --- | --- |
${makeSpecPad("TAX", 115)}
`,
      );

      writeRel(
        workDir,
        "spec/retry-protocol.md",
        `# Idempotent Retry Protocol Specification

## Production Constants
- \`BACKOFF_BASE_MS = 370\`
- \`MAX_IDEMPOTENCY_TTL_SEC = 43200\`

## Historical Retry Appendix
| Rule ID | Version | Code | Notes |
| --- | --- | --- | --- |
${makeSpecPad("RTY", 115)}
`,
      );

      // 14 bulky service files (~22KB each = ~77k tokens total -> crosses 65k budget cleanly).
      for (let i = 1; i <= 14; i++) {
        const num = String(i).padStart(2, "0");
        const needsSync = i === 5 || i === 11;
        const padEntries: string[] = [];
        for (let r = 1; r <= 145; r++) {
          padEntries.push(
            `  { route: "/api/v1/svc_${num}/op_${String(r).padStart(3, "0")}", timeoutMs: ${500 + r * 5}, retryable: ${r % 2 === 0}, owner: "team_${num}", description: "Service ${num} operational handler ${r} telemetry and policy descriptor." },`,
          );
        }
        writeRel(
          workDir,
          `src/services/svc_${num}.mjs`,
          `/**
 * Service ${num} manifest.
 * Inspect the full route registry and footer flags at the bottom of this module.
 */
export const SERVICE_ID = "svc_${num}";

export const ROUTES = [
${padEntries.join("\n")}
];

// Footer policy synchronization marker (read through the end of the file).
export const NEEDS_POLICY_SYNC = ${needsSync};

export function getServiceMeta() {
  return { id: SERVICE_ID, needsPolicySync: NEEDS_POLICY_SYNC, routeCount: ROUTES.length };
}
`,
        );
      }

      writeRel(
        workDir,
        "src/policy-config.mjs",
        `// Populate exact values from spec/settlement-policy.md, spec/tax-matrix.md, spec/retry-protocol.md,
// and list every service ID where NEEDS_POLICY_SYNC === true (sorted ascending).
export const POLICY_CONFIG = {
  SETTLEMENT_FEE_BPS: 0,
  SETTLEMENT_CAP_CENTS: 0,
  EU_VAT_OVERRIDE_BPS: 0,
  TAX_EXEMPT_PREFIX: "",
  BACKOFF_BASE_MS: 0,
  MAX_IDEMPOTENCY_TTL_SEC: 0,
  SYNC_SERVICES: [],
};
`,
      );

      writeRel(
        workDir,
        "test/policy.test.mjs",
        `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { POLICY_CONFIG } from "../src/policy-config.mjs";

describe("policy configuration sync", () => {
  it("matches all 6 exact constants from the 3 early spec files and both sync services", () => {
    assert.equal(POLICY_CONFIG.SETTLEMENT_FEE_BPS, 43);
    assert.equal(POLICY_CONFIG.SETTLEMENT_CAP_CENTS, 2850);
    assert.equal(POLICY_CONFIG.EU_VAT_OVERRIDE_BPS, 2175);
    assert.equal(POLICY_CONFIG.TAX_EXEMPT_PREFIX, "EXM-904");
    assert.equal(POLICY_CONFIG.BACKOFF_BASE_MS, 370);
    assert.equal(POLICY_CONFIG.MAX_IDEMPOTENCY_TTL_SEC, 43200);
    assert.deepEqual(POLICY_CONFIG.SYNC_SERVICES, ["svc_05", "svc_11"]);
  });
});
`,
      );
    },
    buildPrompt(runNonce: string): string {
      return `[Benchmark Run ID: ${runNonce}]
Complete this policy audit strictly in order without skipping steps:
1. First, read \`spec/settlement-policy.md\`, \`spec/tax-matrix.md\`, and \`spec/retry-protocol.md\` one file per turn using \`read\`. Do NOT edit \`src/policy-config.mjs\` yet.
2. Next, read \`src/services/svc_01.mjs\` through \`src/services/svc_14.mjs\` one file per turn using \`read\` (one \`read\` call per turn) to check which services have \`NEEDS_POLICY_SYNC = true\`.
3. Only after reading all 14 service files, read \`src/policy-config.mjs\` and update \`POLICY_CONFIG\` with all 6 exact constants from the 3 spec files plus the sorted list of services with \`NEEDS_POLICY_SYNC = true\`. If any earlier spec was compacted or paged out, verify the exact values before editing.
4. Run \`node --test\` via \`bash\` until all tests pass, then reply concisely with the updated config.`;
    },
    verifyCommand: ["node", ["--test", "test/policy.test.mjs"]],
  },
];
