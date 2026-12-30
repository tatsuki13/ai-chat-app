import { VIDEO_MIME_TYPES, VIDEO_CHUNK_BYTES, VIDEO_QUEUE_BYTES } from "../../nonverbal/video";
export type VideoSaveState = { runId: string; status: "starting" | "recording" | "saving" | "saved" | "interrupted" | "failed"; bytes: number; error: string | null };
export type VideoStopReason = "user_stop" | "session_end" | "page_hidden" | "camera_error" | "role_change" | "recording_error";
type VideoOptions = { runId: string; stream: MediaStream; time: (monotonicMs: number) => number; notify: (state: VideoSaveState) => void };
export class CameraVideoRecorder {
  private recorder: MediaRecorder;
  private state: VideoSaveState;
  private initialized: Promise<void>;
  private stopped: Promise<void>;
  private closePromise: Promise<void> | null = null;
  private queue: Blob[] = [];
  private queuedBytes = 0;
  private sending: Promise<void> | null = null;
  private sequence = 0;
  private networkFailed = false;
  private recordingFailed = false;
  private stopAt: number | null = null;
  private startAt: number;
  private uncertaintyMs = 0;
  private reason: VideoStopReason = "user_stop";
  private constructor(private options: VideoOptions) {
    if (typeof MediaRecorder === "undefined") throw new Error("このブラウザはカメラ録画に対応していません。");
    const mimeType = VIDEO_MIME_TYPES.find(type => MediaRecorder.isTypeSupported(type));
    if (!mimeType) throw new Error("このブラウザに対応する録画形式がありません。");
    if (!options.stream.getVideoTracks().some(track => track.readyState === "live")) throw new Error("録画できるカメラ映像がありません。");
    // Use the existing camera's video tracks; never request a microphone.
    const stream = new MediaStream(options.stream.getVideoTracks());
    this.recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 1500000 });
    this.state = { runId: options.runId, status: "starting", bytes: 0, error: null };
    this.startAt = performance.now();
    this.stopped = new Promise(resolve => { this.recorder.onstop = () => { this.stopAt ??= performance.now(); resolve(); if (!this.closePromise) void this.close("camera_error"); }; });
    this.recorder.onstart = () => { this.uncertaintyMs = Math.min(60000, Math.max(0, performance.now() - this.startAt)); };
    this.recorder.onerror = () => { this.recordingFailed = true; this.state.error = "録画処理が停止しました。"; void this.close("recording_error"); };
    this.recorder.ondataavailable = event => {
      if (!event.data.size || this.networkFailed || this.recordingFailed) return;
      if (this.queuedBytes + event.data.size > VIDEO_QUEUE_BYTES) {
        this.recordingFailed = true; this.state.error = "録画の保存待ちが上限に達しました。映像保存を停止します。"; void this.close("recording_error"); return;
      }
      // Delayed dataavailable events can contain large blobs. Bound each upload.
      for (let offset = 0; offset < event.data.size; offset += VIDEO_CHUNK_BYTES) this.queue.push(event.data.slice(offset, offset + VIDEO_CHUNK_BYTES));
      this.queuedBytes += event.data.size; void this.drain();
    };
    this.recorder.start(2000);
    this.initialized = this.request("", { mimeType, tStartMs: options.time(this.startAt) }).then(() => {
      if (this.state.status === "starting") { this.state.status = "recording"; this.publish(); }
    });
    // Attach a handler immediately so initialization failure cannot be unhandled.
    void this.initialized.catch(() => { this.networkFailed = true; this.state.error = "録画の保存準備に失敗しました。"; void this.close("recording_error"); });
    this.publish();
  }
  static start(options: VideoOptions) { return new CameraVideoRecorder(options); }
  private publish() { this.options.notify({ ...this.state }); }
  private async request(path: string, payload: unknown, binary = false) {
    const url = `/api/nonverbal/runs/${encodeURIComponent(this.options.runId)}/video${path}`;
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetch(url, { method: "POST", cache: "no-store", redirect: "error", headers: { "Content-Type": binary ? "application/octet-stream" : "application/json" }, body: binary ? payload as Blob : JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
        const value = await response.json().catch(() => null);
        if (response.ok) return value;
        const error = Object.assign(new Error(value?.error || "録画を保存できません。"), { status: response.status });
        throw error;
      } catch (error) { last = error; const status = (error as { status?: number })?.status; if (status && status < 500 && status !== 429) break; }
    }
    throw last;
  }
  private drain(): Promise<void> {
    if (this.sending) return this.sending;
    this.sending = (async () => {
      try {
        await this.initialized;
        while (this.queue.length && !this.networkFailed) {
          const blob = this.queue[0];
          await this.request(`/chunks?sequence=${this.sequence}`, blob, true);
          this.sequence++; this.state.bytes += blob.size; this.queue.shift(); this.queuedBytes -= blob.size; this.publish();
        }
      } catch (error) {
        this.networkFailed = true; this.state.error = error instanceof Error ? error.message : "録画を保存できません。";
        // Do not await close here: it waits for this drain operation.
        void this.close("recording_error");
      }
    })().finally(() => { this.sending = null; });
    return this.sending;
  }
  close(reason: VideoStopReason = "user_stop"): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.reason = reason; this.stopAt ??= performance.now();
    this.state.status = "saving"; this.publish();
    this.closePromise = (async () => {
      try {
        if (this.recorder.state !== "inactive") this.recorder.stop();
        await this.stopped;
        await this.initialized;
        await this.drain();
        const result = await this.request("/finish", { chunkCount: this.sequence, tEndMs: this.options.time(this.stopAt!), startUncertaintyMs: this.uncertaintyMs, reason: this.reason, failed: this.networkFailed || this.recordingFailed });
        this.state.status = result.video.status === "completed" ? "saved" : result.video.status === "interrupted" ? "interrupted" : "failed";
      } catch (error) { this.state.status = "failed"; this.state.error = error instanceof Error ? error.message : "録画の終了保存に失敗しました。"; }
      finally { this.queue = []; this.queuedBytes = 0; this.publish(); }
    })();
    return this.closePromise;
  }
}
