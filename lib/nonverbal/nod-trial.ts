import type { Observation, Role } from "./types";
import { NodDetector, NOD_ALGORITHM_VERSION, resolveNodParameters, type NodParameters, type NodEvent, type NodAssessment } from "./nod-detector";

const roles: Role[] = ["elder", "caregiver"];
const RECENT_EVENT_LIMIT = 20;
export type NodTrialSnapshot = {
  runId: string; algorithmVersion: string; parameters: NodParameters; stopped: boolean;
  roles: { role: Role; eventCount: number; cycleCount: number; usableMs: number; assessment: NodAssessment }[];
  recentEvents: NodEvent[];
};

/** Bounded, memory-only camera trial. Raw angles are never retained here. */
export class NodTrial {
  private detectors: Record<Role, NodDetector>;
  private totals: Record<Role, { eventCount: number; cycleCount: number; usableMs: number }> = {
    elder: { eventCount: 0, cycleCount: 0, usableMs: 0 }, caregiver: { eventCount: 0, cycleCount: 0, usableMs: 0 },
  };
  private recent: NodEvent[] = [];
  private lastAt: number | null = null;
  private stopped = false;
  readonly parameters: Readonly<NodParameters>;
  constructor(readonly runId: string, readonly originMs: number, parameters: Partial<NodParameters> = {}) {
    if (!Number.isFinite(originMs) || originMs < 0) throw new Error("Invalid trial origin");
    this.parameters = Object.freeze(resolveNodParameters(parameters));
    this.detectors = { elder: new NodDetector({ runId, role: "elder" }, this.parameters), caregiver: new NodDetector({ runId, role: "caregiver" }, this.parameters) };
  }
  private accept(events: NodEvent[]) {
    for (const event of events) {
      this.totals[event.role].eventCount++;
      this.totals[event.role].cycleCount += event.cycleCount;
      this.recent.push(event);
    }
    this.recent.sort((a, b) => a.tStartMs - b.tStartMs || a.role.localeCompare(b.role));
    this.recent = this.recent.slice(-RECENT_EVENT_LIMIT);
  }
  push(capturedAt: number, observations: Observation[]): NodTrialSnapshot {
    const tMs = capturedAt - this.originMs;
    if (this.stopped || !Number.isFinite(tMs) || tMs < 0 || this.lastAt !== null && tMs <= this.lastAt) throw new Error("Invalid trial frame time");
    if (observations.length !== 2 || roles.some(role => observations.filter(o => o.role === role).length !== 1)) throw new Error("Both role observations are required");
    for (const role of roles) {
      const observation = observations.find(o => o.role === role)!;
      const pose = observation.valid ? observation.face?.pose : null;
      const detector = this.detectors[role], previous = detector.assessment;
      this.accept(detector.push({ tMs, pitch: pose?.pitch ?? null, yaw: pose?.yaw ?? null, roll: pose?.roll ?? null,
        valid: observation.valid && pose != null, reason: observation.reason }));
      if (this.lastAt !== null && previous.usable && detector.assessment.usable && tMs - this.lastAt <= this.parameters.maxSampleGapMs) this.totals[role].usableMs += tMs - this.lastAt;
    }
    this.lastAt = tMs;
    return this.snapshot();
  }
  finish(): NodTrialSnapshot {
    if (!this.stopped) { for (const role of roles) this.accept(this.detectors[role].finish()); this.stopped = true; }
    return this.snapshot();
  }
  snapshot(): NodTrialSnapshot {
    return { runId: this.runId, algorithmVersion: NOD_ALGORITHM_VERSION, parameters: { ...this.parameters }, stopped: this.stopped,
      roles: roles.map(role => ({ role, ...this.totals[role], assessment: { ...this.detectors[role].assessment } })),
      recentEvents: this.recent.map(event => ({ ...event, parameters: { ...event.parameters }, quality: { ...event.quality }, cycles: event.cycles.map(cycle => ({ ...cycle })) })),
    };
  }
}
