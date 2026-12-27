/**
 * Request horizon: how many more requests this task is likely to run.
 *
 * Ported from SoL-Pi's `estimateRequestHorizon`. vmem's gate multiplies savings by
 * `estimatedRemainingTurns`, a config guess; this replaces the guess with intervals
 * measured from the session, so a long-running task earns a longer horizon than a
 * short one instead of inheriting a constant.
 */

/** Below this many observations the mean is too noisy to trust at face value. */
const MIN_RELIABLE_SAMPLES = 3;
/** Short samples are scaled down: one long task must not set the horizon for all. */
const SMALL_SAMPLE_FACTOR = 0.5;

export interface HorizonEstimate {
  /** Requests to expect before the next boundary; 0 when there is nothing to learn from. */
  requests: number;
  samples: number;
}

/**
 * @param intervals requests observed between consecutive boundaries, oldest first
 * @param window upper bound: the longest interval ever seen, so a horizon can never
 *   exceed what the session has actually demonstrated
 */
export function estimateRequestHorizon(
  intervals: readonly number[],
  window?: number,
): HorizonEstimate {
  const clean = intervals.filter((n) => Number.isFinite(n) && n > 0);
  if (clean.length === 0) {
    return { requests: 0, samples: 0 };
  }

  const mean = clean.reduce((sum, n) => sum + n, 0) / clean.length;
  let requests: number;
  if (clean.length < MIN_RELIABLE_SAMPLES) {
    requests = mean * SMALL_SAMPLE_FACTOR;
  } else {
    // Conservative lower bound: mean minus one standard deviation. A task that has
    // always been steady keeps its mean; a spiky one is discounted.
    const variance = clean.reduce((sum, n) => sum + (n - mean) ** 2, 0) / clean.length;
    requests = Math.max(0, mean - Math.sqrt(variance));
  }

  const cap = window && window > 0 ? Math.min(window, Math.max(...clean)) : Math.max(...clean);
  return { requests: Math.min(requests, cap), samples: clean.length };
}

/**
 * Tracks requests between boundaries. A boundary is a new user message: vmem does not
 * read plan steps, and a new instruction is the closest available task unit.
 */
export class HorizonTracker {
  private intervals: number[] = [];
  private sinceBoundary = 0;
  private window = 0;

  /** @returns true when this call closed a boundary (and thus recorded an interval). */
  observeRequest(boundary: boolean): boolean {
    this.sinceBoundary += 1;
    if (!boundary) {
      return false;
    }
    if (this.sinceBoundary > 1) {
      this.intervals.push(this.sinceBoundary - 1);
      if (this.intervals.length > 64) {
        this.intervals.shift();
      }
      this.window = Math.max(this.window, this.sinceBoundary - 1);
    }
    this.sinceBoundary = 0;
    return true;
  }

  estimate(): HorizonEstimate {
    return estimateRequestHorizon(this.intervals, this.window);
  }

  /** A new goal must not inherit the previous goal's horizon. */
  reset(): void {
    this.intervals = [];
    this.sinceBoundary = 0;
    this.window = 0;
  }

  get samples(): number {
    return this.intervals.length;
  }

  snapshot(): { intervals: number[]; sinceBoundary: number; window: number } {
    return {
      intervals: [...this.intervals],
      sinceBoundary: this.sinceBoundary,
      window: this.window,
    };
  }

  restore(snapshot: { intervals?: number[]; sinceBoundary?: number; window?: number }): void {
    if (Array.isArray(snapshot.intervals))
      this.intervals = snapshot.intervals.filter((n) => Number.isFinite(n) && n > 0);
    if (typeof snapshot.sinceBoundary === "number") this.sinceBoundary = snapshot.sinceBoundary;
    if (typeof snapshot.window === "number") this.window = snapshot.window;
  }
}
