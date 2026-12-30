# DESIGN — pi-vmem

How pi-vmem decides what leaves the context, what it costs, and what comes back.
User-facing configuration lives in [README.md](./README.md); the measured results are in
[bench/BENCHMARK.md](bench/BENCHMARK.md).

## 1. The problem, in one paragraph

Every model request re-sends the whole conversation. Providers charge a prefix-cache **read** at
roughly `c` (typically `0.1`) of the input price and a cache **write** at `w` (typically `1.0`).
Removing tokens from the middle of a conversation invalidates everything after it, so a fold must
save more than the rewrite it causes. pi-vmem is the policy that decides _when_ that trade is worth
it, _what_ to evict, and how to bring it back losslessly — without ever calling a model.

## 2. Module graph

`src/core/*` imports nothing from Pi. `src/index.ts` is the only Pi-aware file.

```mermaid
graph BT
  subgraph adapter["Pi adapter: the only Pi-aware file"]
    IDX["index.ts<br/>hooks, read_ref tool, /vmem command,<br/>journal + checkpoint entries"]
  end
  subgraph core["src/core: zero Pi imports"]
    TYPES["types.ts<br/>messages, config, checkpoint, decisions"]
    GATE["gate.ts<br/>break-even + high-water gates,<br/>token estimators, provider detection"]
    ENGINE["engine.ts<br/>VirtualContextEngine:<br/>projection, folding, pinning, checkpoints"]
    STORE["store.ts<br/>atomic L3 refs, artifact keys, L2 manifest"]
    HSA["hsa.ts<br/>silent empty-result envelopes"]
    RANK["rank.ts<br/>block scoring for summary sections"]
    SUM["compaction-summary.ts<br/>deterministic summary builder"]
    HORIZON["horizon.ts<br/>measured request horizon"]
    DEBT["debt.ts<br/>carried cache debt"]
    METER["meter.ts<br/>own-cache LCP + JSONL telemetry"]
    CONFIG["config.ts<br/>file + env resolution"]
    TEK["token-estimate.ts<br/>chars/token calibration"]
    RECALL["recall.ts<br/>raw JSONL active-lineage search/expand"]
  end

  IDX --> TYPES
  IDX --> CONFIG
  IDX --> ENGINE
  IDX --> SUM
  IDX --> TEK
  IDX --> RECALL
  RECALL --> STORE

  ENGINE --> GATE
  ENGINE --> STORE
  ENGINE --> HSA
  ENGINE --> HORIZON
  ENGINE --> DEBT
  ENGINE --> TYPES

  CONFIG --> GATE
  CONFIG --> TYPES
  METER --> GATE
  METER --> STORE
  METER --> TYPES
  SUM --> RANK
  SUM --> TYPES
  STORE --> HSA
  STORE --> TYPES
  GATE --> TYPES
  RANK --> TYPES
  HSA --> TYPES
```

Read it bottom-up: `types.ts` is the leaf everything depends on; `gate`, `hsa`, `rank`, `horizon`,
`debt` and `token-estimate` are pure functions over it; `store` and `engine` carry state; `index.ts`
adapts all of it to Pi.

## 3. Request lifecycle

```mermaid
sequenceDiagram
  participant Pi
  participant IDX as index.ts
  participant ENG as VirtualContextEngine
  participant ST as store-on-disk

  Pi->>IDX: session_start / session_tree
  IDX->>ENG: rehydrate from checkpoint entries
  ENG->>ST: read refs, manifest, horizon, debt

  Pi->>IDX: tool_result
  IDX->>ENG: recordAndWrapToolResult (HSA wrap, artifact key)

  Pi->>IDX: context_with_system (per request)
  IDX->>ENG: projectMessages(messages, runtimeInfo)
  Note over ENG: observe horizon, repay debt,<br/>evaluate gate, maybe fold
  ENG-->>IDX: projected messages + folded refs
  IDX->>ST: write ref files for folded payloads
  IDX->>Pi: appendEntry(vmem-journal), appendEntry(checkpoint)

  Pi->>IDX: before_provider_request
  IDX->>Pi: meter.recordRequest (LCP hit rate), status bar

  Pi->>IDX: session_before_compact
  IDX->>ENG: reclaim estimate + forceBatchFold if needed
  IDX->>Pi: cancel + deterministic summary, or pass through
```

Two entry points matter. `context_with_system` is where folding happens — chosen over
`context_with_system`-adjacent hooks so Pi preserves mid-conversation system messages verbatim even
after historical `toolResult` objects are rewritten. `session_before_compact` is the emergency path.

## 4. The fold decision

```mermaid
flowchart TD
  A["request: projectMessages"] --> B["observeRequest:<br/>new user message = task boundary<br/>-> horizon interval, requestsSinceFlush++"]
  B --> C["analyzeColdCandidates:<br/>exclude errors, hot window,<br/>pinned artifacts, already-folded"]
  C --> D["gate: break-even (api)<br/>or high-water (local)"]
  D --> E{"shouldFlush and<br/>candidates non-empty?"}
  E -- no --> Z["pass through unchanged"]
  E -- yes --> F{"cooldown armed?<br/>requestsSinceFlush < minimumRequestsSinceCompaction"}
  F -- yes --> Z
  F -- no --> G{"debt outstanding and<br/>expectedSavings < debt?"}
  G -- yes --> Z
  G -- no --> SG{"after first fold and<br/>no new user message?"}
  SG -- yes --> Z
  SG -- no --> H["fold: write refs atomically,<br/>replace with handles, pin nothing"]
  H --> I["accrue debt from the rewrite,<br/>reset cooldown, append journal + checkpoint"]

  J["atForcedCeiling (hard ceiling or 0.95 bypass)"] -.overrides.-> F
  J -.overrides.-> G
J -.overrides.-> SG
  K["forceBatchFold / emergency compaction"] -.never gated.-> H
```

Exemptions that never fold: `isError` tool results, non-L3 messages, anything inside the protected
hot window, and any artifact whose key is pinned.

### Gate math

| mode    | condition                             | meaning                                                                                                |
| ------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `api`   | `R * c * B > (w - c) * S`             | `R` requests left, `c` read price, `B` cold tokens saved, `w` write price, `S` suffix tokens rewritten |
| `local` | `coldFraction >= localHighWaterRatio` | fixed KV cache, no price signal                                                                        |

Both bypass their own threshold at `0.95` of the effective window. `c` and `w` are derived from
`model.cost` and may be overridden at runtime by `cachePriceRatio` and `cacheWriteMultiplier`; the effective
window is `model.contextWindow - compaction.reserveTokens` plus tool-definition tokens, which the provider
bills but the system prompt does not carry.

### Cadence: horizon, cooldown, debt

```mermaid
flowchart LR
  subgraph horizons["horizon.ts"]
    H1["intervals between<br/>task boundaries"] --> H2["mean - 1 stddev<br/>(halved below n=3)"] --> H3["capped by window"]
  end
  subgraph cooldown["engine"]
    C1["requestsSinceFlush"] --> C2["blocks fold below<br/>minimumRequestsSinceCompaction"]
  end
  subgraph debtmod["debt.ts"]
    D1["accrue: postTokens *<br/>(1/c - 1)"] --> D2["repay per request:<br/>suffixTokens * (1 - c)"] --> D3["block until repaid"]
  end
  H3 --> G["gate config:<br/>2x before first fold"]
```

The horizon replaces a guessed constant: after two boundaries the engine knows how long tasks
actually run. Before the first fold there is no cache debt, so `firstCompactionRequestScale` widens
the horizon and lets the session bank savings early.

After the first fold, `stableGeneration` suppresses further economic folds until a new user message;
the decision exposes `suppressedBy: "generation"`. The adapter counts users in Pi's raw active-session
branch so compaction cannot hide a boundary; core callers retain the projected-message fallback.
Forced folds also observe supplied messages and reset cooldown. Hard/local ceiling and 0.95 imminent-overflow
bypasses still fold; the benchmark's `naive-rolling` arm explicitly disables this policy. The debt ledger
uses the same resolved read ratio as the gate.

## 5. Compaction

```mermaid
flowchart TD
  A["session_before_compact"] --> B{"reason manual or<br/>willRetry?"}
  B -- yes --> C["never cancel;<br/>build deterministic summary anyway"]
  B -- no --> D{"Pi's measured tokensBefore -<br/>0.8 * reclaimable < ceiling?"}
  D -- yes --> E["cancel: true + deterministic summary<br/>(details.compactor = pi-vmem)"]
  D -- no --> F{"can vmem build a summary?<br/>not delegate mode, has firstKeptEntryId,<br/>non-empty result"}
  F -- yes --> G["deterministic summary"]
  F -- no --> H["undefined: Pi's own path runs"]
  C --> G
  G --> I["Pi's cut + measured tokens,<br/>size-relative budget, ranked sections"]
```

The invariant that took the longest to learn: **never cancel on vmem's own estimate**. Mixing a
measured token count with a `chars/token` estimate once wedged sessions into permanent cancelled
compactions. Only Pi's measured number, discounted, may cancel — and only for threshold/overflow.

Summary sections, in emission order, with the first thing dropped when the budget shrinks:

1. `Task` — never dropped
2. `Files Modified / Examined`
3. `Execution Anchors` — blocks ranked by `rank.ts`: errors `100`, edits `80`, tests `70`, commands
   `60`, notes `20`
4. `Paged Out` — surviving `obs_` handles
5. `Current State` — never dropped
6. `Carried Forward` — never dropped

Under a shrinking budget they are dropped in the order `Execution Anchors`, `Files Modified /
Examined`, `Paged Out` (the `dropAt` ladder, `0`, `1`, `2`).

Budget is size-relative (`1100`-`2000` tokens, `15` tokens per block) and calibrated from observed
`chars/token`. `skipCustomTypes` filters noise out of the ranked blocks.

## 6. State on disk

```mermaid
graph LR
  subgraph disk[".pi/vmem/session-id/"]
    MAN["refs/manifest.jsonl<br/>refId -> sha256 anchors"]
    BLOB["blobs/<sha256>.zst<br/>chunked zstd, 0600, O_EXCL"]
    MET["metrics.jsonl<br/>LCP hit rate per turn"]
  end
  subgraph entries["Pi session entries"]
    CKPT["checkpoint:<br/>foldedMap, refs, L2 manifest,<br/>flush/fault counts, horizon, debt"]
    JRN["vmem-journal:<br/>fold + compaction decisions"]
  end

  ENGINE2["engine"] --> MAN
  ENGINE2 --> BLOB
  METER2["meter"] --> MET
  IDX2["index.ts"] --> CKPT
  IDX2 --> JRN
  CKPT -.rehydrated on session_start.-> ENGINE2
```

Observation payloads are immutable content-addressed blobs. Identical content within a session
shares one `<sha256>.zst` file; each `obs_NNN` anchor is a JSONL row in `refs/manifest.jsonl`
(last valid row per ref wins, so overwrite semantics stay intact). The blob is a versioned binary
container whose index splits text into 64 KiB line-aligned chunks, each independently zstd-compressed
(or stored raw when compression expands it). `read_ref` verifies the header against its manifest
anchor, seeks only overlapping chunks through the filename offset table, and reconstructs the
requested line range. Ref lookup is manifest-only; obsolete `.txt` refs are not read.

The engine never writes to Pi's session log itself; `exportCheckpoint()` returns a plain object and
the adapter appends it. That keeps the core testable without Pi.

## 7. Invariants

The full list is in [AGENTS.md](./AGENTS.md); these are the ones the code is shaped around.

1. **Prefix invariance.** Between flushes, `JSON.stringify(projected[0..t-1])` is byte-identical to
   the previous turn. A fold is one atomic event, never a drift.
2. **Fault pinning is cache-safe.** Paged-in content returns at the tail and pins the artifact;
   historical `[Paged out #obs_XXX]` handles stay frozen.
3. **The system prompt is never rewritten per turn.** The L2 manifest lives in engine state.
4. **Exemptions are absolute.** Errors, non-L3 messages and the hot window never fold.
5. **The core is Pi-agnostic.** `src/core/*` has zero `@earendil-works/*` imports;
   `engine.test.ts` checks this explicitly.
6. **Compaction cancels only on Pi's measured count**, and `manual`/retry never cancel.
7. **Billed tokens include tool definitions**, which the system prompt does not carry.
8. **Cadence is measured**, not guessed: horizon, cooldown, debt.
9. **No model call outside the foreground turn.** `test/no-model-calls.test.ts` rejects model-invoking tokens in `src/`.

## 8. Testing

`pnpm test` runs `node --test test/*.test.ts` (146 tests). What each layer proves:

| test                         | proves                                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------------- |
| `gate.test.ts`               | break-even and high-water thresholds, provider detection, estimator bounds                          |
| `engine.test.ts`             | prefix invariance, stable-generation folds, folding, pinning, cooldown, debt, checkpoint round-trip |
| `horizon.test.ts`            | small-sample scaling, stddev discount, window cap                                                   |
| `debt.test.ts`               | accrual, repayment, non-negativity, restart                                                         |
| `compaction-summary.test.ts` | section order, drop ladder, determinism                                                             |
| `rank.test.ts`               | block scoring and budget selection                                                                  |
| `store.test.ts`              | atomic writes, chunked-zstd blobs, content dedup, manifest anchors, symlink defence, pagination     |
| `config.test.ts`             | env > file > default precedence                                                                     |
| `no-model-calls.test.ts`     | no off-turn model call anywhere in the tree                                                         |
| `extension.test.ts`          | the Pi adapter's hook wiring                                                                        |
| `recall.test.ts`             | active-lineage indexing, distinct-term ranking, snippets, expansion, malformed input                |
| `recall-ab.test.ts`          | legacy/current A/B fixtures and report self-check                                                   |

Benchmarks: `pnpm run bench:tier1` replays recorded sessions offline; `pnpm run bench:recall` runs the
deterministic active-lineage/ranking A/B; `bench/tier2-live-ab.ts` runs paired live A/B against vanilla Pi.
See [bench/BENCHMARK.md](bench/BENCHMARK.md) for recorded results and limitations. The Tier 1 report predates
stable generations, and Tier 1/Tier 2 were not rerun for this documentation update; treat those scorecards as historical.

## 9. Recall (deterministic session search)

`vmem_recall` searches the raw session JSONL — the archive that folding leaves untouched —
so it covers folded, unfolded and compaction-dropped content uniformly. It is pure string
work: no model calls (invariant 9), no history mutation (invariants 1-3), results returned
at the tail as an ordinary tool result. Pi's current leaf is passed to search and expand, and is
part of cache invalidation, so branch navigation without an append selects the right ancestry;
sibling branches are excluded. Query terms are deduplicated before scoring and snippets.
`skipCustomTypes` is honored; plain custom entries (journal, usage, compaction) are never rows.
Malformed or mid-write lines fail open. Expand reuses
`sliceTextLines` with `maxReadRefBytes`; hits are capped at 10 with an honest `totalHits`.
The standing cost is tool-definition tokens billed per request (invariant 7); the description
is kept lean and the meter logs the cost.

Deterministic compaction summaries include executable `read_ref("obs_...")` calls and
`vmem_recall({ expand: [N] })` links for raw rows in the summarized range; the integration
test executes both paths.

The current adapter is Pi-specific: `src/index.ts` passes Pi's `getLeafId()` into the core recall APIs.
DSH v0.3.0+ portability is a later evaluation; inspect its actual session-manager API and JSONL schema before
adapting it, and do not assume compatibility.

### Rejected: a write-time observer between folds

A SoL-Pi ObservationPack-style observer (archive every large tool result at write time,
swap in a placeholder after N sends) was considered and rejected. The session file already
archives everything and `read_ref` covers folded payloads, so the observer is redundant.
Its unconditional per-request projection rewrite is the cache-destroying pattern documented
in Claude Code issue #94177 and would fight invariant 1 (prefix invariance between
flushes). Its only novel piece — a write-time ledger for gate prediction — is marginal:
`analyzeColdCandidates` computes reclaim on demand and `vmem-journal`/`metrics.jsonl`
already exist. Deferred recall features (regex, paging, touched mode, branch scope,
range/drill modes) carry explicit upgrade criteria in `.pi/PLAN-recall.md`.
