# pi-vmem Benchmark Report

Every result below was measured on the **final codebase** (`hotWindowMaxRatio = 0.30` normally, `0.15` during forced `hard_ceiling`/`local_high_water` flushes with `minHotWindowTurns = 2`, adaptive `minBatchTokens = 35%` capped at `20k`, `hardCeilingRatio = 0.80` with `0.95` imminent-overflow bypass, dynamic `model.contextWindow - compaction.reserveTokens`, dynamic model-cost `c`/`w`, and self-calibrating `charsPerToken`).

## 1. Methodology

- **Tier 1 (`bench/tier1-replay.ts`):** Deterministic replay of 6 anonymized real long-horizon Pi sessions (`190-326` turns, `166k-368k` peak raw tokens) through 3 arms (`vanilla`, `naive-rolling`, `pi-vmem`), scored with `OwnCacheMeter` (`H_t = min(P_t, LCP_t)`).
- **Tier 2 (`bench/tier2-live-ab.ts`):** Live 1-to-1 paired headless Pi (`--mode json`) A/B runs on isolated synthetic repos (`bench/fixtures.ts`) with objective `node --test` verifiers and unique per-run prompt nonces to eliminate cross-arm prefix-cache leakage.
- **Zero manual tuning:** Every live `pi-vmem` run uses pure default configuration (zero `VMEM_*` env overrides) against native vanilla Pi under an identical `40k` effective context budget configured via workspace `.pi/settings.json` (`compaction.reserveTokens = model.contextWindow - 40000`, `keepRecentTokens = 10000`).

---

## 2. Tier 1: Real Long-Horizon Pi Sessions (6 Sessions, 190 to 326 Turns, 166k to 368k Peak)

| Pricing Regime                       | Vanilla (Unfolded) |                Naive Rolling Masking |                                    `pi-vmem` (Default) |                `pi-vmem` Warm Cache Hit |
| ------------------------------------ | -----------------: | -----------------------------------: | -----------------------------------------------------: | --------------------------------------: |
| **Anthropic 10x (`c=0.10, w=1.25`)** |         28,897,645 |     19,175,426 (-33.6%, 838 flushes) | **17,799,909 (-38.4% vs. vanilla, -7.2% vs. rolling)** | **97.4% - 99.1%** (1-3 flushes/session) |
| **Standard 10x (`c=0.10, w=1.00`)**  |         28,457,749 |     17,052,204 (-40.1%, 838 flushes) |                    **17,213,695 (-39.5% vs. vanilla)** | **97.4% - 99.1%** (1-3 flushes/session) |
| **DeepSeek 50x (`c=0.02, w=1.00`)**  |          7,099,216 | 10,204,753 (**+43.7%**, 838 flushes) | **5,557,154 (-21.7% vs. vanilla, -45.5% vs. rolling)** | **97.8% - 99.0%** (1-2 flushes/session) |

---

## 3. Tier 2: Live Paired Compaction Gauntlet (`40k` Cap, 3 Models Across 2 Providers)

Workload (`compaction-gauntlet`): 3 early spec files containing 6 exact non-guessable production constants + 14 bulky service modules (~95k raw tokens if read in full) + cross-file config sync verified by `node --test` (`360s` per-run timeout).

| Provider / Model                                       | Window / Auto `c, w`       | Arm       | Result      | Turns | LLM Compactions (Pause) | Prov Warm Hit | Own-Cache Hit | Uncached In | Cache Read |   Cost (USD) | Wall (p95)         |
| ------------------------------------------------------ | -------------------------- | --------- | ----------- | ----: | ----------------------- | ------------: | ------------: | ----------: | ---------: | -----------: | ------------------ |
| `commandcode` / `deepseek/deepseek-v4.1-flash` (`low`) | `1,000,000` / `0.02, 1.00` | `vanilla` | **TIMEOUT** |    15 | 2 (37.1s)               |         65.1% |           n/a |     111,171 |    202,240 |     $0.02126 | 360.1s (15.5s)     |
| `commandcode` / `deepseek/deepseek-v4.1-flash` (`low`) | `1,000,000` / `0.02, 1.00` | `pi-vmem` | **PASS**    |    22 | **0 (0.0s)**            |         61.7% |         52.6% |     200,342 |    318,208 |     $0.03350 | **197.0s** (20.0s) |
| `commandcode` / `z-ai/glm-5.3-flash` (`low`)           | `1,048,576` / `0.20, 1.00` | `vanilla` | PASS        |    21 | 3 (36.9s)               |         68.4% |           n/a |     142,129 |    301,280 |     $0.03455 | 91.0s (3.4s)       |
| `commandcode` / `z-ai/glm-5.3-flash` (`low`)           | `1,048,576` / `0.20, 1.00` | `pi-vmem` | **PASS**    |    21 | **0 (0.0s)**            |         60.7% |         49.1% |     180,000 |    273,280 |     $0.03591 | **52.0s** (3.7s)   |
| `openai-codex` / `gpt-6.3-astra` (`medium`)            | `272,000` / `0.05, 1.25`   | `vanilla` | PASS        |    23 | 0 (0.0s)                |         96.6% |           n/a |       5,596 |     90,440 |     $0.12074 | 64.7s (4.7s)       |
| `openai-codex` / `gpt-6.3-astra` (`medium`)            | `272,000` / `0.05, 1.25`   | `pi-vmem` | **PASS**    |    23 | **0 (0.0s)**            |     **96.8%** |     **96.7%** |   **5,460** |     88,505 | **$0.11892** | 69.2s (**4.2s**)   |

_Note:_

- _`google/gemini-3.8-flash` on `commandcode` returned an immediate Turn-2 upstream error on both arms during this pass and is omitted._

### Key Takeaways

- **100% elimination of LLM compaction pauses across all 3 models:** `pi-vmem` triggered **0 LLM compactions (`0.0s`)** vs. vanilla's **5 LLM compactions (`74.0s` stalled)**.
- **Major wall-clock wins under context pressure:**
  - `deepseek/deepseek-v4.1-flash`: `pi-vmem` **passed in `197.0s`** while vanilla **timed out at `360.1s`** after 2 compactions (**-45%** wall time).
  - `z-ai/glm-5.3-flash`: `pi-vmem` **passed in `52.0s`** vs. vanilla's **`91.0s`** (**-43%** wall time, identical 21 turns, near-identical cost `$0.0359` vs. `$0.0346`).
- **Zero-overhead frontier parity:** On `openai-codex / gpt-6.3-astra` (`medium`), the model used targeted line-range reads (~5.5k tokens total) and `pi-vmem` stayed completely passive (`0` flushes, `96.8%` provider cache hit vs. `96.7%` own-cache meter, lower cost `$0.11892` vs. `$0.12074`, lower p95 `4.2s` vs. `4.7s`).
- **Long-horizon cost savings (Tier 1, realistic 200k+ windows):** On 6 real 190-326 turn Pi sessions, `pi-vmem` cut billed tokens **-38.4% to -39.5%** at `c = 0.10` and **-21.7%** at `c = 0.02` (vs. naive rolling masking inflating `c = 0.02` cost by **+43.7%**), holding **97.4%-99.1%** warm cache hit rates with only 1-3 flushes per session.

## 4. Live Production Trace (Full `272k` Window, Real Application Repo)

To complement the offline replays (Tier 1) and the `40k`-capped synthetic gauntlet (Tier 2), we also observed `pi-vmem` with pure default settings on an anonymized **152-turn live coding session** (`gpt-6.3-astra`, `272k` context window) in a production TypeScript application repo:

| Session Phase                        | Turns     | Provider Actual Input Tokens |          Flushes | Folded Tool Results | Page Faults | LLM Compactions |
| ------------------------------------ | --------- | ---------------------------: | ---------------: | ------------------: | ----------: | --------------: |
| Passive growth (prefix cache intact) | 1 - 128   |                up to 254,493 |                0 |                   0 |           0 |               0 |
| Single atomic batch flush            | 129       |          **77,243 (-69.6%)** |                1 |                  80 |           0 |               0 |
| Continued post-flush work            | 130 - 152 |            77,243 -> 108,288 | 1 (no new flush) |                  80 |       **0** |           **0** |

- **Zero premature churn:** `pi-vmem` stayed completely passive across the first 128 turns, preserving full prefix caching until the session approached the effective window ceiling.
- **One flush replaced LLM compaction:** At turn 129, a single programmatic batch fold evicted 80 cold tool results and cut actual provider input tokens by **177,250 tokens (-69.6%)** with zero LLM compaction pause.
- **Zero thrashing afterward:** Across the remaining 23 turns (`77k -> 108k` tokens), the model needed zero `read_ref` page-ins (`0` page faults) and triggered no further flushes.

---

## 5. Reproducing Benchmarks

```bash
# Tier 1: offline replay on synthetic traces
pnpm run bench:tier1

# Tier 1: offline replay on anonymized real Pi sessions
node bench/tier1-replay.ts --sessions ~/.pi/agent/sessions --limit 6 --min-turns 15 --min-tokens 40000 --no-synthetic

# Tier 2: live paired compaction gauntlet (auto-detects model contextWindow)
node bench/tier2-live-ab.ts --provider commandcode --model z-ai/glm-5.3-flash --thinking low --task compaction-gauntlet --runs 1 --context-budget 40000 --keep-recent 10000
```

## 6. Recall A/B: Active-Lineage and Ranking Ablation

Run `pnpm run bench:recall` for the deterministic offline benchmark in `bench/recall-ab.ts`. It uses three fixtures and five timing runs per arm/case, with separate legacy/current files and no model calls.

Measured result: **improved** for exact retrieval/ranking correctness. The current arm passed **3/3** cases versus **1/3** for the benchmark-only reconstructed legacy ablation: exact-case pass-rate delta **+66.7 pp**, top-hit correctness delta **+75.0 pp**, and expansion correctness delta **+25.0 pp**. Median latency was **0.059 ms** current versus **0.060 ms** legacy; p95 was **0.531 ms** versus **0.896 ms**, with **2** rows indexed. These tiny synthetic timings are not a general performance claim or evidence of live LLM task success.

Generated reports: [Markdown](results/recall-ab-report.md) and [JSON](results/recall-ab-report.json). `bench/results/` is ignored; regenerate both with the command above.
