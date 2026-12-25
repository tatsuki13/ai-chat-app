export type ClockAnchor = { monotonicMs: number; serverEpochMs: number; uncertaintyMs: number };
export function relativeSessionMs(capturedAt: number, anchor: ClockAnchor, sessionStartedAt: number): number {
  if (![capturedAt, anchor.monotonicMs, anchor.serverEpochMs, sessionStartedAt, anchor.uncertaintyMs].every(Number.isFinite) || anchor.uncertaintyMs < 0) throw new Error("Invalid clock");
  return Math.round(anchor.serverEpochMs + capturedAt - anchor.monotonicMs - sessionStartedAt);
}
export function percentile(values: number[], fraction: number): number | null {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))] : null;
}
