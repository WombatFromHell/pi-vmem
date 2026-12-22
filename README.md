# pi-vmem

A cache-safe Virtual Context Engine for `@earendil-works/pi-coding-agent`. The core
(`src/core/`) is Pi-agnostic TypeScript; `src/index.ts` is a thin adapter over Pi's extension API.

pi-vmem treats the context window like an OS virtual-memory hierarchy governed by KV-prefix-cache
economics. Cold tool output is paged out behind compact handles when — and only when — the cache
math says the recompute pays for itself, and compaction is deterministic: no model call, ever.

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
- **Lossless paging.** Folded payloads are written atomically (`O_EXCL`, `0600` inside a `0700`
  symlink-checked directory). `read_ref(id)` returns content at the conversation tail — historical
  turns stay frozen — and pins the artifact so the working set does not thrash.
- **Deterministic compaction.** When folding cannot clear the ceiling, vctx builds a structured
  summary from ranked blocks and Pi's own measured token count. `manual` and retry reasons get the
  same treatment; Pi's LLM summarizer is only used if vctx genuinely cannot build a summary.
- **Own-cache metering.** Per-turn LCP hit rate against the session's own prior payloads, logged to
  `.pi/vctx/<sessionId>/metrics.jsonl`, plus a `vctx-journal` entry per fold and compaction decision.
- **Turn-1 hygiene (HSA).** Silent empty outputs from non-error search tools become explicit
  `EMPTY_RESULT` envelopes so short runs benefit immediately.

## Install

```bash
pi install git:github.com/WombatFromHell/pi-vmem
```

Restart Pi to load it. Keep `.pi/` in `.gitignore` so session refs stay untracked.

Hacking on pi-vmem instead? `pnpm run install` symlinks this checkout into
`~/.pi/agent/extensions/pi-vmem`, so Pi runs your working copy: restart Pi after each pull.

Zero configuration works. Optional overrides, in descending precedence: **env > config file >
defaults**. The file is `~/.pi/agent/pi-vmem-config.json` (`VCTX_CONFIG_PATH` to move it); unknown
keys are ignored and an unparseable file falls back to defaults with one warning.

| key                              | env                              | default                                 | meaning                                                                                 |
| -------------------------------- | -------------------------------- | --------------------------------------- | --------------------------------------------------------------------------------------- |
| `mode`                           | `VCTX_MODE`                      | `auto`                                  | gate mode: `auto`, `api`, `local`                                                       |
| `contextWindow`                  | `VCTX_CONTEXT_WINDOW`            | model's                                 | caps the effective window (`model.contextWindow - compaction.reserveTokens` when unset) |
| `hotWindowTurns`                 | `VCTX_HOT_WINDOW`                | `8`                                     | protected recent turns (capped at `30%` of window, `15%` on forced flushes, floor `2`)  |
| `minBatchTokens`                 | `VCTX_MIN_BATCH_TOKENS`          | adaptive (`35%` of window, `[4k, 20k]`) | smallest cold batch worth its invalidation                                              |
| `minimumRequestsSinceCompaction` | `VCTX_MIN_REQUESTS_BETWEEN`      | `2`                                     | requests between folds; an imminent ceiling or emergency compaction ignores it          |
| `firstCompactionRequestScale`    | `VCTX_FIRST_FOLD_SCALE`          | `2`                                     | horizon multiplier before the first fold (no cache debt yet)                            |
| `estimatedRemainingTurns`        | `VCTX_ESTIMATED_REMAINING_TURNS` | `12`                                    | fallback horizon `R` before anything is measured                                        |
| `cachePriceRatio`                | `VCTX_CACHE_PRICE_RATIO`         | derived                                 | cache read/write price ratio `c` (`w` from `model.cost.cacheWrite`)                     |
| `hardCeilingRatio`               | `VCTX_HARD_CEILING`              | `0.80`                                  | safety ceiling; imminent-overflow bypass at `0.95`                                      |
| `localHighWaterRatio`            | `VCTX_LOCAL_HIGH_WATER`          | `0.65`                                  | local fixed-KV gate; same `0.95` bypass                                                 |
| `maxReadRefBytes`                | `VCTX_READ_REF_MAX_BYTES`        | `32768`                                 | bytes per `read_ref` call before paginating (`0` disables)                              |
| `retentionDays`                  | `VCTX_RETENTION_DAYS`            | `7`                                     | prune expired session dirs on `session_start` (`0` disables)                            |
| `enableHsaEmptyWrap`             | `VCTX_HSA_EMPTY_WRAP`            | `true`                                  | wrap silent empty search results                                                        |
| `skipCustomTypes`                | `VCTX_SKIP_CUSTOM_TYPES`         | `[]`                                    | customTypes excluded from summaries                                                     |
| `compaction.enabled`             | `VCTX_INTERCEPT_COMPACT`         | `true`                                  | master switch for `session_before_compact`                                              |
| `compaction.mode`                | `VCTX_COMPACTION`                | `vctx`                                  | `vctx` = deterministic summary, `delegate` = Pi's own                                   |

In `auto` mode, local providers (`llama.cpp`, `ollama`, `vllm`, `sglang`, `lmstudio`, `basalt`,
`localhost`, `127.0.0.1`, and zero-cost LAN/Tailscale endpoints such as `192.168.x.x`, `10.x.x.x`,
`100.64.0.0/10`, `*.ts.net`) take the local gate; hosted APIs take the break-even gate.

> **Compaction is Pi's decision, folding is ours.** vctx cancels a threshold compaction only when
> Pi's own measured `preparation.tokensBefore`, minus `0.8 *` reclaimable tokens, lands under the
> ceiling. It never cancels on its own `chars/token` estimate, and `manual` / `willRetry` never
> cancel. Because `{ cancel: true }` short-circuits later `session_before_compact` handlers,
> pre-compaction side-effect extensions (e.g. `memory-flush`) should load **after** pi-vmem, or set
> `VCTX_INTERCEPT_COMPACT=0`.

## Commands & tools

**Tool `read_ref({ id, startLine?, endLine? })`** — page a folded payload back in and pin it.
`id: "manifest"` reads the L2 event ledger.

**`/vctx`** — `status` (gate mode, effective window, pricing, hit rate, flush/fault counts, pins),
`manifest`, `flush` (immediate batch fold), `pins`, `unpin <artifactKey>`.

## Benchmarks

See [bench/BENCHMARK.md](bench/BENCHMARK.md) for the verified scorecards.

- **Tier 1** (6 real 190-326 turn Pi sessions, offline replay): `-38.4%` to `-39.5%` billed tokens
  vs. vanilla at `c=0.10`, `97.4%-99.1%` warm cache hit rate, `1-3` flushes per session.
- **Tier 2** (40k-capped paired compaction gauntlet, 3 models, 2 providers, zero overrides):
  `0` LLM compactions (`0.0s`) vs. vanilla's `5` (`74.0s` stalled); `-45%` wall time on
  `deepseek-v4.1-flash`, `-43%` on `glm-5.3-flash`, parity on `gpt-6.3-astra`.
- **Live trace** (152-turn session, `272k` window, defaults): passive for 128 turns, then one atomic
  flush folding 80 cold results, dropping provider input from `254,493` to `77,243` tokens (`-69.6%`)
  with `0` LLM compactions and `0` page faults.

## Development

```bash
pnpm install          # Node >= 22.19, pnpm 12 (pinned by packageManager)
pnpm run install      # symlink this checkout into ~/.pi/agent/extensions/pi-vmem
pnpm run lint         # mermaid syntax + prettier check + strict tsc
pnpm run format       # prettier --write over all markdown
pnpm test             # node --test test/*.test.ts
pnpm run build        # JS + .d.ts into dist/
pnpm run bench:tier1  # offline own-cache economics replay
```

## Research foundation

Folio (`arXiv:2611.16627`), Context Has a Price (`arXiv:2611.22238`), Pichay (`arXiv:2603.09023`),
the UCSD masking study (`arXiv:2606.00408`) and _How Fast Do Agents Rot?_ (`arXiv:2609.01660`), and
the Harness Sensitivity Audit (`arXiv:2612.06911`).

## Credit

This is a fork of **pi-vctx**, the cache-safe virtual context engine it began as, renamed because two
other projects shaped what it folds in:

- **[pi-vcc](https://github.com/sting8k/pi-vcc)** (MIT) — the deterministic, no-LLM compaction. `rank.ts`
  and `token-estimate.ts` are ported from it, and `skipCustomTypes` plus the ranked-brief summary shape
  follow its measurements.
- **[SoL-Pi](https://github.com/NVlabs/SoL-Pi)** (NVIDIA, MIT) — `estimateRequestHorizon` in
  `src/core/horizon.ts` is ported, which is where the measured fold cadence and its cooldown come from.

## License

[MIT](./LICENSE) © 2026 WombatFromHell
