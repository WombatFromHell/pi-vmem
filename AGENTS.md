# AGENTS.md

## Commands

- Package manager: **pnpm 12** (pinned by `packageManager`; settings live in `pnpm-workspace.yaml`, not `.npmrc`)
- `pnpm run lint`: mermaid syntax, prettier check, and strict TypeScript check (`tsc --noEmit`)
- `pnpm run format`: prettier `--write` over all markdown
- `pnpm test`: run unit test suite (`node --test test/*.test.ts`, requires Node >=22.19)
- `pnpm run build`: emit JS + `.d.ts` into `dist/`
- `pnpm run link`: dev-only, symlinks this checkout into `~/.pi/agent/extensions/pi-vmem`. Must not be
  named `install`: that is a package-manager lifecycle hook, so a plain `pnpm install` would run it and
  register a second copy of the extension, which collides on tool names.
- `pnpm run bench:tier1`: offline own-cache economics replay (`bench/tier1-replay.ts`)

## Non-Negotiable Invariants

1. **Prefix invariance between flushes:** `foldedMap` is monotonic between batch flushes. When the gate does not trip, `projectMessages()` must keep `JSON.stringify(projected[0..t-1])` byte-for-byte identical to turn `t-1`.
2. **Cache-safe fault pinning:** Never hydrate paged-in content back into historical turns. Keep old `[Paged out #obs_XXX ...]` handles frozen; return restored content at the tail via `read_ref` and pin its `artifactKey`.
3. **Never mutate the system prompt per turn:** Keep the L2 manifest in engine state (`read_ref("manifest")`), never inject or update it in the system prompt.
4. **Dual-mode gate + safety exemptions:** API mode uses `R * c * B > (w - c) * S` (`c` and `w` auto-derived from `model.cost`) with `B >= minBatchTokens`, `0.80` safety ceiling, and `0.95` imminent-overflow bypass; local fixed-KV mode uses `localHighWaterRatio` (`0.65`), `B >= minBatchTokens`, and the same `0.95` imminent-overflow bypass. Never fold `isError` tool results, non-L3 messages, or messages within the protected hot window (`minHotWindowTurns = 2`, capped at `hotWindowTurns = 8` and `30%` of effective window, or `15%` during forced ceiling/local flushes).
5. **Pi-agnostic core:** `src/core/*` must have zero imports from `@earendil-works/pi-*` or Pi-specific packages.
6. **Never cancel compaction on vctx's own estimate, never delegate to the LLM:** `session_before_compact` may cancel only when Pi's measured `preparation.tokensBefore`, minus `0.8 *` reclaimable tokens, lands under the `0.92` ceiling, and `reason: "manual"` / `willRetry` never cancel. Every other case returns a vctx-owned deterministic compaction (`details.compactor: "pi-vmem"`) built on Pi's own `firstKeptEntryId` and measured `tokensBefore` — no reason (`manual`, `threshold`, `overflow`) falls through to Pi's LLM summarizer unless vctx genuinely cannot build a summary (delegate mode, no `firstKeptEntryId`, empty result), in which case it returns `undefined`, never `cancel`. Mixing a measured count with a `chars/token` estimate is what wedged sessions into permanent cancelled compactions.
7. **Count billed tokens, not just prompt tokens:** the effective context estimate includes tool-definition tokens (`RuntimeContextInfo.toolTokens`), which the provider bills but the system prompt does not carry.
8. **Cadence is measured, not guessed:** the fold gate uses a horizon learned from observed request
   intervals between task boundaries (`src/core/horizon.ts`, `2x` before the first fold), a
   `minimumRequestsSinceCompaction` cooldown, and carried cache debt (`src/core/debt.ts`) that the
   next fold must repay. Only an imminent ceiling or an emergency compaction overrides them.
9. **No model call outside the foreground turn:** folding, compaction and summarisation are
   deterministic. `test/no-model-calls.test.ts` fails the build if a model call appears off-turn.
