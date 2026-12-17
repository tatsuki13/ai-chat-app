export type LocalTranscriptionJob = {
  sessionId: string;
  role: "elder" | "caregiver";
  streamId: string;
  transcriptId: string;
  captureEpoch: number;
  startedAt: string;
  endedAt: string;
  audio: Blob;
};

export type LocalTranscriptionResult = { text: string; model: string; provider: "local-whisper" };

/** One request at a time per phone. Jobs retain their original session and role across reconnects. */
export class LocalTranscriptionQueue {
  private jobs: LocalTranscriptionJob[] = [];
  private running = false;
  private disposed = false;
  private controller: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly callbacks: {
    onResult: (job: LocalTranscriptionJob, result: LocalTranscriptionResult) => void;
    onError: (message: string) => void;
    onDiscard: (job: LocalTranscriptionJob) => void;
    onPending: (count: number) => void;
    fetch?: typeof fetch;
    retryMs?: number;
  }) {}

  enqueue(job: LocalTranscriptionJob) {
    if (this.disposed) return;
    this.jobs.push(job);
    this.callbacks.onPending(this.jobs.length);
    // Stop capture via onError before an offline phone accumulates unbounded PCM.
    if (this.jobs.length >= 8) this.callbacks.onError("文字起こしの処理が追いついていません。音声入力を一時停止しました。処理待ちがなくなったら接続し直してください。");
    this.resume();
  }

  resume() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    void this.drain();
  }

  hasPending(sessionId: string) {
    return this.jobs.some((job) => job.sessionId === sessionId);
  }

  dispose() {
    this.disposed = true;
    this.controller?.abort();
    if (this.timer) clearTimeout(this.timer);
    this.jobs = [];
  }

  private async drain() {
    if (this.running || this.disposed) return;
    this.running = true;
    try {
      while (this.jobs.length && !this.disposed) {
        const job = this.jobs[0];
        const controller = new AbortController();
        this.controller = controller;
        const timeout = setTimeout(() => controller.abort(), 65000);
        try {
          const form = new FormData();
          for (const key of ["sessionId", "role", "streamId", "transcriptId"] as const) form.append(key, job[key]);
          form.append("audio", job.audio, "capture.wav");
          const response = await (this.callbacks.fetch ?? fetch)("/api/remote-mic/local/transcribe", { method: "POST", body: form, signal: controller.signal });
          const data = await response.json().catch(() => null);
          if (!response.ok) {
            if (response.status === 400 || response.status === 409 || response.status === 413) {
              this.callbacks.onDiscard(job);
              this.jobs.shift();
              this.callbacks.onPending(this.jobs.length);
              if (response.status !== 409) this.callbacks.onError(data?.error || "音声を処理できませんでした。");
              continue;
            }
            throw new Error(data?.error || "PCとの通信を確認してください。");
          }
          if (typeof data?.text !== "string" || typeof data.model !== "string" || data.provider !== "local-whisper" ||
              data.sessionId !== job.sessionId || data.role !== job.role || data.streamId !== job.streamId || data.transcriptId !== job.transcriptId) {
            throw new Error("文字起こしの応答を確認できませんでした。");
          }
          if (this.disposed) return;
          this.callbacks.onResult(job, data);
          this.jobs.shift();
          this.callbacks.onPending(this.jobs.length);
        } catch (error) {
          if (this.disposed) return;
          this.callbacks.onError(error instanceof Error ? error.message : "PCとの通信を確認してください。");
          this.timer = setTimeout(() => { this.timer = null; void this.drain(); }, this.callbacks.retryMs ?? 3000);
          return;
        } finally { clearTimeout(timeout); }
      }
    } finally { this.running = false; }
  }
}
