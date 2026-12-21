# AGENTS.md

## Commands

- `npm run typecheck`: strict TypeScript check (`tsc --noEmit`)
- `npm test`: run unit test suite (`node --test test/*.test.ts`, requires Node >=22.19)
- `npm run build`: emit JS + `.d.ts` into `dist/`
- `npm run bench:tier1`: offline own-cache economics replay (`bench/tier1-replay.ts`)

## Non-Negotiable Invariants

1. **Prefix invariance between flushes:** `foldedMap` is monotonic between batch flushes. When the gate does not trip, `projectMessages()` must keep `JSON.stringify(projected[0..t-1])` byte-for-byte identical to turn `t-1`.
2. **Cache-safe fault pinning:** Never hydrate paged-in content back into historical turns. Keep old `[Paged out #obs_XXX ...]` handles frozen; return restored content at the tail via `read_ref` and pin its `artifactKey`.
3. **Never mutate the system prompt per turn:** Keep the L2 manifest in engine state (`read_ref("manifest")`), never inject or update it in the system prompt.
4. **Dual-mode gate + safety exemptions:** API mode uses `R * c * B > (w - c) * S` (`c` and `w` auto-derived from `model.cost`) with `B >= minBatchTokens`, `0.80` safety ceiling, and `0.95` imminent-overflow bypass; local fixed-KV mode uses `localHighWaterRatio` (`0.65`), `B >= minBatchTokens`, and the same `0.95` imminent-overflow bypass. Never fold `isError` tool results, non-L3 messages, or messages within the protected hot window (`minHotWindowTurns = 2`, capped at `hotWindowTurns = 8` and `30%` of effective window, or `15%` during forced ceiling/local flushes).
5. **Pi-agnostic core:** `src/core/*` must have zero imports from `@earendil-works/pi-*` or Pi-specific packages.
