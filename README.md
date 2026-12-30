# pi-vmem

A cache-safe Virtual Context Engine for `@earendil-works/pi-coding-agent`. The core
(`src/core/`) is Pi-agnostic TypeScript; `src/index.ts` is a thin adapter over Pi's extension API.

pi-vmem treats the context window like an OS virtual-memory hierarchy governed by KV-prefix-cache
economics. Cold tool output is paged out behind compact handles when — and only when — the cache
math says the recompute pays for itself. Folding and vmem's summary are deterministic; Pi's own
summarizer remains available for delegate mode or when vmem cannot build a summary.

Architecture, algorithms and the invariants that hold the design together live in
**[DESIGN.md](./DESIGN.md)**.

---

## What it does

- **Zero-LLM folding.** Cold tool results (L3) become `[Paged out #obs_XXX ...]` handles. No
  summarisation model, no stall, no lossy pass.
- **Break-even gate.** A fold rewrites the prompt prefix at the cache-write price, so it only fires
  when the saving beats the penalty: `R * c * B > (w - c) * S` for hosted APIs, a fixed-KV
  high-water mark for local models. `c` and `w` come from `model.cost`.
- **Measured cadence.** The request horizon is learned from observed intervals between task
  boundaries, a cooldown stops two turns folding back to back, and cache debt from the last fold has
  to be repaid before the next one.
- **Stable generations.** After the first fold, economic rewrites wait for a new user message;
  hard/local ceiling and emergency folds remain safety overrides. Raw active-session user counts
  preserve boundaries when Pi compaction removes old messages from the projection.
- **Lossless paging with compact storage.** Folded payloads are stored as content-addressed
  chunked-zstd blobs (`blobs/<sha256>.zst`, `0600` inside `0700`, symlink-checked directories) with
  `obs_NNN -> sha256` anchors in `refs/manifest.jsonl`. Identical outputs share one blob.
  `read_ref(id)` decompresses only the chunks covering the requested line range, returns content at
  the conversation tail — historical turns stay frozen — and pins the artifact so the working set
  does not thrash.
- **Deterministic recall.** `vmem_recall` searches the raw session JSONL (active lineage)
  for content folded or compacted out of context; `expand: [N, ...]` returns full row text.
  No model calls, no history mutation.
- **Deterministic compaction.** When folding cannot clear the ceiling, vmem builds a structured
  summary from ranked blocks and Pi's own measured token count. `manual` and retry reasons get the
  same treatment; Pi's LLM summarizer is used for `delegate` mode or when vmem cannot build a summary.
  Summaries embed executable `read_ref` and `vmem_recall` expand links for recoverable rows.
- **Own-cache metering.** Per-turn LCP hit rate against the session's own prior payloads, logged to
  `.pi/vmem/<sessionId>/metrics.jsonl`, plus a `vmem-journal` entry per fold and compaction decision.
- **Turn-1 hygiene (HSA).** Silent empty outputs from non-error search tools become explicit
  `EMPTY_RESULT` envelopes so short runs benefit immediately.

## Install

```bash
pi install git:github.com/WombatFromHell/pi-vmem
```

Restart Pi to load it. Keep `.pi/` in `.gitignore` so session refs stay untracked.

Hacking on pi-vmem instead? `pnpm run link` symlinks this checkout into
`~/.pi/agent/extensions/pi-vmem`, so Pi runs your working copy: restart Pi after each pull.

Zero configuration works. Optional overrides, in descending precedence: **env > config file >
defaults**. The file is `~/.pi/agent/pi-vmem-config.json` (`VMEM_CONFIG_PATH` to move it); unknown
keys are ignored and an unparseable file falls back to defaults with one warning.

| key                              | env                              | default                                 | meaning                                                                                 |
| -------------------------------- | -------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------- |
| `mode`                           | `VMEM_MODE`                      | `auto`                                  | gate mode: `auto`, `api`, `local`                                                       |
| `contextWindow`                  | `VMEM_CONTEXT_WINDOW`            | model's                                 | caps the effective window (`model.contextWindow - compaction.reserveTokens` when unset) |
| `hotWindowTurns`                 | `VMEM_HOT_WINDOW`                | `8`                                     | protected recent turns (capped at `30%` of window, `15%` on forced flushes, floor `2`)  |
| `minBatchTokens`                 | `VMEM_MIN_BATCH_TOKENS`          | adaptive (`35%` of window, `[4k, 20k]`) | smallest cold batch worth its invalidation                                              |
| `minimumRequestsSinceCompaction` | `VMEM_MIN_REQUESTS_BETWEEN`      | `2`                                     | requests between folds; an imminent ceiling or emergency compaction ignores it          |
| `firstCompactionRequestScale`    | `VMEM_FIRST_FOLD_SCALE`          | `2`                                     | horizon multiplier before the first fold (no cache debt yet)                            |
| `estimatedRemainingTurns`        | `VMEM_ESTIMATED_REMAINING_TURNS` | `12`                                    | fallback horizon `R` before anything is measured                                        |
| `cachePriceRatio`                | `VMEM_CACHE_PRICE_RATIO`         | derived                                 | cache read/write price ratio `c` (`w` from `model.cost.cacheWrite`)                     |
| `hardCeilingRatio`               | `VMEM_HARD_CEILING`              | `0.80`                                  | safety ceiling; imminent-overflow bypass at `0.95`                                      |
| `localHighWaterRatio`            | `VMEM_LOCAL_HIGH_WATER`          | `0.65`                                  | local fixed-KV gate; same `0.95` bypass                                                 |
| `maxReadRefBytes`                | `VMEM_READ_REF_MAX_BYTES`        | `32768`                                 | bytes per `read_ref` call before paginating (`0` disables)                              |
| `retentionDays`                  | `VMEM_RETENTION_DAYS`            | `7`                                     | prune expired session dirs on `session_start` (`0` disables)                            |
| `enableHsaEmptyWrap`             | `VMEM_HSA_EMPTY_WRAP`            | `true`                                  | wrap silent empty search results                                                        |
| `skipCustomTypes`                | `VMEM_SKIP_CUSTOM_TYPES`         | `[]`                                    | customTypes excluded from summaries                                                     |
| `compaction.enabled`             | `VMEM_INTERCEPT_COMPACT`         | `true`                                  | master switch for `session_before_compact`                                              |
| `compaction.mode`                | `VMEM_COMPACTION`                | `vmem`                                  | `vmem` = deterministic summary, `delegate` = Pi's own                                   |

In `auto` mode, local providers (`llama.cpp`, `ollama`, `vllm`, `sglang`, `lmstudio`, `basalt`,
`localhost`, `127.0.0.1`, and zero-cost LAN/Tailscale endpoints such as `192.168.x.x`, `10.x.x.x`,
`100.64.0.0/10`, `*.ts.net`) take the local gate; hosted APIs take the break-even gate.

> **Compaction is Pi's decision, folding is ours.** vmem cancels a threshold compaction only when
> Pi's own measured `preparation.tokensBefore`, minus `0.8 *` reclaimable tokens, lands under the
> ceiling. It never cancels on its own `chars/token` estimate, and `manual` / `willRetry` never
> cancel. Because `{ cancel: true }` short-circuits later `session_before_compact` handlers,
> pre-compaction side-effect extensions (e.g. `memory-flush`) should load **after** pi-vmem, or set
> `VMEM_INTERCEPT_COMPACT=0`.

## Commands & tools

**Tool `read_ref({ id, startLine?, endLine? })`** — page a folded payload back in and pin it.
`id: "manifest"` reads the L2 event ledger.

**Tool `vmem_recall({ query?, expand?, startLine?, endLine? })`** — deterministic search of
session history (Pi's current leaf's active lineage), including folded/compacted content. Use exactly one of
`query` or `expand`. `query` is OR terms -> ranked `#N` hits with snippets (repeated terms count once).
`expand` is an array of row numbers (maximum 5), e.g. `expand: [2, 4]`; `startLine`/`endLine` limit
the returned rows and the result is byte-capped.

**`/vmem`** — `status` (gate mode, effective window, pricing, hit rate, flush/fault counts, pins),
`manifest`, `flush` (immediate batch fold), `pins`, `unpin <artifactKey>`.

## Benchmarks

See [bench/BENCHMARK.md](bench/BENCHMARK.md) for recorded scorecards. **Caveat:** the Tier 1 report predates
stable generations, and the Tier 1, Tier 2, and live-trace numbers below were not rerun for this documentation
update; treat them as historical.

- **Tier 1** (6 real 190-326 turn Pi sessions, offline replay): `-38.4%` to `-39.5%` billed tokens
  vs. vanilla at `c=0.10`, `97.4%-99.1%` warm cache hit rate, `1-3` flushes per session.
- **Tier 2** (40k-capped paired compaction gauntlet, 3 models, 2 providers, zero overrides):
  `0` LLM compactions (`0.0s`) vs. vanilla's `5` (`74.0s` stalled); `-45%` wall time on
  `deepseek-v4.1-flash`, `-43%` on `glm-5.3-flash`, parity on `gpt-6.3-astra`.
- **Recall A/B** (`pnpm run bench:recall`): current **3/3** cases versus **1/3** for the
  benchmark-only legacy ablation; see [the recall report](bench/BENCHMARK.md#6-recall-ab-active-lineage-and-ranking-ablation) for deltas and limitations.
- **Live trace** (152-turn session, `272k` window, defaults): passive for 128 turns, then one atomic
  flush folding 80 cold results, dropping provider input from `254,493` to `77,243` tokens (`-69.6%`)
  with `0` LLM compactions and `0` page faults.

## Development

```bash
pnpm install          # Node >= 22.19, pnpm 12 (pinned by packageManager)
pnpm run link         # symlink this checkout into ~/.pi/agent/extensions/pi-vmem
pnpm run lint         # mermaid syntax + prettier check + strict tsc
pnpm run format       # prettier --write over all markdown
pnpm test             # node --test test/*.test.ts
pnpm run build        # JS + .d.ts into dist/
pnpm run bench:tier1  # offline own-cache economics replay
pnpm run bench:recall  # deterministic offline recall A/B
```

## Research foundation

Folio (`arXiv:2611.16627`), Context Has a Price (`arXiv:2611.22238`), Pichay (`arXiv:2603.09023`),
the UCSD masking study (`arXiv:2606.00408`) and _How Fast Do Agents Rot?_ (`arXiv:2609.01660`), and
the Harness Sensitivity Audit (`arXiv:2612.06911`).

## Credit

This is a fork of **pi-vmem**, the cache-safe virtual context engine it began as, renamed because two
other projects shaped what it folds in:

- **[pi-vcc](https://github.com/sting8k/pi-vcc)** (MIT) — the deterministic, no-LLM compaction. `rank.ts`
  and `token-estimate.ts` are ported from it; `recall.ts` borrows its small ranked-search/expand
  approach. `skipCustomTypes` plus the ranked-brief summary shape follow its measurements.
- **[SoL-Pi](https://github.com/NVlabs/SoL-Pi)** (NVIDIA, MIT) — `estimateRequestHorizon` in
  `src/core/horizon.ts` is ported, which is where the measured fold cadence and its cooldown come from.

## License

[MIT](./LICENSE) © 2026 WombatFromHell
