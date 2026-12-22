# pi-vctx

[![npm version](https://img.shields.io/npm/v/pi-vctx?style=flat-square&logo=npm&logoColor=white&color=CB3837)](https://www.npmjs.com/package/pi-vctx) [![Pi Catalog](https://img.shields.io/badge/Pi-Catalog-2563EB?style=flat-square)](https://pi.dev/packages/pi-vctx)

![pi-vctx: Virtual memory for AI agents. Peak warm cache hit rate of 99.1% across six session replays.](https://raw.githubusercontent.com/nethangabrielb/pi-vctx/main/pi-vctx.png)

Cache-safe Virtual Context Engine for `@earendil-works/pi-coding-agent` with a standalone, Pi-agnostic TypeScript core (`src/core/`).

`pi-vctx` treats the LLM context window like an OS virtual memory hierarchy governed by KV-prefix-cache economics:

- **Zero-LLM programmatic folding:** Evicts cold raw tool outputs (L3) behind compact, self-describing handles without slow, lossy LLM compaction pauses.

- **Monotonic batch eviction:** Preserves byte-for-byte prefix invariance between flushes and triggers a single batch flush only when break-even cache math (`R * c * B > (w - c) * S` for hosted APIs) or a fixed-KV high-water mark (for local models) justifies the one-time prefix recompute penalty.

- **Zero-config model adaptation:** Automatically derives effective context budget (`model.contextWindow - compaction.reserveTokens`), cache pricing (`c` and `w` from `model.cost`), adaptive batch size (`35%` of effective window, `[4k, 20k]`), token-bounded hot window (`max 8 turns` / `30%` of window, narrowing to `15%` with `min 2 turns` on forced ceiling/local flushes), tool-definition tokens (registered tool schemas and descriptions, which the provider bills but the system prompt does not carry), and empirical `charsPerToken` density from live provider usage.

- **Lossless on-demand paging & fault pinning:** Eligible cold tool outputs are written lazily at fold time (post-redaction, never errors or hot/pinned payloads) with atomic `O_EXCL` `0o600` files inside `0o700` symlink-checked `.pi/vctx/<sessionId>/refs/` directories. Calling `read_ref(id)` (bounded per call with line pagination) or re-reading a paged-out file returns content at the conversation tail without mutating historical turns, and pins that `artifactKey` so active working sets never thrash.

- **Turn-1 tool-boundary hygiene (HSA):** Converts silent empty outputs (`""`, `[]`, `{}`) from non-error search/lookup tools into explicit `EMPTY_RESULT` envelopes so short runs benefit immediately.

- **Own-cache LCP metering:** Tracks `H_t = min(P_t, LCP_t)` against each session's own prior outbound payloads and logs per-turn JSONL telemetry to `.pi/vctx/<sessionId>/metrics.jsonl`.

---

## Research Foundation

1. **Folio (`arXiv:2611.16627`, Nov 2026):** 3-tier L1/L2/L3 programmatic handle folding (median 613 ms vs. 101s LLM compaction, 92.0% cache hit rate, 58% normalized cost reduction).

2. **Context Has a Price (`arXiv:2611.22238`, Nov 2026):** Break-even batch eviction gate `R * c * B > (1 - c) * S` (generalized here to `(w - c) * S` for cache-write surcharges) and own-cache LCP accounting `H_t = min(P_t, LCP_t)`.

3. **Pichay (`arXiv:2603.09023`, Mar 2026):** OS-style demand paging with compact handles and fault-driven artifact pinning.

4. **UCSD Masking Study (`arXiv:2606.00408`, May 2026) & How Fast Do Agents Rot? (`arXiv:2609.01660`, Sep 2026):** Safety invariants protecting strong models (never fold errors, only fold raw L3 payloads, keep a hot recency window).

5. **Harness Sensitivity Audit / HSA (`arXiv:2612.06911`, Dec 2026):** Explicit empty-result status envelopes at the tool boundary.

---

## Architecture

```text
src/
├── index.ts          # Thin Pi ExtensionAPI adapter (hooks, read_ref tool, /vctx command)
└── core/             # Zero Pi imports (reusable in proxies or other harnesses)
    ├── types.ts      # Core types, checkpoints, metrics, and structural message contracts
    ├── store.ts      # L3 atomic disk store + normalized artifact keys + L2 manifest
    ├── hsa.ts        # Silent empty-result detector & structured envelope wrapper
    ├── gate.ts       # API break-even gate + local fixed-KV high-water gate + token estimator
    ├── meter.ts      # Own-cache LCP accounting + per-turn JSONL telemetry
    ├── engine.ts     # VirtualContextEngine (monotonic foldedMap, pinning, checkpoints)
    └── index.ts      # Standalone core barrel export
bench/
├── BENCHMARK.md      # Compiled Tier 1 & Tier 2 multi-model benchmark results
├── fixtures.ts       # Isolated benchmark repos with objective node:test verifiers
├── tier1-replay.ts   # Offline own-cache replay (synthetic & anonymized Pi sessions)
└── tier2-live-ab.ts  # Headless Pi live A/B runner (auto-detects model contextWindow)
```

---

## Configuration

`pi-vctx` works out of the box with zero configuration. Optional environment variables override auto-derived defaults:

| Variable | Default | Description |
| --- | --- | --- |
| `VCTX_HOT_WINDOW` | `8` (max `30%` of window) | Trailing assistant turns kept hot; bounded by `30%` of effective window (`15%` during forced ceiling/local flushes, always keeping at least `2` turns) |
| `VCTX_MIN_BATCH_TOKENS` | adaptive (`35%` of window, `[4000, 20000]`) | Minimum eligible cold tokens `B` before flushing |
| `VCTX_MIN_REQUESTS_BETWEEN` | `2` | Minimum model requests between folds; an imminent ceiling or an emergency compaction ignores it |
| `VCTX_FIRST_FOLD_SCALE` | `2` | Multiplier on the measured request horizon before the first fold (no cache debt yet) |
| `VCTX_CONTEXT_WINDOW` | `model.contextWindow - compaction.reserveTokens` | Optional effective context budget cap (tokens); auto-derived from active model and Pi compaction settings when unset |
| `VCTX_CACHE_PRICE_RATIO` | model-derived (fallback `0.1`) | Prefix cache read price ratio `c` (API mode); auto-derived from `model.cost.cacheRead / model.cost.input` when unset (`w` also auto-derived from `model.cost.cacheWrite`) |
| `VCTX_ESTIMATED_REMAINING_TURNS` | `12` | Remaining turn horizon `R_est` (API mode) |
| `VCTX_HARD_CEILING` | `0.80` | Hard safety ceiling ratio of effective window (API mode; imminent overflow bypass at `0.95`) |
| `VCTX_LOCAL_HIGH_WATER` | `0.65` | High-water ratio of effective window (local fixed-KV mode; imminent overflow bypass at `0.95`) |
| `VCTX_MODE` | `auto` | Gate mode: `auto`, `api`, or `local` |
| `VCTX_READ_REF_MAX_BYTES` | `32768` | Maximum UTF-8 bytes returned per `read_ref` call before paginating (`0` disables cap) |
| `VCTX_RETENTION_DAYS` | `7` | Auto-prune expired session directories under `.pi/vctx/` on `session_start` (`0` disables pruning) |
| `VCTX_HSA_EMPTY_WRAP` | `true` | Wrap silent empty non-error search results in explicit `EMPTY_RESULT` envelopes (`0`/`false` disables) |
| `VCTX_INTERCEPT_COMPACT` | `true` | Intercept auto-compaction via `session_before_compact` (`0`/`false` disables) |

In `auto` mode, local providers (`llama.cpp`, `ollama`, `vllm`, `sglang`, `lmstudio`, `basalt`, `localhost`, `127.0.0.1`, and zero-cost LAN/Tailscale endpoints such as `192.168.x.x`, `10.x.x.x`, `100.64.0.0/10`, `*.ts.net`) use the local fixed-KV high-water gate; hosted APIs (including paid corporate gateways on private IPs) use the break-even cache gate.

> **Compaction is Pi's decision, folding is ours.** pi-vctx cancels a threshold compaction only when Pi's own measured count (`preparation.tokensBefore`) minus a discounted estimate of reclaimable tokens lands under the ceiling. It never cancels on its own `chars/token` estimate alone, and manual `/compact` and overflow retries always pass through. Because `{ cancel: true }` also short-circuits later `session_before_compact` handlers, pre-compaction side-effect extensions (such as `memory-flush`) should still load **after** `pi-vctx`, or set `VCTX_INTERCEPT_COMPACT=0` to hand compaction entirely to them.

---

## Commands & Tools in Pi

### Tool `read_ref`

`read_ref({ id: "obs_001", startLine?, endLine? })` retrieves paged-out L3 output from disk and pins its artifact key. Pass `id: "manifest"` to read the L2 event ledger.

### Command `/vctx`

- `/vctx` or `/vctx status`: show gate mode, effective window, `minBatch`, active pricing (`c`, `w`), own-cache hit rate, flush/fault counts, folded refs, and pinned artifacts.
- `/vctx manifest`: show the L2 event ledger.
- `/vctx flush`: run an immediate zero-LLM batch fold (respecting error, hot-window, and pin exemptions).
- `/vctx pins`: list currently pinned artifact keys.
- `/vctx unpin <artifactKey>`: unpin an artifact key so future flushes may evict new copies.

---

## Development & Benchmarks

```bash
npm run typecheck
npm test
npm run build
npm run bench:tier1
```

See [bench/BENCHMARK.md](bench/BENCHMARK.md) for the final verified Tier 1 (real long-horizon Pi session replay) and Tier 2 (live 1-to-1 paired compaction gauntlet across DeepSeek V4.1 Flash, GLM-5.3 Flash, and OpenAI Codex GPT-6.3 Astra) scorecards:

### Tier 1

*6 real 190-326 turn Pi sessions*

`-38.4%` to `-39.5%` billed tokens vs. vanilla at `c=0.10` (`-21.7%` at `c=0.02`, `-45.5%` vs. naive rolling), `97.4%-99.1%` warm cache hit rate, `1-3` flushes per session.

### Tier 2

*`40k`-capped paired compaction gauntlet, 3 models across 2 providers, zero `VCTX_*` overrides*

**0 LLM compactions (`0.0s`)** vs. vanilla's **5 compactions (`74.0s` stalled)**, cutting wall time **-45%** on `deepseek/deepseek-v4.1-flash` (`197.0s` PASS vs. `360.1s` TIMEOUT) and **-43%** on `z-ai/glm-5.3-flash` (`52.0s` vs. `91.0s`, near-identical cost), with zero-overhead parity on `openai-codex / gpt-6.3-astra` (`96.8%` provider cache hit vs. `96.7%` own-cache meter, `$0.11892` vs. `$0.12074`).

### Live Production Trace

*152-turn real application session on `gpt-6.3-astra` (`272k` window, default config)*

Stayed completely passive for 128 turns (`0` flushes), then fired **1 atomic batch flush** at turn 129 folding **80 cold tool results**, dropping actual provider input tokens from **254,493 to 77,243 (-69.6%)** with **0 LLM compactions**, **0 page faults**, and **0 additional flushes** across the remaining 23 turns.

---

## Linking in Pi

Link into Pi's global extensions directory so it auto-loads and supports `/reload` (ensure `.pi/` is in your project or global `.gitignore` so session refs under `.pi/vctx/` stay untracked):

```bash
mkdir -p ~/.pi/agent/extensions
ln -sfn /path/to/pi-vctx ~/.pi/agent/extensions/pi-vctx
```

Or test ad hoc without linking:

```bash
pi -e /path/to/pi-vctx/src/index.ts
```

---

## License

[MIT](./LICENSE) © 2026 nethangabrielb


## Configuration

`~/.pi/agent/pi-vctx-config.json` (override the path with `VCTX_CONFIG_PATH`). Environment
variables win over the file, the file wins over defaults; unknown keys are ignored and a missing
or unparseable file falls back to defaults with one warning.

| key | env | default | meaning |
|---|---|---|---|
| `mode` | `VCTX_MODE` | `auto` | gate mode: `auto`, `api`, `local` |
| `contextWindow` | `VCTX_CONTEXT_WINDOW` | model's | caps the effective window |
| `hotWindowTurns` | `VCTX_HOT_WINDOW` | `8` | protected recent turns |
| `minBatchTokens` | `VCTX_MIN_BATCH_TOKENS` | `20000` | smallest fold worth its invalidation |
| `minimumRequestsSinceCompaction` | `VCTX_MIN_REQUESTS_BETWEEN` | `2` | requests between folds |
| `firstCompactionRequestScale` | `VCTX_FIRST_FOLD_SCALE` | `2` | horizon multiplier before the first fold |
| `localHighWaterRatio` | `VCTX_LOCAL_HIGH_WATER` | `0.65` | local-mode gate |
| `cachePriceRatio` | `VCTX_CACHE_PRICE_RATIO` | derived | read/write cache price ratio |
| `retentionDays` | `VCTX_RETENTION_DAYS` | `7` | artifact retention |
| `skipCustomTypes` | `VCTX_SKIP_CUSTOM_TYPES` | `[]` | customTypes excluded from summaries |
| `compaction.enabled` | `VCTX_INTERCEPT_COMPACT` | `true` | master switch |
| `compaction.mode` | `VCTX_COMPACTION` | `vctx` | `vctx` = deterministic summary, `delegate` = Pi's own |

## Compaction

Folding stays the first line: cold tool results become `obs_` handles the model can restore with
`read_ref`. When folding cannot clear the ceiling — and for every manual `/compact`, which never
cancels — vctx writes a deterministic summary instead of calling a model — Pi's own cut (`firstKeptEntryId`) and token count, a size-relative budget, and
sections ranked so errors and edits outrank narration. It never cancels compaction; every failure
path falls through to Pi's own.
