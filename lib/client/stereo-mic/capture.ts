import type { StereoFrame } from './diagnostics';

export type CaptureInfo = { label: string; trackChannels: number; workletChannels: number;
  trackSampleRate?: number; sampleRate: number; settings: MediaTrackSettings };

export function stereoConstraints(deviceId: string): MediaStreamConstraints {
  return { video: false, audio: {
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
    channelCount: { exact: 2 }, echoCancellation: false, noiseSuppression: false, autoGainControl: false,
  } };
}

export async function listAudioInputs() {
  return (await navigator.mediaDevices.enumerateDevices()).filter(device => device.kind === 'audioinput');
}

export async function requestInputPermission() {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
  stream.getTracks().forEach(track => track.stop());
}

/** Independent Phase 1 capture. No MediaRecorder and no legacy stereo service. */
export async function connectStereoInput(options: {
  deviceId: string; signal: AbortSignal; onFrame: (frame: StereoFrame) => void; onError: (error: Error) => void;
}): Promise<{ info: CaptureInfo; close: () => void }> {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode) {
    throw new Error('localhostまたはHTTPSのAudioWorklet対応ブラウザ（Chrome推奨）で開いてください。');
  }
  let stream: MediaStream | undefined, context: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined, node: AudioWorkletNode | undefined;
  let closed = false, ready = false;
  let rejectReady: ((error: Error) => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    options.signal.removeEventListener('abort', abort);
    rejectReady?.(new Error('接続を終了しました。'));
    if (node) { node.port.onmessage = null; node.onprocessorerror = null; node.port.close(); node.disconnect(); }
    source?.disconnect();
    stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
    if (context) { context.onstatechange = null; void context.close().catch(() => {}); }
  };
  const abort = () => close();
  const fail = (error: Error) => { const notify = ready && !closed; rejectReady?.(error); close(); if (notify) options.onError(error); };
  const check = () => { if (closed || options.signal.aborted) throw new Error('接続をキャンセルしました。'); };
  options.signal.addEventListener('abort', abort, { once: true });
  try {
    check();
    // Create/resume during the user gesture, before waiting on the permission dialog.
    // Browser resampling preserves the native channel layout; RNNoise requires 48kHz PCM.
    context = new AudioContext({ sampleRate: 48000 });
    await context.resume();
    check();
    stream = await navigator.mediaDevices.getUserMedia(stereoConstraints(options.deviceId));
    // A cancelled permission request can still resolve with a live stream.
    if (closed || options.signal.aborted) { stream.getTracks().forEach(track => track.stop()); check(); }
    const track = stream.getAudioTracks()[0];
    const settings = track.getSettings();
    if (settings.channelCount !== 2) throw new Error(`入力は2チャンネルと確認できません（取得値: ${settings.channelCount ?? '不明'}）。OSと受信機の設定を確認してください。`);
    track.onended = () => fail(new Error('入力機器が切断されました。録音には欠損の可能性があります。'));
    await context.audioWorklet.addModule('/worklets/stereo-pcm-processor.js');
    check();
    source = context.createMediaStreamSource(stream);
    // 'max' keeps the source's actual channel count; 'explicit' would upmix mono.
    node = new AudioWorkletNode(context, 'stereo-pcm-processor', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
      channelCount: 2, channelCountMode: 'max', channelInterpretation: 'discrete',
    });
    const confirmed = new Promise<void>((resolve, reject) => {
      rejectReady = reject;
      timer = setTimeout(() => fail(new Error('PCM入力を確認できません。入力機器とブラウザの音声状態を確認してください。')), 5000);
      node!.port.onmessage = event => {
        if (closed) return;
        const data = event.data;
        if (data.type === 'channels' && data.count !== 2) {
          fail(new Error(`AudioWorkletへの入力が${data.count}チャンネルです。ステレオ入力を停止しました。`));
        } else if (data.type === 'pcm') {
          clearTimeout(timer);
          resolve();
          if (ready) options.onFrame(data);
        }
      };
    });
    node.onprocessorerror = () => fail(new Error('AudioWorkletの音声処理が停止しました。再接続してください。'));
    source.connect(node);
    // The processor writes silence; microphone audio never reaches the speakers.
    node.connect(context.destination);
    await confirmed;
    check();
    ready = true;
    rejectReady = undefined;
    context.onstatechange = () => { if (context?.state !== 'running') fail(new Error('ブラウザの音声処理が中断されました。再接続してください。')); };
    return { info: { label: track.label, trackChannels: settings.channelCount, workletChannels: 2,
      trackSampleRate: settings.sampleRate, sampleRate: context.sampleRate, settings }, close };
  } catch (error) { close(); throw error; }
}
