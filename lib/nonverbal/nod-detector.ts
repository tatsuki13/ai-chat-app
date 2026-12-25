import type { Role } from "./types";

export const NOD_ALGORITHM_VERSION = "pitch-cycle-0.1.0-provisional";
export type HeadPoseSample = { tMs: number; pitch: number | null; yaw: number | null; roll: number | null; valid: boolean; reason?: string | null };
export type NodParameters = {
  smoothingMs: number; minAmplitudeDeg: number; minDurationMs: number; maxDurationMs: number;
  onsetDeg: number; returnToleranceDeg: number; mergeWindowMs: number; refractoryMs: number;
  maxSampleGapMs: number; baselineWindowMs: number; baselineStableDeg: number; baselineAdaptMs: number;
  maxYawDeg: number; maxRollDeg: number; pitchDownSign: 1 | -1;
};
// Engineering starting values only. They are not validated detection thresholds.
export const DEFAULT_NOD_PARAMETERS: Readonly<NodParameters> = Object.freeze({
  smoothingMs: 150, minAmplitudeDeg: 6, minDurationMs: 160, maxDurationMs: 1500,
  onsetDeg: 1.5, returnToleranceDeg: 2, mergeWindowMs: 300, refractoryMs: 200,
  maxSampleGapMs: 250, baselineWindowMs: 600, baselineStableDeg: 1.5, baselineAdaptMs: 3000,
  maxYawDeg: 45, maxRollDeg: 30, pitchDownSign: 1,
});
export type NodCycle = { tStartMs: number; tEndMs: number; durationMs: number; amplitudeDeg: number; peakAtMs: number; sampleCount: number; maxSampleGapMs: number };
export type NodEvent = {
  id: string; runId: string; role: Role; eventType: "nod";
  tStartMs: number; tEndMs: number; durationMs: number; amplitudeDeg: number;
  cycleCount: number; cycles: NodCycle[]; countUnit: "bout" | "cycle";
  quality: { status: "observed"; sampleCount: number; maxSampleGapMs: number };
  algorithmVersion: string; parameters: NodParameters;
};
export type NodAssessment = { tMs: number; usable: boolean; reason: string | null; phase: "calibrating" | "idle" | "descending" | "returning" | "refractory" };
export type NodDiagnostics = { inputSamples: number; invalidSamples: number; calibratingSamples: number; gapCount: number; rejectedCandidates: number };
type Candidate = { start: number; baseline: number; peak: number; peakAt: number; samples: number; maxGap: number; returning: boolean };

export function resolveNodParameters(overrides: Partial<NodParameters> = {}): NodParameters {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides) || Object.keys(overrides).some(key => !Object.hasOwn(DEFAULT_NOD_PARAMETERS, key))) throw new Error("Unknown nod parameter");
  const p = { ...DEFAULT_NOD_PARAMETERS, ...overrides };
  for (const [key, value] of Object.entries(p)) if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`Invalid nod parameter: ${key}`);
  for (const key of ["smoothingMs", "mergeWindowMs", "refractoryMs"] as const) if (p[key] < 0 || p[key] > 10000) throw new Error(`Invalid nod parameter: ${key}`);
  for (const key of ["minDurationMs", "maxDurationMs", "maxSampleGapMs", "baselineWindowMs", "baselineAdaptMs"] as const) if (p[key] <= 0 || p[key] > 10000) throw new Error(`Invalid nod parameter: ${key}`);
  if (p.minDurationMs > p.maxDurationMs || p.minAmplitudeDeg <= 0 || p.minAmplitudeDeg > 90 ||
    p.onsetDeg <= 0 || p.onsetDeg >= p.minAmplitudeDeg || p.returnToleranceDeg < 0 || p.returnToleranceDeg >= p.minAmplitudeDeg ||
    p.baselineStableDeg < 0 || p.baselineStableDeg >= p.minAmplitudeDeg ||
    p.maxYawDeg <= 0 || p.maxYawDeg > 90 || p.maxRollDeg <= 0 || p.maxRollDeg > 90 || ![1,-1].includes(p.pitchDownSign)) throw new Error("Inconsistent nod parameters");
  return p;
}

/** One run and role only. No camera, DOM, network or database dependencies. */
export class NodDetector {
  readonly parameters: Readonly<NodParameters>;
  readonly diagnostics: NodDiagnostics = { inputSamples: 0, invalidSamples: 0, calibratingSamples: 0, gapCount: 0, rejectedCandidates: 0 };
  assessment: NodAssessment = { tMs: 0, usable: false, reason: "calibrating", phase: "calibrating" };
  private lastTimestamp: number | null = null;
  private lastValidAt: number | null = null;
  private previousRaw: number | null = null;
  private unwrapped = 0;
  private filtered: number | null = null;
  private baseline: number | null = null;
  private warm: { t: number; pitch: number }[] = [];
  private candidate: Candidate | null = null;
  private pending: NodCycle[] = [];
  private refractoryUntil = -Infinity;
  private closed = false;
  constructor(private context: { runId: string; role: Role }, overrides: Partial<NodParameters> = {}) {
    if (!context || typeof context.runId !== "string" || !context.runId.trim() || !["elder", "caregiver"].includes(context.role)) throw new Error("A run and role are required");
    this.context = { runId: context.runId, role: context.role }; this.parameters = Object.freeze(resolveNodParameters(overrides));
  }
  private resetSeries() {
    this.lastValidAt = null; this.previousRaw = null; this.unwrapped = 0; this.filtered = null;
    this.baseline = null; this.warm = []; this.candidate = null;
  }
  private invalidReason(sample: HeadPoseSample): string | null {
    if (sample.valid !== true) return typeof sample.reason === "string" && sample.reason ? sample.reason : "unobservable";
    if (![sample.pitch,sample.yaw,sample.roll].every(value => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 180)) return "invalid_angles";
    if (Math.abs(sample.yaw!) > this.parameters.maxYawDeg || Math.abs(sample.roll!) > this.parameters.maxRollDeg) return "large_rotation";
    return null;
  }
  private stableBaseline(t: number, pitch: number): number | null {
    this.warm.push({ t, pitch });
    while (this.warm.length > 1 && t - this.warm[1].t >= this.parameters.baselineWindowMs) this.warm.shift();
    if (this.warm.length < 2 || t - this.warm[0].t < this.parameters.baselineWindowMs) return null;
    const values = this.warm.map(item => item.pitch).sort((a,b) => a-b);
    if (values.at(-1)! - values[0] > this.parameters.baselineStableDeg) return null;
    return values[Math.floor(values.length / 2)];
  }
  private emitPending(): NodEvent[] {
    if (!this.pending.length) return [];
    const cycles = this.pending; this.pending = [];
    const tStartMs = cycles[0].tStartMs, tEndMs = cycles.at(-1)!.tEndMs;
    return [{ id: `${this.context.runId}:${this.context.role}:${tStartMs}:${tEndMs}:${NOD_ALGORITHM_VERSION}`, ...this.context,
      eventType: "nod", tStartMs, tEndMs, durationMs: tEndMs - tStartMs,
      amplitudeDeg: cycles.reduce((max,c) => Math.max(max,c.amplitudeDeg),0), cycleCount: cycles.length, cycles, countUnit: this.parameters.mergeWindowMs === 0 ? "cycle" : "bout",
      quality: { status: "observed", sampleCount: cycles.reduce((sum,c) => sum + c.sampleCount,0), maxSampleGapMs: cycles.reduce((max,c) => Math.max(max,c.maxSampleGapMs),0) },
      algorithmVersion: NOD_ALGORITHM_VERSION, parameters: { ...this.parameters } }];
  }
  private accept(cycle: NodCycle): NodEvent[] {
    const events = this.pending.length && (this.parameters.mergeWindowMs === 0 || cycle.tStartMs - this.pending.at(-1)!.tEndMs > this.parameters.mergeWindowMs) ? this.emitPending() : [];
    this.pending.push(cycle); this.refractoryUntil = cycle.tEndMs + this.parameters.refractoryMs;
    return events;
  }
  private flushReady(t: number): NodEvent[] {
    const last = this.pending.at(-1);
    return last && t > last.tEndMs + this.parameters.mergeWindowMs && (this.parameters.mergeWindowMs === 0 || !this.candidate || this.candidate.start > last.tEndMs + this.parameters.mergeWindowMs) ? this.emitPending() : [];
  }
  push(sample: HeadPoseSample): NodEvent[] {
    if (this.closed) throw new Error("Detector has finished");
    if (!Number.isFinite(sample.tMs) || sample.tMs < 0 || this.lastTimestamp !== null && sample.tMs <= this.lastTimestamp) throw new Error("Sample times must be finite, nonnegative and strictly increasing");
    const p = this.parameters, t = sample.tMs, events: NodEvent[] = [];
    const gap = this.lastTimestamp !== null && t - this.lastTimestamp > p.maxSampleGapMs;
    this.lastTimestamp = t; this.diagnostics.inputSamples++;
    if (gap) { this.diagnostics.gapCount++; if (this.candidate) this.diagnostics.rejectedCandidates++; events.push(...this.emitPending()); this.resetSeries(); }
    const reason = this.invalidReason(sample);
    if (reason) {
      this.diagnostics.invalidSamples++; if (this.candidate) this.diagnostics.rejectedCandidates++;
      events.push(...this.emitPending()); this.resetSeries();
      this.assessment = { tMs: t, usable: false, reason, phase: "calibrating" }; return events;
    }
    const raw = sample.pitch! * p.pitchDownSign;
    const previousFiltered = this.filtered, previousAt = this.lastValidAt;
    if (this.previousRaw === null) this.unwrapped = raw;
    else this.unwrapped += ((raw - this.previousRaw + 540) % 360) - 180;
    this.previousRaw = raw;
    const dt = previousAt === null ? 0 : t - previousAt;
    const alpha = p.smoothingMs === 0 ? 1 : 1 - Math.exp(-dt / p.smoothingMs);
    this.filtered = previousFiltered === null ? this.unwrapped : previousFiltered + alpha * (this.unwrapped - previousFiltered);
    this.lastValidAt = t;
    const value = this.filtered, stable = this.stableBaseline(t, value);
    if (this.baseline === null) {
      if (stable !== null) this.baseline = stable;
      else { this.diagnostics.calibratingSamples++; this.assessment = { tMs: t, usable: false, reason: "calibrating", phase: "calibrating" }; return events; }
    }
    if (this.candidate) {
      const c = this.candidate; c.samples++; c.maxGap = Math.max(c.maxGap, dt);
      if (value > c.peak) { c.peak = value; c.peakAt = t; }
      if (t > c.peakAt && c.peak - value >= p.onsetDeg) c.returning = true;
      if (t - c.start > p.maxDurationMs) {
        this.diagnostics.rejectedCandidates++; this.resetSeries();
        this.diagnostics.calibratingSamples++; this.assessment = { tMs: t, usable: false, reason: "motion_too_long", phase: "calibrating" };
        events.push(...this.emitPending()); return events;
      }
      if (c.returning && value <= c.baseline + p.returnToleranceDeg) {
        const amplitudeDeg = c.peak - c.baseline, durationMs = t - c.start;
        if (amplitudeDeg >= p.minAmplitudeDeg && durationMs >= p.minDurationMs) events.push(...this.accept({ tStartMs: c.start, tEndMs: t, durationMs, amplitudeDeg, peakAtMs: c.peakAt, sampleCount: c.samples, maxSampleGapMs: c.maxGap }));
        else this.diagnostics.rejectedCandidates++;
        this.candidate = null;
      }
    } else if (t >= this.refractoryUntil && previousAt !== null && previousFiltered !== null &&
      previousFiltered - this.baseline < p.onsetDeg && value - this.baseline >= p.onsetDeg && value > previousFiltered) {
      this.candidate = { start: previousAt, baseline: this.baseline, peak: value, peakAt: t, samples: 2, maxGap: dt, returning: false };
    } else if (t >= this.refractoryUntil) {
      if (stable !== null) this.baseline = stable;
      else if (Math.abs(value - this.baseline) < p.onsetDeg) this.baseline += (1 - Math.exp(-dt / p.baselineAdaptMs)) * (value - this.baseline);
    }
    this.assessment = { tMs: t, usable: true, reason: null, phase: this.candidate ? this.candidate.returning ? "returning" : "descending" : t < this.refractoryUntil ? "refractory" : "idle" };
    events.push(...this.flushReady(t)); return events;
  }
  finish(): NodEvent[] {
    if (this.closed) return [];
    this.closed = true;
    if (this.candidate) this.diagnostics.rejectedCandidates++;
    this.resetSeries(); return this.emitPending();
  }
}

/** Deterministic replay of one saved run/role, including per-sample exclusions. */
export function detectNods(samples: readonly HeadPoseSample[], context: { runId: string; role: Role }, parameters: Partial<NodParameters> = {}) {
  const detector = new NodDetector(context, parameters), events: NodEvent[] = [], assessments: NodAssessment[] = [];
  for (const sample of samples) { events.push(...detector.push(sample)); assessments.push({ ...detector.assessment }); }
  events.push(...detector.finish());
  return { algorithmVersion: NOD_ALGORITHM_VERSION, parameters: { ...detector.parameters }, events, assessments, diagnostics: { ...detector.diagnostics } };
}
