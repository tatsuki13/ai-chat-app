import { connectStereoInput, type CaptureInfo } from './capture';
import { createStereoEnhancement, type EnhancementOptions, type EnhancementSession } from './enhancement';
import { StereoUtteranceSegmenter, type DetectionSettings, type StereoUtterance } from './segmentation';
import { StereoTranscriptionQueue, checkStereoWhisper } from './transcription';
import { levels, type StereoFrame } from './diagnostics';
import type { ChannelMapping } from './channel-mapping';

export type StereoMeasurement = { id: string; speaker: 'elder' | 'caregiver'; status: 'saved' | 'skipped' | 'error'; recognitionMs?: number; queueElapsedMs?: number; saveMs?: number; speechToSavedMs?: number };

export type SessionStereoSettings = { mapping: ChannelMapping; detection: DetectionSettings; enhancement: EnhancementOptions };
export type StereoContext = { sessionId: string; topicId: string; topicIndex: number };
export type SessionStereoSegment = { segment: StereoUtterance; context: StereoContext; startedAt: string; endedAt: string; text?: string };

/** Session-scoped capture. Pausing gates input synchronously, drains DSP and persists both channels. */
export class SessionStereoInput {
  private controller = new AbortController();
  private capture?: Awaited<ReturnType<typeof connectStereoInput>>;
  private processor?: EnhancementSession;
  private detector?: StereoUtteranceSegmenter;
  private queue: StereoTranscriptionQueue;
  private accepting = false;
  private monitoring = false;
  private lastProcessedMeter = 0;
  private disposed = false;
  private fault?: Error;
  private originTime = 0;
  private originFrame?: number;
  private work = new Map<string, SessionStereoSegment>();
  private saving = new Set<string>();
  private recognitionTimings = new Map<string, { recognitionMs?: number; queueElapsedMs?: number }>();
  private failures = new Set<string>();
  private idleWaiters = new Set<() => void>();
  private pausePromise?: Promise<void>;
  private resumePromise?: Promise<void>;
  private epoch = 0;
  private lastMeter = 0;
  constructor(private options: {
    getContext: () => StereoContext | null;
    save: (item: SessionStereoSegment) => Promise<void>;
    onError: (error: Error) => void;
    onPending: (count: number) => void;
    onMeter: (levels: Record<'left' | 'right', number>) => void;
    onProcessedMeter?: (levels: Record<'left' | 'right', number>) => void;
    onMeasurement?: (measurement: StereoMeasurement) => void;
    onTranscriptPending?: (id: string, item: SessionStereoSegment | null) => void;
  }) {
    this.queue = new StereoTranscriptionQueue({
      onPending: () => this.notify(), onOverflow: () => this.fail(new Error('文字起こしの処理待ち上限です。入力を停止しました。未処理の音声を再試行してください。')),
      onUpdate: (id, result) => {
        const item = this.work.get(id);
        if (!item || this.disposed) return;
        if (result.status === 'done') { item.text = result.text; this.recognitionTimings.set(id, { recognitionMs: result.processingMs, queueElapsedMs: result.elapsedMs }); void this.persist(id); }
        else if (result.status === 'skipped') { this.options.onMeasurement?.({ id, speaker: item.segment.speaker, status: 'skipped', recognitionMs: result.processingMs, queueElapsedMs: result.elapsedMs }); this.options.onTranscriptPending?.(id, null); this.work.delete(id); this.notify(); }
        else if (result.status === 'error') { this.options.onMeasurement?.({ id, speaker: item.segment.speaker, status: 'error', recognitionMs: result.processingMs, queueElapsedMs: result.elapsedMs }); this.options.onTranscriptPending?.(id, null); this.failures.add(id); this.fail(new Error(result.error || '文字起こしに失敗しました。')); this.notify(); }
      },
    });
  }
  get info(): CaptureInfo | undefined { return this.capture?.info; }
  get pendingCount() { return this.work.size; }
  get isListening() { return this.accepting; }
  async prepare(deviceId: string, options: { checkRecognition?: boolean } = {}) {
    const capture = await connectStereoInput({ deviceId, signal: this.controller.signal,
      onFrame: frame => {
        if (this.disposed) return;
        if (performance.now() - this.lastMeter >= 100) {
          this.lastMeter = performance.now();
          this.options.onMeter({ left: levels(frame.left).rms, right: levels(frame.right).rms });
        }
        if (this.accepting || this.monitoring) { try { this.processor?.push(frame); } catch (error) { this.fail(asError(error)); } }
      }, onError: error => { this.capture = undefined; this.fail(error); },
    });
    if (this.disposed) { capture.close(); throw new Error('マイクの準備を中止しました。'); }
    this.capture = capture;
    try { if (options.checkRecognition !== false) await checkStereoWhisper(this.controller.signal); }
    catch (error) { capture.close(); this.capture = undefined; throw error; }
    return capture.info;
  }
  /** Process levels without a detector, a recognition request or a DB write. */
  monitor(settings: EnhancementOptions): Promise<void> {
    if (this.resumePromise) return this.resumePromise;
    if (this.accepting || this.monitoring) return Promise.resolve();
    const epoch = this.epoch;
    const operation = (async () => {
      if (this.pausePromise) await this.pausePromise;
      if (this.disposed || epoch !== this.epoch) return;
      if (!this.capture) throw new Error('ステレオマイクを再接続してください。');
      const processor = await createStereoEnhancement({ sampleRate: this.capture.info.sampleRate, settings,
        signal: this.controller.signal, onError: error => this.fail(error), onFrame: frame => this.receiveProcessed(frame),
      });
      if (this.disposed || epoch !== this.epoch) { processor.dispose(); return; }
      if (this.fault) { processor.dispose(); throw this.fault; }
      this.processor = processor; this.monitoring = true;
    })();
    this.resumePromise = operation.finally(() => { this.resumePromise = undefined; });
    return this.resumePromise;
  }
  private receiveProcessed(frame: StereoFrame) {
    if (this.disposed) return;
    if (performance.now() - this.lastProcessedMeter >= 100) {
      this.lastProcessedMeter = performance.now();
      this.options.onProcessedMeter?.({ left: levels(frame.left).rms, right: levels(frame.right).rms });
    }
    if (this.originFrame === undefined) { this.originFrame = frame.firstFrame; this.originTime = Date.now() - frame.left.length * 1000 / frame.sampleRate; }
    try { this.detector?.push(frame); } catch (error) { this.fail(asError(error)); }
  }
  resume(settings: SessionStereoSettings): Promise<void> {
    if (this.monitoring) return this.pause().then(() => this.resume(settings));
    if (this.resumePromise) return this.resumePromise;
    if (this.accepting) return Promise.resolve();
    const epoch = this.epoch;
    const operation = (async () => {
      if (this.pausePromise) await this.pausePromise;
      if (this.disposed || epoch !== this.epoch) return;
      if (!this.capture) throw new Error('ステレオマイクを再接続してください。');
      if (this.fault || this.failures.size) throw this.fault ?? new Error('未処理の音声を再試行してください。');
      this.originFrame = undefined;
      this.detector = new StereoUtteranceSegmenter({ sampleRate: this.capture.info.sampleRate,
        mapping: settings.mapping, settings: settings.detection,
        onGap: () => this.fail(new Error('音声入力に欠損が発生しました。マイクを確認してください。')),
        onSegment: segment => {
          const context = this.options.getContext();
          if (!context || this.disposed) return;
          const time = (frame: number) => new Date(this.originTime + (frame - this.originFrame!) * 1000 / segment.sourceSampleRate).toISOString();
          const item = { segment, context: { ...context }, startedAt: time(segment.firstFrame), endedAt: time(segment.endFrame) };
          this.work.set(segment.id, item); this.enqueue(item); this.notify();
        },
      });
      const processor = await createStereoEnhancement({ sampleRate: this.capture.info.sampleRate, settings: settings.enhancement,
        signal: this.controller.signal, onError: error => this.fail(error),
        onFrame: frame => this.receiveProcessed(frame),
      });
      if (this.disposed || epoch !== this.epoch) { processor.dispose(); return; }
      if (this.fault) { processor.dispose(); throw this.fault; }
      this.processor = processor;
      this.accepting = true;
    })();
    this.resumePromise = operation.finally(() => { this.resumePromise = undefined; });
    return this.resumePromise;
  }
  pause(): Promise<void> {
    this.accepting = false; this.monitoring = false; this.epoch++;
    this.options.onProcessedMeter?.({ left: 0, right: 0 });
    if (this.pausePromise) return this.pausePromise;
    const operation = (async () => {
      // A pending model load must never re-enable capture after a pause.
      await this.resumePromise?.catch(() => {});
      const processor = this.processor; this.processor = undefined;
      try { await processor?.finish(); }
      catch (error) { this.fault = asError(error); this.options.onError(this.fault); }
      finally { processor?.dispose(); this.detector?.close('stop'); this.detector = undefined; this.options.onProcessedMeter?.({ left: 0, right: 0 }); }
      await this.waitIdle();
      if (this.disposed) throw new Error('マイク接続を終了しました。');
      if (this.fault || this.failures.size) throw this.fault ?? new Error('未処理の音声があります。再試行してください。');
    })();
    this.pausePromise = operation.finally(() => { this.pausePromise = undefined; });
    return this.pausePromise;
  }
  async retry() {
    this.fault = undefined;
    const ids = [...this.failures]; this.failures.clear();
    for (const id of ids) {
      const item = this.work.get(id);
      if (item?.text) void this.persist(id);
      else if (item) this.enqueue(item);
    }
    await this.waitIdle();
    if (this.fault || this.failures.size) throw this.fault ?? new Error('未処理の音声があります。');
  }
  private enqueue(item: SessionStereoSegment) {
    this.options.onTranscriptPending?.(item.segment.id, item);
    this.queue.enqueue({ id: item.segment.id, speaker: item.segment.speaker, audio: new Blob([item.segment.wav], { type: 'audio/wav' }), variant: 'enhanced' });
  }
  private async persist(id: string) {
    const item = this.work.get(id);
    if (!item || this.saving.has(id) || this.disposed) return;
    const saveStarted = performance.now();
    this.saving.add(id); this.options.onTranscriptPending?.(id, item);
    try { await this.options.save(item); if (!this.disposed) { this.work.delete(id); this.options.onTranscriptPending?.(id, null);
      const speechEnded = Date.parse(item.startedAt) + item.segment.speechEndedAtMs - item.segment.startedAtMs;
      this.options.onMeasurement?.({ id, speaker: item.segment.speaker, status: 'saved', ...this.recognitionTimings.get(id),
        saveMs: performance.now() - saveStarted, speechToSavedMs: Math.max(0, Date.now() - speechEnded) });
      this.recognitionTimings.delete(id);
    } }
    catch (error) { if (!this.disposed) { this.options.onTranscriptPending?.(id, null); this.failures.add(id); this.fail(asError(error)); } }
    finally { this.saving.delete(id); this.notify(); }
  }
  private fail(error: Error) {
    if (this.disposed) return;
    this.accepting = false; this.fault = error; this.options.onError(error);
    // Defer flushing until the PCM callback has returned.
    queueMicrotask(() => { if (!this.disposed) void this.pause().catch(() => {}); });
  }
  private waitIdle() {
    if (![...this.work.keys()].some(id => !this.failures.has(id))) return Promise.resolve();
    return new Promise<void>(resolve => this.idleWaiters.add(resolve));
  }
  private notify() {
    if (!this.disposed) this.options.onPending(this.work.size);
    if (this.disposed || ![...this.work.keys()].some(id => !this.failures.has(id))) {
      for (const resolve of this.idleWaiters) resolve(); this.idleWaiters.clear();
    }
  }
  dispose() {
    this.disposed = true; this.accepting = false; this.monitoring = false; this.epoch++;
    this.controller.abort(); this.capture?.close(); this.capture = undefined;
    this.processor?.dispose(); this.processor = undefined; this.detector = undefined;
    this.queue.dispose(); for (const id of this.work.keys()) this.options.onTranscriptPending?.(id, null); this.work.clear(); this.recognitionTimings.clear(); this.failures.clear(); this.notify();
  }
}
function asError(error: unknown) { return error instanceof Error ? error : new Error(String(error)); }
