import type { StereoSpeaker } from './channel-mapping';

export type StereoRecognitionProfile = 'default' | 'stereo-context';
export type StereoTranscriptionJob = { id: string; speaker: StereoSpeaker; audio: Blob; profile?: StereoRecognitionProfile; variant?: 'original' | 'enhanced' };
export type StereoTranscript = {
  status: 'queued' | 'processing' | 'done' | 'skipped' | 'error';
  text?: string; error?: string; model?: string; profile?: StereoRecognitionProfile; variant?: 'original' | 'enhanced'; attempts: number; processingMs?: number; elapsedMs?: number;
};

export async function checkStereoWhisper(signal: AbortSignal, request: typeof fetch = fetch) {
  const response = await request('/api/stereo-mic/health', { signal, cache: 'no-store' });
  const result = await response.json();
  if (!response.ok || result.ready !== true || result.provider !== 'local-whisper' || typeof result.model !== 'string') {
    throw new Error(result.error || 'ローカルWhisperの状態を確認できませんでした。');
  }
  return result as { ready: true; provider: 'local-whisper'; model: string };
}

/** One shared worker for L/R. No session DB writes, cloud endpoint or fallback. */
export class StereoTranscriptionQueue {
  private jobs: Array<{ job: StereoTranscriptionJob; enqueuedAt: number }> = [];
  private busy = false;
  private disposed = false;
  private activeIds = new Set<string>();
  private controller: AbortController | undefined;
  private requestTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private cancelRetry: (() => void) | undefined;
  constructor(private readonly options: {
    onUpdate: (id: string, result: StereoTranscript) => void;
    onPending: (count: number) => void;
    onOverflow: () => void;
    fetch?: typeof fetch; retryMs?: number; timeoutMs?: number;
  }) {}
  enqueue(job: StereoTranscriptionJob) {
    if (this.disposed || this.activeIds.has(job.id)) return false;
    if (this.jobs.length >= 8) {
      this.update(job, { status: 'error', error: '処理待ち上限（8件）を超えました。発話WAVは残しています。', attempts: 0 });
      this.options.onOverflow();
      return false;
    }
    this.activeIds.add(job.id);
    this.jobs.push({ job, enqueuedAt: performance.now() });
    this.update(job, { status: 'queued', attempts: 0 });
    this.options.onPending(this.jobs.length);
    void this.drain();
    return true;
  }
  private update(job: StereoTranscriptionJob, result: StereoTranscript) {
    this.options.onUpdate(job.id, { ...result, profile: job.profile ?? 'default', variant: job.variant ?? 'original' });
  }
  dispose() {
    this.disposed = true; this.controller?.abort();
    clearTimeout(this.retryTimer); clearTimeout(this.requestTimer); this.cancelRetry?.();
    this.jobs = []; this.activeIds.clear();
  }
  private async drain() {
    if (this.busy || this.disposed) return;
    this.busy = true;
    try {
      while (this.jobs.length && !this.disposed) {
        const { job, enqueuedAt } = this.jobs[0];
        let processingMs = 0;
        for (let attempt = 1; attempt <= 3 && !this.disposed; attempt++) {
          this.update(job, { status: 'processing', attempts: attempt });
          const controller = new AbortController(); this.controller = controller;
          const timeout = setTimeout(() => controller.abort(), this.options.timeoutMs ?? 65000);
          this.requestTimer = timeout;
          const startedAt = performance.now();
          let retryable = true;
          try {
            const form = new FormData();
            form.append('speaker', job.speaker); form.append('audio', job.audio, `${job.id}.wav`);
            if (job.profile) form.append('recognitionProfile', job.profile);
            const response = await (this.options.fetch ?? fetch)('/api/transcribe-utterance', { method: 'POST', body: form, signal: controller.signal });
            const result = await response.json().catch(() => null);
            if (!response.ok) {
              retryable = response.status === 429 || response.status >= 500;
              throw new Error(result?.error || 'ローカル文字起こしに失敗しました。');
            }
            if (result?.speaker !== job.speaker || typeof result?.transcript !== 'string' ||
                (result.transcript && (result.provider !== 'local-whisper' || typeof result.model !== 'string'))) {
              retryable = false;
              throw new Error('文字起こし応答の話者・認識元を確認できませんでした。');
            }
            if (this.disposed) return;
            processingMs += performance.now() - startedAt;
            this.update(job, { status: result.transcript ? 'done' : 'skipped', text: result.transcript,
              model: result.model, attempts: attempt, processingMs, elapsedMs: performance.now() - enqueuedAt });
            break;
          } catch (error) {
            if (this.disposed) return;
            processingMs += performance.now() - startedAt;
            if (!retryable || attempt === 3) {
              this.update(job, { status: 'error', error: error instanceof Error ? error.message : '文字起こしに失敗しました。',
                attempts: attempt, processingMs, elapsedMs: performance.now() - enqueuedAt });
              break;
            }
            this.update(job, { status: 'queued', error: '一時的なエラーのため再試行を待っています。', attempts: attempt });
            await new Promise<void>(resolve => {
              this.cancelRetry = resolve;
              this.retryTimer = setTimeout(resolve, this.options.retryMs ?? 1000 * attempt);
            });
            this.cancelRetry = undefined;
          } finally { clearTimeout(timeout); }
        }
        if (this.disposed) return;
        this.jobs.shift(); this.activeIds.delete(job.id);
        this.options.onPending(this.jobs.length);
      }
    } finally { this.busy = false; }
  }
}
