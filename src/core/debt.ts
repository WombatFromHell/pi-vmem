/**
 * Cache debt: what the last fold cost in prompt-cache writes, repaid by every request that
 * reads the folded prefix instead of rewriting it.
 *
 * A fold rewrites the whole prefix at the cache-write price, which is `1 / cachePriceRatio`
 * times a read. Debt is the extra that rewrite costs, expressed in tokens that would have
 * needed reading; each subsequent request repays part of it by reading instead of writing.
 *
 * shortcut: the premium model is `(1/ratio - 1) * postTokens` in tokens, not real dollars;
 * upgrade when a provider's measured cache-write premium is available.
 */
export class CacheDebt {
  private tokens = 0;

  /** Charge the fold: rewriting `postTokens` at the write price costs this much over reading. */
  accrue(postTokens: number, cachePriceRatio: number): void {
    if (!(postTokens > 0) || !(cachePriceRatio > 0) || cachePriceRatio >= 1) return;
    this.tokens += postTokens * (1 / cachePriceRatio - 1);
  }

  /** Credit a request that read the folded prefix rather than rewriting it. */
  repay(tokens: number): void {
    if (!(tokens > 0)) return;
    this.tokens = Math.max(0, this.tokens - tokens);
  }

  get outstanding(): number {
    return this.tokens;
  }

  snapshot(): { tokens: number } {
    return { tokens: this.tokens };
  }

  restore(snapshot: { tokens?: number } | undefined): void {
    if (snapshot && typeof snapshot.tokens === "number" && Number.isFinite(snapshot.tokens)) {
      this.tokens = Math.max(0, snapshot.tokens);
    }
  }
}
