import { relativeSessionMs, type ClockAnchor } from "../../nonverbal/clock";
import { observationSample, type StoredSample, type StoredEventInput } from "../../nonverbal/storage-protocol";
import type { Observation, Role } from "../../nonverbal/types";
import type { NodParameters } from "../../nonverbal/nod-detector";
import type { CameraMetrics } from "./capture";
export type SaveState = { status: "starting" | "recording" | "saving" | "saved" | "failed"; acknowledgedSamples: number; pendingBatches: number; error: string | null; runId: string };
const roles: Role[] = ["elder", "caregiver"];
export async function nonverbalRequest(path: string, body?: unknown, keepalive = false) {
  const response = await fetch(`/api/nonverbal/${path}`, { method: body === undefined ? "GET" : "POST", cache: "no-store", redirect: "error", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), keepalive }), signal: AbortSignal.timeout(10000) });
  const value = await response.json().catch(() => null);
  if (!response.ok) { const error = new Error(value?.error || "非言語データを保存できませんでした。") as Error & { status: number }; error.status = response.status; throw error; }
  return value;
}
export class SessionRecorder {
  readonly runId = crypto.randomUUID();
  private anchor!: ClockAnchor;
  private sessionStartedAt = 0;
  private pending: Record<Role, StoredSample[]> = { elder: [], caregiver: [] };
  private sequence: Record<Role, number> = { elder: 0, caregiver: 0 };
  private events: StoredEventInput[] = [];
  private queue: { path: string; body: unknown; samples: number }[] = [];
  private sending: Promise<void> | null = null;
  private closed = false;
  private failed = false;
  private flushAt = 0;
  private lastAt = 0;
  private runStartMs = 0;
  private lastMetrics: CameraMetrics;
  private timer: ReturnType<typeof setInterval> | null = null;
  private heartbeatBusy = false;
  private state: SaveState;
  private closePromise: Promise<void> | null = null;
  private wallStart = Date.now();
  private monoStart = performance.now();
  private constructor(readonly sessionId: string, private notify: (state: SaveState) => void, private fatal: (message: string) => void, metrics: CameraMetrics) {
    this.lastMetrics = metrics; this.state = { status: "starting", acknowledgedSamples: 0, pendingBatches: 0, error: null, runId: this.runId };
  }
  static async start(input: { sessionId: string; elderOnLeft: boolean; parameters: NodParameters; metrics: CameraMetrics; notify: (state: SaveState) => void; fatal: (message: string) => void }) {
    const recorder = new SessionRecorder(input.sessionId, input.notify, input.fatal, input.metrics);
    recorder.publish();
    let best: ClockAnchor | null = null, sessionStartedAt = 0;
    for (let i = 0; i < 3; i++) {
      const before = performance.now(), info = await nonverbalRequest(`sessions/${encodeURIComponent(input.sessionId)}`), after = performance.now();
      if (info.session.endedAt) throw new Error("この対話は終了しています。");
      const anchor = { monotonicMs: (before + after) / 2, serverEpochMs: info.serverMs, uncertaintyMs: (after - before) / 2 };
      if (!best || anchor.uncertaintyMs < best.uncertaintyMs) { best = anchor; sessionStartedAt = Date.parse(info.session.startedAt); }
    }
    if (!best || best.uncertaintyMs > 1000 || !Number.isFinite(sessionStartedAt)) throw new Error("時計を同期できません。再接続してください。");
    recorder.anchor = best; recorder.sessionStartedAt = sessionStartedAt;
    const tStartMs = recorder.time(recorder.monoStart); recorder.lastAt = tStartMs; recorder.runStartMs = tStartMs; recorder.flushAt = tStartMs;
    const payload = { id: recorder.runId, sessionId: input.sessionId, elderOnLeft: input.elderOnLeft, tStartMs, clockSync: { ...best, timeOrigin: performance.timeOrigin }, detectorParameters: input.parameters, actualCamera: input.metrics };
    // Idempotent creation: an ambiguous network response never creates a second run.
    try { await nonverbalRequest("runs", payload); } catch (error) { if ((error as any).status) throw error; await nonverbalRequest("runs", payload); }
    recorder.state.status = "recording";
    recorder.timer = setInterval(() => void recorder.heartbeat(), 5000);
    recorder.publish(); return recorder;
  }
  time(capturedAt: number) { return relativeSessionMs(capturedAt, this.anchor, this.sessionStartedAt); }
  private publish() { this.state.pendingBatches = this.queue.length; this.notify({ ...this.state }); }
  private fail(message: string) {
    if (this.failed) return;
    this.failed = true; if (this.timer) clearInterval(this.timer); this.timer = null;
    this.state.status = "failed"; this.state.error = message; this.publish(); this.fatal(message);
  }
  push(capturedAt: number, observations: Observation[], metrics: CameraMetrics) {
    if (this.closed || this.failed) return;
    const at = this.time(capturedAt);
    if (at <= this.lastAt) return; // A frame acquired before run creation is outside this run.
    if (Math.abs((Date.now() - this.wallStart) - (performance.now() - this.monoStart)) > 1000) { this.fail("時計の中断を検出しました。新しい計測として再接続してください。"); return; }
    this.lastAt = at; this.lastMetrics = metrics;
    for (const role of roles) {
      const observation = observations.find(o => o.role === role);
      if (!observation) { this.fail("役割の観測データがありません。"); return; }
      this.pending[role].push(observationSample(at, observation));
    }
    if (at - this.flushAt >= 5000 || this.pending.elder.length >= 50) this.flush();
  }
  recordEvent(event: Omit<StoredEventInput, "id" | "tStartMs" | "timingUncertaintyMs">, capturedAt = performance.now()) {
    if (this.closed || this.failed) return;
    const tStartMs = this.time(capturedAt); if (tStartMs < this.runStartMs) return;
    this.events.push({ ...event, id: crypto.randomUUID(), tStartMs, timingUncertaintyMs: this.anchor.uncertaintyMs });
    if (this.events.length >= 20) this.flush();
  }
  private enqueue(path: string, body: unknown, samples: number) {
    if (this.queue.length >= 12) { this.fail("非言語データを保存できず待ち行列が上限になりました。未保存データがあります。"); return; }
    this.queue.push({ path, body, samples }); this.publish(); void this.drain();
  }
  flush() {
    if (this.failed) return;
    const chunks = roles.filter(role => this.pending[role].length).map(role => {
      const samples = this.pending[role]; this.pending[role] = [];
      return { role, chunkSeq: this.sequence[role]++, samples };
    });
    if (chunks.length) this.enqueue(`runs/${this.runId}/chunks`, { chunks }, chunks.reduce((total, c) => total + c.samples.length, 0));
    if (this.events.length) { const events = this.events; this.events = []; this.enqueue(`runs/${this.runId}/events`, { events }, 0); }
    this.flushAt = this.lastAt;
  }
  private drain(): Promise<void> {
    if (this.sending) return this.sending;
    this.sending = (async () => {
      while (this.queue.length && !this.failed) {
        const item = this.queue[0]; let succeeded = false;
        for (let retry = 0; retry < 3; retry++) {
          try { await nonverbalRequest(item.path, item.body, this.closed); succeeded = true; break; }
          catch (error) { const status = (error as any).status; if (status && status < 500 && status !== 429 || retry === 2) { this.fail(error instanceof Error ? error.message : "保存できません。"); return; } await new Promise(resolve => setTimeout(resolve, (retry + 1) * 500)); }
        }
        if (succeeded) { this.state.acknowledgedSamples += item.samples; this.queue.shift(); this.publish(); }
      }
    })().finally(() => { this.sending = null; });
    return this.sending;
  }
  private async heartbeat() {
    if (this.closed || this.failed || this.heartbeatBusy) return;
    this.heartbeatBusy = true;
    try {
      const before = performance.now(), result = await nonverbalRequest(`runs/${this.runId}/heartbeat`, {}), after = performance.now();
      if (this.closed) return;
      const predicted = this.anchor.serverEpochMs + (before + after) / 2 - this.anchor.monotonicMs;
      if (Math.abs(predicted - result.serverMs) > 250 + this.anchor.uncertaintyMs + (after - before) / 2) { this.fail("時計同期のずれを検出しました。新しい計測を開始してください。"); return; }
      this.recordEvent({ eventType: "clock_check", role: null, tEndMs: null, timeMethod: "clock_roundtrip", status: "observed", topicId: null, topicIndex: null, playbackId: null, promptEventId: null, utteranceId: null,
        clockCheck: { monotonicMs: (before + after) / 2, serverEpochMs: result.serverMs, uncertaintyMs: (after - before) / 2, driftMs: result.serverMs - predicted } }, (before + after) / 2);
      if (result.sessionEnded) { void this.close("session_end"); this.fatal("対話終了のためカメラを停止しました。"); }
    } catch (error) { if (!this.closed) this.fail(error instanceof Error ? error.message : "計測状態を確認できません。"); }
    finally { this.heartbeatBusy = false; }
  }
  close(reason: "user_stop" | "session_end" | "page_hidden" | "camera_error" | "clock_discontinuity" | "role_change" = "user_stop") {
    if (this.closePromise) return this.closePromise;
    if (!this.failed && reason === "session_end") this.recordEvent({ eventType: "dialogue_end", role: null, tEndMs: null, timeMethod: "session_state", status: "observed", topicId: null, topicIndex: null, playbackId: null, promptEventId: null, utteranceId: null });
    this.lastAt = Math.max(this.lastAt, this.time(performance.now()));
    this.closed = true; if (this.timer) clearInterval(this.timer); this.timer = null;
    this.closePromise = (async () => {
      if (this.failed) return;
      this.state.status = "saving"; this.flush(); this.publish();
      await this.drain();
      if (this.failed) return;
      try {
        const payload = { tEndMs: this.lastAt, expectedLastSeq: { elder: this.sequence.elder - 1, caregiver: this.sequence.caregiver - 1 }, stopReason: reason, metrics: this.lastMetrics };
        try { await nonverbalRequest(`runs/${this.runId}/finish`, payload, true); } catch (error) { if ((error as any).status) throw error; await nonverbalRequest(`runs/${this.runId}/finish`, payload, true); }
        this.state.status = "saved"; this.publish();
      } catch (error) { this.fail(error instanceof Error ? error.message : "終了保存できません。"); }
    })();
    return this.closePromise;
  }
}
