/** Bounded-memory distribution over one camera activation, including preparation.
 * Nearest-rank quantiles are rounded up to 1ms; overflow is never clipped. */
export const INFERENCE_TIMING_METHOD = "nearest-rank-upper-1ms-v1" as const;
export type InferenceTimingSummary = {
  method: typeof INFERENCE_TIMING_METHOD; bucketWidthMs: 1; maxTrackedMs: 5000;
  sampleCount: number; invalidCount: number; overflowCount: number;
  minMs: number | null; maxMs: number | null;
  p50UpperMs: number | null; p95UpperMs: number | null;
};
export class InferenceTiming {
  private buckets = new Float64Array(5001);
  private count = 0;
  private invalid = 0;
  private overflow = 0;
  private min = Infinity;
  private max = -Infinity;
  add(ms: number) {
    if (!Number.isFinite(ms) || ms < 0 || ms > 1e12) { this.invalid++; return; }
    this.count++; this.min = Math.min(this.min, ms); this.max = Math.max(this.max, ms);
    if (ms > 5000) this.overflow++; else this.buckets[Math.ceil(ms)]++;
  }
  summary(): InferenceTimingSummary {
    const quantile = (fraction: number) => {
      if (!this.count) return null;
      const rank = Math.ceil(this.count * fraction);
      if (rank > this.count - this.overflow) return null;
      let count = 0;
      for (let ms = 0; ms < this.buckets.length; ms++) {
        count += this.buckets[ms]; if (count >= rank) return ms;
      }
      return null;
    };
    return { method: INFERENCE_TIMING_METHOD, bucketWidthMs: 1, maxTrackedMs: 5000,
      sampleCount: this.count, invalidCount: this.invalid, overflowCount: this.overflow,
      minMs: this.count ? this.min : null, maxMs: this.count ? this.max : null,
      p50UpperMs: quantile(.5), p95UpperMs: quantile(.95) };
  }
}
