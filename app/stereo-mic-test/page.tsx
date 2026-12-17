'use client';

import { useEffect, useRef, useState } from 'react';
import { connectStereoInput, listAudioInputs, requestInputPermission, type CaptureInfo } from '../../lib/client/stereo-mic/capture';
import { decibels, DiagnosticRecording, levels, type StereoFrame } from '../../lib/client/stereo-mic/diagnostics';
import { UtteranceDiagnostics, type UtteranceDiagnosticsHandle } from './utterance-diagnostics';
import './stereo-mic-test.css';

type RecordingUrls = { left: string; right: string; stereo: string };
const emptyLevel = { rms: 0, peak: 0 };

export default function StereoMicTestPage() {
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState('');
  const [status, setStatus] = useState<'idle' | 'permission' | 'connecting' | 'connected'>('idle');
  const [info, setInfo] = useState<CaptureInfo | null>(null);
  const [error, setError] = useState('');
  const [recording, setRecording] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [urls, setUrls] = useState<RecordingUrls | null>(null);
  const [meter, setMeter] = useState({ left: emptyLevel, right: emptyLevel });
  const latest = useRef<StereoFrame | null>(null);
  const utterances = useRef<UtteranceDiagnosticsHandle>(null);
  const recorder = useRef<DiagnosticRecording | null>(null);
  const capture = useRef<Awaited<ReturnType<typeof connectStereoInput>> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const urlRef = useRef<RecordingUrls | null>(null);
  const mounted = useRef(false);
  const leftCanvas = useRef<HTMLCanvasElement>(null);
  const rightCanvas = useRef<HTMLCanvasElement>(null);

  function clearUrls() {
    if (urlRef.current) Object.values(urlRef.current).forEach(url => URL.revokeObjectURL(url));
    urlRef.current = null;
  }
  function finishRecording() {
    const current = recorder.current;
    if (!current) return;
    recorder.current = null;
    setRecording(false);
    setSeconds(current.seconds);
    try {
      const wavs = current.finish();
      clearUrls();
      const next = Object.fromEntries(Object.entries(wavs).map(([key, wav]) =>
        [key, URL.createObjectURL(new Blob([wav], { type: 'audio/wav' }))])) as RecordingUrls;
      urlRef.current = next;
      setUrls(next);
    } catch (cause) { setError(message(cause)); }
  }
  function disconnect() {
    utterances.current?.stop('disconnect');
    finishRecording();
    controller.current?.abort();
    controller.current = null;
    capture.current?.close();
    capture.current = null;
    latest.current = null;
    setStatus('idle');
    setInfo(null);
    setMeter({ left: emptyLevel, right: emptyLevel });
  }

  useEffect(() => {
    mounted.current = true;
    const media = navigator.mediaDevices;
    const refresh = () => { void listAudioInputs().then(items => { if (mounted.current) setDevices(items); }).catch(cause => { if (mounted.current) setError(message(cause)); }); };
    if (media?.enumerateDevices) refresh();
    else setError('マイク機能を利用できません。localhostまたはHTTPSのChromeで開いてください。');
    media?.addEventListener('devicechange', refresh);
    const interval = setInterval(() => {
      const frame = latest.current;
      if (frame) setMeter({ left: levels(frame.left), right: levels(frame.right) });
      if (recorder.current) setSeconds(recorder.current.seconds);
      for (const [canvas, samples] of [[leftCanvas.current, frame?.left], [rightCanvas.current, frame?.right]] as const) {
        const ctx = canvas?.getContext('2d');
        if (!ctx || !canvas) continue;
        const { width, height } = canvas;
        ctx.clearRect(0, 0, width, height);
        ctx.strokeStyle = '#cbd5e1'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(0, height / 2); ctx.lineTo(width, height / 2); ctx.stroke();
        if (!samples) continue;
        ctx.strokeStyle = '#0f766e'; ctx.lineWidth = 2; ctx.beginPath();
        // Draw min/max per pixel so short transients remain visible.
        for (let x = 0; x < width; x++) {
          const start = Math.floor(x * samples.length / width), end = Math.max(start + 1, Math.floor((x + 1) * samples.length / width));
          let min = 1, max = -1;
          for (let i = start; i < end; i++) { min = Math.min(min, samples[i]); max = Math.max(max, samples[i]); }
          ctx.moveTo(x, (1 - max) * height / 2); ctx.lineTo(x, (1 - min) * height / 2);
        }
        ctx.stroke();
      }
    }, 100);
    return () => {
      mounted.current = false;
      clearInterval(interval);
      media?.removeEventListener('devicechange', refresh);
      controller.current?.abort();
      capture.current?.close();
      recorder.current = null;
      clearUrls();
    };
  }, []);

  async function permit() {
    setError(''); setStatus('permission');
    try {
      await requestInputPermission();
      const inputs = await listAudioInputs();
      if (mounted.current) setDevices(inputs);
    } catch (cause) { if (mounted.current) setError(message(cause)); }
    finally { if (mounted.current) setStatus('idle'); }
  }
  async function connect() {
    setError(''); setInfo(null); setStatus('connecting');
    const attempt = new AbortController();
    controller.current = attempt;
    try {
      const connected = await connectStereoInput({ deviceId, signal: attempt.signal,
        onFrame(frame) {
          latest.current = frame;
          utterances.current?.pushFrame(frame);
          if (recorder.current?.push(frame)) finishRecording();
        },
        onError(cause) { disconnect(); setError(cause.message); },
      });
      if (attempt.signal.aborted || !mounted.current) { connected.close(); return; }
      capture.current = connected;
      setInfo(connected.info); setStatus('connected');
      void listAudioInputs().then(inputs => { if (mounted.current) setDevices(inputs); }).catch(() => {});
    } catch (cause) {
      if (!attempt.signal.aborted && mounted.current) { setStatus('idle'); setError(message(cause)); }
    }
  }
  function startRecording() {
    if (!capture.current) return;
    clearUrls(); setUrls(null); setError(''); setSeconds(0);
    recorder.current = new DiagnosticRecording(capture.current.info.sampleRate);
    setRecording(true);
  }
  const busy = status !== 'idle';

  return <main className="stereo-test">
    <header><p className="eyebrow">PHASE 1–3 · ローカル音声検証</p><h1>外部ステレオマイクの検証</h1>
      <p>左右の独立性を、波形と録音した音声で確認します。ローカルWhisperの文字起こしを見ながら音量を調整できます。DB保存は行いません。</p><a className="transcription-jump" href="#stereo-transcription">文字起こしの開始・結果を見る ↓</a></header>
    <aside className="notice">受信機をステレオモードに設定し、OSで2チャンネル入力を確認してください。チャンネル数の表示だけでは、左右が独立している証明にはなりません。</aside>
    <section className="panel" aria-labelledby="input-title"><h2 id="input-title">1. 入力を接続する</h2>
      <div className="controls"><button disabled={busy} onClick={permit}>マイクを許可・一覧を更新</button>
        <label>入力デバイス<select value={deviceId} disabled={busy} onChange={event => setDeviceId(event.target.value)}>
          <option value="">OSの既定の入力</option>{devices.map((device, i) => <option key={device.deviceId || i} value={device.deviceId}>{device.label || `入力 ${i + 1}（許可後に名前を表示）`}</option>)}
        </select></label>
        <button className="primary" disabled={busy} onClick={connect}>ステレオ入力を接続</button>
        <button disabled={status !== 'connecting' && status !== 'connected'} onClick={disconnect}>{status === 'connecting' ? '接続をキャンセル' : '切断'}</button></div>
      <p role="status">状態：{({ idle: '未接続', permission: 'マイク許可を確認中', connecting: '2チャンネルのPCM入力を確認中', connected: '接続中（左右の独立性は要確認）' })[status]}</p>
      {info && <><dl className="facts"><div><dt>デバイス</dt><dd>{info.label || '名称不明'}</dd></div>
        <div><dt>トラック / Worklet</dt><dd>{info.trackChannels} ch / {info.workletChannels} ch</dd></div>
        <div><dt>入力 / PCMレート</dt><dd>{info.trackSampleRate ? `${info.trackSampleRate} Hz` : '入力値は不明'} / {info.sampleRate} Hz</dd></div></dl>
        <p className="subtle">ブラウザ側の補正（実際の取得値）：エコー除去 {setting(info.settings.echoCancellation)} ／ ノイズ抑制 {setting(info.settings.noiseSuppression)} ／ 自動ゲイン {setting(info.settings.autoGainControl)}</p></>}
      <p className="subtle">2チャンネルを要求し、トラックとAudioWorkletの両方で確認します。モノラル・不明な入力は開始しません。音声のライブ再生は行いません。ブラウザ側の補正は左右分離のため無効にし、「4.」で左右別のソフトウェア補正を行います。</p>
    </section>
    {error && <div className="error" role="alert">{error}</div>}
    <section aria-labelledby="wave-title"><h2 id="wave-title">2. 左右の音声を確認する</h2><div className="channels">
      {(['left', 'right'] as const).map((channel, i) => <article className="panel" key={channel}><h3>{i === 0 ? 'L · 左チャンネル' : 'R · 右チャンネル'}</h3>
        <canvas ref={i === 0 ? leftCanvas : rightCanvas} width={640} height={160} role="img" aria-label={`${i === 0 ? '左' : '右'}チャンネルのリアルタイム波形`} />
        <label>RMS <meter min={-96} max={0} low={-60} high={-6} optimum={-18} value={decibels(meter[channel].rms)} /></label>
        <p className="numbers">RMS {decibels(meter[channel].rms).toFixed(1)} dBFS / Peak {decibels(meter[channel].peak).toFixed(1)} dBFS</p>
        {meter[channel].peak >= 0.99 && <p className="error">クリッピングの可能性：入力ゲインを下げてください。</p>}
      </article>)}
    </div></section>
    <section className="panel" aria-labelledby="record-title"><h2 id="record-title">3. WAVを録音して聞き比べる</h2>
      <p>TX1のみ → TX2のみ → 両方、の順でそれぞれ録音してください。録音は最大30秒。WAVは取得時のPCMレート・16bitで生成します。</p>
      <div className="controls"><button className="primary" disabled={status !== 'connected' || recording} onClick={startRecording}>検証用の録音を開始</button>
        <button disabled={!recording} onClick={finishRecording}>録音を停止</button><span role="status">{recording ? '録音中' : '録音時間'}：{seconds.toFixed(1)} / 30.0 秒</span>
        <button disabled={!urls || recording} onClick={() => { clearUrls(); setUrls(null); setSeconds(0); }}>録音を破棄</button></div>
      <p className="subtle">新しい録音で前の録音を置き換えます。ページを離れると破棄されます。保存リンクを押した場合のみ、このPCにWAVを保存します。再生時は入力を切断し、ヘッドホンで確認してください。</p>
      {urls && <div className="playbacks">{(['left', 'right', 'stereo'] as const).map(key => <div key={key}><h3>{({ left: 'Lのみ（モノラル）', right: 'Rのみ（モノラル）', stereo: 'L / R ステレオ' })[key]}</h3>
        <audio controls src={urls[key]} aria-label={`${key}の録音`} /><a href={urls[key]} download={`stereo-mic-${key}.wav`}>WAVを保存</a></div>)}</div>}
    </section>
    <UtteranceDiagnostics ref={utterances} info={info} />
    <section className="panel"><h2>実機確認チェック</h2><ol><li>TX1だけで話し、片方の波形・録音に主に声が入るか確認。</li><li>TX2だけで話し、もう片方に主に声が入るか確認。</li><li>両方で同時に話し、L・R個別の録音を再生して声の独立性を確認。</li><li>左右両方に同じ声が入る場合は、OS・USB接続・受信機のモードを確認。回り込みとチャンネル複製を切り分ける。</li></ol>
      <p>文字起こしと調整の実機結果を共有し、本番統合前に回り込み・小声・同時発話の精度を確認します。</p></section>
  </main>;
}

function setting(value?: boolean) { return value === undefined ? '不明' : value ? '有効' : '無効'; }
function message(cause: unknown) {
  if (cause instanceof DOMException) {
    const help: Record<string, string> = { NotAllowedError: 'マイクの使用を許可してください。', NotFoundError: '入力機器が見つかりません。',
      NotReadableError: '入力機器を使用できません。他のアプリの使用状況を確認してください。', OverconstrainedError: '選択した機器で2チャンネル入力を取得できません。OS・受信機の設定を確認してください。' };
    return `${help[cause.name] || 'マイク入力に失敗しました。'}（${cause.name}: ${cause.message}）`;
  }
  return cause instanceof Error ? cause.message : '入力処理に失敗しました。';
}
