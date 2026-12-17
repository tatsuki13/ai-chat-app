import type { StereoFrame } from './diagnostics';

export type EnhancementOptions = { noiseSuppression: boolean; autoGain: boolean; strength: number; maxGainDb: number; maxGainDbByChannel?: Record<'left' | 'right', number> };
export const DEFAULT_ENHANCEMENT_OPTIONS: EnhancementOptions = { noiseSuppression: true, autoGain: true, strength: .7, maxGainDb: 18, maxGainDbByChannel: { left: 18, right: 18 } };
export type EnhancementSession = { push: (frame: StereoFrame) => void; finish: () => Promise<void>; dispose: () => void };

/** Dedicated worker; assets and neural model come only from this application's own origin. */
export async function createStereoEnhancement(options: {
  sampleRate: number; settings: EnhancementOptions; signal: AbortSignal;
  onFrame: (frame: StereoFrame) => void; onError: (error: Error) => void;
}): Promise<EnhancementSession> {
  const enabled = options.settings.noiseSuppression || options.settings.autoGain;
  if (!enabled) {
    let disposed = false;
    return { push: frame => { if (!disposed) options.onFrame(frame); }, finish: async () => {}, dispose: () => { disposed = true; } };
  }
  if (options.sampleRate !== 48000) throw new Error('左右別の音声補正には48kHzのPCMが必要です。入力を一度切断し、再接続してください。');
  const worker = new Worker('/worklets/stereo-enhancement-worker.js', { type: 'module' });
  let disposed = false, finishing = false, failed: Error | undefined, pending = 0;
  let resolveReady: () => void, rejectReady: (error: Error) => void;
  let resolveFinish: (() => void) | undefined, rejectFinish: ((error: Error) => void) | undefined;
  let finishPromise: Promise<void> | undefined;
  let finishTimer: ReturnType<typeof setTimeout> | undefined;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const timer = setTimeout(() => fail(new Error('音声補正モデルを読み込めません。ローカル音声アセットを確認してください。')), 15000);
  const dispose = () => {
    if (disposed) return;
    disposed = true; clearTimeout(timer); clearTimeout(finishTimer);
    options.signal.removeEventListener('abort', abort);
    rejectReady(new Error('補正の準備を中止しました。')); rejectFinish?.(new Error('補正処理を終了しました。'));
    worker.terminate();
  };
  const abort = () => dispose();
  const fail = (error: Error) => {
    if (disposed) return;
    failed = error; clearTimeout(timer); clearTimeout(finishTimer); rejectReady(error); rejectFinish?.(error);
    options.onError(error);
  };
  options.signal.addEventListener('abort', abort, { once: true });
  worker.onmessage = event => {
    if (disposed) return;
    const data = event.data;
    if (data.type === 'ready') { clearTimeout(timer); resolveReady(); }
    else if (data.type === 'frame') options.onFrame(data.frame);
    else if (data.type === 'accepted') pending = Math.max(0, pending - 1);
    else if (data.type === 'finished') { clearTimeout(finishTimer); resolveFinish?.(); }
    else if (data.type === 'error') fail(new Error(data.message || '音声補正に失敗しました。'));
  };
  worker.onerror = () => fail(new Error('左右別の音声補正が停止しました。入力を接続し直してください。'));
  try {
    if (options.signal.aborted) throw new Error('補正の準備を中止しました。');
    worker.postMessage({ type: 'init', options: options.settings });
    await ready;
    if (disposed || options.signal.aborted) throw new Error('補正の準備を中止しました。');
  } catch (error) { dispose(); throw error; }
  return {
    push(frame) {
      if (disposed || finishing || failed) return;
      if (pending >= 12) { fail(new Error('音声補正が追いつかず停止しました。音声欠損の可能性があります。')); return; }
      // Original arrays remain owned by the waveform/manual recording path.
      const copy = { ...frame, left: frame.left.slice(), right: frame.right.slice() };
      pending++; worker.postMessage({ type: 'pcm', frame: copy }, [copy.left.buffer, copy.right.buffer]);
    },
    finish() {
      if (finishPromise) return finishPromise;
      if (failed) return Promise.reject(failed);
      if (disposed) return Promise.reject(new Error('補正処理は終了しています。'));
      finishing = true;
      finishPromise = new Promise<void>((resolve, reject) => { resolveFinish = resolve; rejectFinish = reject; });
      finishTimer = setTimeout(() => fail(new Error('残りの音声補正を確定できませんでした。音声欠損の可能性があります。')), 5000);
      worker.postMessage({ type: 'finish' });
      return finishPromise;
    }, dispose,
  };
}
