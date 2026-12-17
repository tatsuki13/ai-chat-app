'use client';

import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { DEFAULT_CHANNEL_MAPPING, SPEAKER_LABELS, swapChannelMapping } from '../../lib/client/stereo-mic/channel-mapping';
import { DEFAULT_DETECTION_SETTINGS, effectiveThresholds, StereoNoiseCalibration, StereoUtteranceSegmenter,
  type StereoUtterance } from '../../lib/client/stereo-mic/segmentation';
import { createStereoEnhancement, DEFAULT_ENHANCEMENT_OPTIONS, type EnhancementSession } from '../../lib/client/stereo-mic/enhancement';
import type { CaptureInfo } from '../../lib/client/stereo-mic/capture';
import { checkStereoWhisper, StereoTranscriptionQueue, type StereoTranscript, type StereoRecognitionProfile } from '../../lib/client/stereo-mic/transcription';
import { decibels } from '../../lib/client/stereo-mic/diagnostics';
import { findCrosstalkCandidates, groupUtteranceTranscripts } from '../../lib/client/stereo-mic/transcript-review';
import type { StereoFrame } from '../../lib/client/stereo-mic/diagnostics';

export type UtteranceDiagnosticsHandle = { pushFrame: (frame: StereoFrame) => void; stop: (reason?: 'stop' | 'disconnect') => Promise<void> };
type SavedUtterance = Omit<StereoUtterance, 'wav' | 'rawWav'> & { url: string; audio: Blob; rawAudio?: Blob; rawUrl?: string; transcript?: StereoTranscript; previousTranscript?: StereoTranscript };
const MAX_RESULTS = 30;
const reasons = { silence: '無音で確定', 'max-duration': '長時間分割', stop: '停止で確定', disconnect: '切断で確定', gap: '音声欠損前に確定' };

export const UtteranceDiagnostics = forwardRef<UtteranceDiagnosticsHandle, { info: CaptureInfo | null }>(function UtteranceDiagnostics({ info }, ref) {
  const [mapping, setMapping] = useState({ ...DEFAULT_CHANNEL_MAPPING });
  const [settings, setSettings] = useState({ ...DEFAULT_DETECTION_SETTINGS, thresholdDb: { ...DEFAULT_DETECTION_SETTINGS.thresholdDb } });
  const [enhancement, setEnhancement] = useState({ ...DEFAULT_ENHANCEMENT_OPTIONS });
  const [preparing, setPreparing] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [processingLevels, setProcessingLevels] = useState<StereoFrame['enhancement'] | null>(null);
  const processor = useRef<EnhancementSession | null>(null);
  const setupRequest = useRef<AbortController | null>(null);
  const stopPromise = useRef<Promise<void> | null>(null);
  const lastLevelsAt = useRef(0);
  const alive = useRef(true);
  const [noiseDb, setNoiseDb] = useState<{ left: number; right: number } | undefined>();
  const [detecting, setDetecting] = useState(false);
  const [calibrating, setCalibrating] = useState(false);
  const [activity, setActivity] = useState({ left: false, right: false });
  const [results, setResults] = useState<SavedUtterance[]>([]);
  const [total, setTotal] = useState(0);
  const [notice, setNotice] = useState('');
  const [gainDb, setGainDb] = useState({ left: 0, right: 0 });
  const gainRef = useRef({ left: 0, right: 0 });
  const [transcribe, setTranscribe] = useState(false);
  const [recognitionProfile, setRecognitionProfile] = useState<StereoRecognitionProfile>('default');
  const [health, setHealth] = useState('未確認');
  const [whisperReady, setWhisperReady] = useState(false);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState(0);
  const queue = useRef<StereoTranscriptionQueue | null>(null);
  const healthRequest = useRef<AbortController | null>(null);
  const connectedInfo = useRef(info);
  connectedInfo.current = info;
  const detector = useRef<StereoUtteranceSegmenter | null>(null);
  const calibration = useRef<StereoNoiseCalibration | null>(null);
  const stored = useRef<SavedUtterance[]>([]);
  const totalRef = useRef(0);

  function clearResults() {
    queue.current?.dispose(); queue.current = null; setPending(0);
    stored.current.forEach(releaseAudio);
    stored.current = []; totalRef.current = 0;
    setResults([]); setTotal(0);
  }
  function stop(reason: 'stop' | 'disconnect' = 'stop'): Promise<void> {
    if (stopPromise.current) return stopPromise.current;
    if (healthRequest.current) { healthRequest.current.abort(); healthRequest.current = null; setChecking(false); setHealth('未確認'); }
    setupRequest.current?.abort(); setupRequest.current = null; setPreparing(false);
    const current = detector.current, processing = processor.current;
    processor.current = null; calibration.current = null;
    setStopping(Boolean(processing));
    const pending = (async () => {
      try { await processing?.finish(); }
      catch (error) { if (alive.current) setNotice(error instanceof Error ? error.message : '残りの音声補正を確定できませんでした。'); }
      finally {
        processing?.dispose();
        if (detector.current === current) {
          detector.current = null;
          if (alive.current) {
            try { current?.close(reason); }
            catch (error) { setNotice(error instanceof Error ? error.message : '発話を確定できませんでした。'); }
          }
        }
        if (alive.current) { setDetecting(false); setCalibrating(false); setStopping(false); setActivity({ left: false, right: false }); }
      }
    })();
    stopPromise.current = pending;
    void pending.finally(() => { if (stopPromise.current === pending) stopPromise.current = null; });
    return pending;
  }
  function acceptProcessedFrame(frame: StereoFrame) {
    if (!alive.current) return;
    if (frame.enhancement && performance.now() - lastLevelsAt.current >= 100) {
      lastLevelsAt.current = performance.now(); setProcessingLevels(frame.enhancement);
    }
    try {
      if (calibration.current) {
        const measured = calibration.current.push(frame);
        if (measured) {
          setNoiseDb(measured); setNotice('使用中の補正設定で環境音を測定しました。測定中に声が入った場合は測り直してください。');
          void stop();
        }
      }
      detector.current?.push(frame);
    } catch (error) { setNotice(error instanceof Error ? error.message : '発話検出を停止しました。'); void stop('disconnect'); }
  }
  useImperativeHandle(ref, () => ({
    pushFrame(frame) { processor.current?.push(frame); }, stop,
  }), []);
  useEffect(() => { setNoiseDb(undefined); }, [info]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false; setupRequest.current?.abort(); healthRequest.current?.abort();
      processor.current?.dispose(); processor.current = null;
      detector.current = null; calibration.current = null;
      queue.current?.dispose(); queue.current = null;
      stored.current.forEach(releaseAudio); stored.current = [];
    };
  }, []);

  async function prepareProcessing(attempt: AbortController) {
    return createStereoEnhancement({ sampleRate: info!.sampleRate, settings: enhancement, signal: attempt.signal,
      onFrame: acceptProcessedFrame,
      onError(error) { if (alive.current) { setNotice(error.message); void stop('disconnect'); } },
    });
  }
  async function beginCalibration() {
    if (!info || detector.current || processor.current || setupRequest.current || stopPromise.current) return;
    const attempt = new AbortController(); setupRequest.current = attempt; setPreparing(true);
    try {
      const processing = await prepareProcessing(attempt);
      if (attempt.signal.aborted || connectedInfo.current !== info || !alive.current) { processing.dispose(); return; }
      calibration.current = new StereoNoiseCalibration(info.sampleRate);
      processor.current = processing; setCalibrating(true); setProcessingLevels(null);
      setNotice('2秒間、両方とも話さず環境音だけを測定してください。');
    } catch (error) { if (!attempt.signal.aborted && alive.current) setNotice(error instanceof Error ? error.message : '補正を準備できませんでした。'); }
    finally { if (setupRequest.current === attempt) { setupRequest.current = null; setPreparing(false); } }
  }
  async function checkWhisper() {
    healthRequest.current?.abort();
    const request = new AbortController(); healthRequest.current = request;
    setChecking(true); setWhisperReady(false); setHealth('確認中');
    try {
      const result = await checkStereoWhisper(request.signal);
      if (!request.signal.aborted) { setWhisperReady(true); setHealth(`起動済み（${result.model}・ローカル）`); return true; }
    } catch (error) {
      if (!request.signal.aborted) setHealth(error instanceof Error ? error.message : '起動を確認できませんでした。');
    } finally {
      if (!request.signal.aborted) setChecking(false);
      if (healthRequest.current === request) healthRequest.current = null;
    }
    return false;
  }
  async function beginTranscription() {
    if (!info || detector.current || calibration.current) return;
    setTranscribe(true);
    if (await checkWhisper() && connectedInfo.current === info) await start(true, true);
  }
  function createQueue() {
    const current = new StereoTranscriptionQueue({
      onUpdate(id, transcript) {
        stored.current = stored.current.map(item => item.id === id ? { ...item, transcript } : item);
        setResults(stored.current);
      },
      onPending: setPending,
      onOverflow() {
        // Finish the PCM callback before finalizing pending analysis windows.
        queueMicrotask(() => {
          if (queue.current !== current) return;
          stop(); setNotice('文字起こしの待ち上限に達したため発話検出を停止しました。WAVを確認し、失敗した発話は再試行できます。');
        });
      },
    });
    return current;
  }
  function recognizeAgain(item: SavedUtterance, original = false) {
    if (!whisperReady || item.transcript?.status === 'queued' || item.transcript?.status === 'processing') return;
    stored.current = stored.current.map(row => row.id === item.id ? { ...row, previousTranscript: row.transcript } : row);
    setResults(stored.current);
    if (!queue.current) queue.current = createQueue();
    queue.current.enqueue({ id: item.id, speaker: item.speaker, audio: original ? item.rawAudio ?? item.audio : item.audio, profile: recognitionProfile, variant: original || !item.rawAudio ? 'original' : 'enhanced' });
  }
  async function start(enableTranscription = transcribe, ready = whisperReady) {
    if (!info || (enableTranscription && !ready) || detector.current || processor.current || setupRequest.current || stopPromise.current) return;
    const attempt = new AbortController(); setupRequest.current = attempt; setPreparing(true);
    let processing: EnhancementSession | undefined;
    try {
      processing = await prepareProcessing(attempt);
      if (attempt.signal.aborted || connectedInfo.current !== info || !alive.current) { processing.dispose(); return; }
      const current = new StereoUtteranceSegmenter({ sampleRate: info.sampleRate, mapping, settings: { ...settings, noiseDb },
        getGainDb: channel => gainRef.current[channel],
        onActivity(channel, active) { setActivity(previous => ({ ...previous, [channel]: active })); },
        onGap() { setNotice('PCMに欠損があります。欠損前後を分けて保存しました。機器とブラウザの状態を確認してください。'); },
        onSegment(segment) {
          const { wav, rawWav, ...metadata } = segment;
          const audio = new Blob([wav], { type: 'audio/wav' });
          const rawAudio = rawWav ? new Blob([rawWav], { type: 'audio/wav' }) : undefined;
          const item = { ...metadata, url: URL.createObjectURL(audio), audio, rawAudio, rawUrl: rawAudio ? URL.createObjectURL(rawAudio) : undefined };
          const sorted = [...stored.current, item].sort((a, b) => a.speechStartedAtMs - b.speechStartedAtMs || a.channel.localeCompare(b.channel));
          while (sorted.length > MAX_RESULTS) releaseAudio(sorted.shift()!);
          stored.current = sorted; totalRef.current++;
          setResults(sorted); setTotal(totalRef.current);
          queue.current?.enqueue({ id: item.id, speaker: item.speaker, audio, profile: recognitionProfile, variant: rawAudio ? 'enhanced' : 'original' });
        },
      });
      clearResults();
      if (enableTranscription) queue.current = createQueue();
      setNotice(''); setActivity({ left: false, right: false });
      detector.current = current; processor.current = processing; setProcessingLevels(null); setDetecting(true);
    } catch (error) { processing?.dispose(); if (!attempt.signal.aborted && alive.current) setNotice(error instanceof Error ? error.message : '発話検出を開始できませんでした。'); }
    finally { if (setupRequest.current === attempt) { setupRequest.current = null; setPreparing(false); } }
  }
  const locked = detecting || calibrating || preparing || stopping;
  const groups = useMemo(() => groupUtteranceTranscripts(results), [results]);
  const crosstalk = useMemo(() => findCrosstalkCandidates(results), [results]);
  const thresholds = effectiveThresholds({ ...settings, noiseDb });

  return <section className="panel" aria-labelledby="utterance-title">
    <h2 id="utterance-title">4. 話者割り当て・発話検出・ローカル文字起こし</h2>
    <p>一度開始すれば、左右それぞれの発話を自動で区切ります。Spaceキーの操作は不要です。ローカルWhisperで文字起こしを試し、結果を見ながら音量を調整できます。DB保存は行いません。</p>
    <div className="transcription-results" id="stereo-transcription">
      <p>文字起こし＝話した内容を文章にして表示する機能です。マイクを接続したら、下のボタンで開始できます。</p>
      <div className="controls"><button className="primary" disabled={!info || locked || checking} onClick={beginTranscription}>文字起こしを開始</button>
        <a href="#transcription-settings">音量・検出感度を調整する</a></div>
      <p role="status">認識サービス：{health} ／ 処理待ち：{pending} 件</p>
      {!info && <p role="status">先に「1. 入力を接続する」でステレオ入力を接続してください。</p>}
      <p role="status">{preparing ? '左右別の音声補正を準備中…' : stopping ? '残りの音声を補正して確定中…' : checking ? '文字起こしの準備中…' : detecting && transcribe ? '文字起こし中：話し終えた後に文章が表示されます。' : detecting ? '現在は音声のみを検出中です。停止後に「文字起こしを開始」を押してください。' : '文字起こしは停止中です。「文字起こしを開始」を押して話してください。'}</p>
      <p className="subtle">起動確認と文字起こしの有効化をまとめて行います。新しく開始すると前の検証結果を破棄します。</p>
    <h3>文字起こし結果（累計 {total} 件・最新 {MAX_RESULTS} 件まで）</h3>
    <p className="subtle">開始時刻順に表示します。片方が長く話している場合、確定後に前の位置へ追加されます。検出を新たに開始すると前の発話WAVは破棄されます。ページを離れると消え、保存リンクを押した場合だけPCへ保存します。</p>
    {groups.length > 0 && <div className="conversation-text" aria-label="発話ごとにまとめた文章">
      <h3>発話ごとにまとめた文章</h3>
      {groups.map(group => <article key={group.id}><strong>{SPEAKER_LABELS[group.speaker]}（{group.channel === 'left' ? 'L' : 'R'}）</strong>
        <p>{group.text || (group.pending ? '文字起こし中…' : 'この発話の認識結果はありません。')}</p>
        <small>{group.ids.some(id => crosstalk.has(id)) ? "回り込みの候補を含みます ／ " : ""}{group.count}区間{group.pending ? ` ／ ${group.pending}区間を認識中` : ''}{group.errors ? ` ／ ${group.errors}区間で認識失敗` : ''}</small>
      </article>)}
      <p className="subtle">保持中の最新30区間について、長時間分割された同じ発話の認識結果を一つの文章へ順に追記します。異なる話者・別の発話は結合しません。音声が混ざった場合の回り込みは自動削除せず、下の個別結果で確認します。</p>
    </div>}
    {results.length > 0 && <h3>区間ごとの音声・認識設定・比較</h3>}
    <ol className="utterance-list">{results.map(item => <li key={item.id}>
      <strong>{SPEAKER_LABELS[item.speaker]}（{item.channel === 'left' ? 'L' : 'R'}）</strong>
      <span> 発話 {(item.speechStartedAtMs / 1000).toFixed(2)}–{(item.speechEndedAtMs / 1000).toFixed(2)} 秒 ／ {reasons[item.reason]}</span>
      <p className="subtle">録音 {(item.startedAtMs / 1000).toFixed(2)}–{(item.endedAtMs / 1000).toFixed(2)} 秒 · 音量補正 {item.gainDb > 0 ? "+" : ""}{item.gainDb} dB · ID: {item.id}</p>
      {Number.isFinite(item.inputRms) && <p className="subtle">補正前の録音RMS：{decibels(item.inputRms).toFixed(1)} dBFS</p>}
      {crosstalk.has(item.id) && <p className="notice">回り込みの候補：反対側と発話時刻・認識文が近く、入力は約{crosstalk.get(item.id)!.levelDifferenceDb.toFixed(1)}dB小さくなっています。同時発話の可能性もあるため、削除せず残しています。</p>}
      {Number.isFinite(item.processedRms) && <p className="subtle">認識用WAVのRMS：{decibels(item.processedRms).toFixed(1)} dBFS{item.rawAudio ? "（左右別の音声補正あり）" : "（左右別の音声補正なし）"}</p>}
      {item.clippedRatio > 0 && <p className="error">音量補正後に音割れ（{(item.clippedRatio * 100).toFixed(1)}%）。補正を下げ、次の発話で確認してください。</p>}
      {item.previousTranscript && <p className="previous-transcript">比較前（{profileLabel(item.previousTranscript.profile)}）：{item.previousTranscript.text || transcriptLabel(item.previousTranscript)} ／ 音声：{item.previousTranscript.variant === "enhanced" ? "補正後" : "原音"}</p>}
      {item.transcript && <div className="transcript" role="status"><p>{transcriptLabel(item.transcript)}</p><p className="subtle">認識設定：{profileLabel(item.transcript.profile)} ／ 音声：{item.transcript.variant === "enhanced" ? "補正後" : "原音"}</p>
        {item.transcript.processingMs !== undefined && <p className="subtle">認識処理 {(item.transcript.processingMs / 1000).toFixed(2)}秒 ／ 待ち時間込み {((item.transcript.elapsedMs ?? 0) / 1000).toFixed(2)}秒 ／ 試行 {item.transcript.attempts}回{item.transcript.model ? ` ／ ${item.transcript.model}` : ""}</p>}
        {item.transcript.status === "error" && <button onClick={() => queue.current?.enqueue({ id: item.id, speaker: item.speaker, audio: item.transcript?.variant === "original" ? item.rawAudio ?? item.audio : item.audio, variant: item.transcript?.variant, profile: item.transcript?.profile })}>この発話を再試行</button>}
      </div>}
      {!item.transcript && <p className="transcript">この発話は音声のみの検証です。文章にする場合は、検出を停止して「文字起こしを開始」から話してください。</p>}
      <button disabled={locked || !whisperReady || item.transcript?.status === 'processing' || item.transcript?.status === 'queued'} onClick={() => recognizeAgain(item)}>この音声を選択中の設定で再認識</button>
      {item.rawAudio && <button disabled={locked || !whisperReady || item.transcript?.status === 'processing' || item.transcript?.status === 'queued'} onClick={() => recognizeAgain(item, true)}>同じ区間の原音で再認識</button>}
      {item.rawUrl && <div><p>原音（補正前・比較用）</p><audio controls src={item.rawUrl} aria-label={`${item.channel}の補正前音声`} /></div>}
      {item.rawUrl && <p>補正後（認識に使用）</p>}
      <audio controls src={item.url} aria-label={`${SPEAKER_LABELS[item.speaker]} ${item.channel} ${(item.startedAtMs / 1000).toFixed(2)}秒からの発話`} />
      <a href={item.url} download={`utterance-${item.channel}-${item.speaker}-${item.id}.wav`}>発話WAVを保存</a>
    </li>)}</ol>
      {!results.length && <div className="transcription-empty" role="status">{detecting && transcribe ? 'ここに本人・介護者それぞれの発言が表示されます。短く話してから、少し待ってください。' : 'まだ文字起こし結果はありません。開始すると、ここに話した内容が表示されます。'}</div>}
    </div>
    <div className="enhancement-controls"><h3>左右別のノイズ抑制・自動音量調整</h3>
      <fieldset disabled={locked}><legend>左右それぞれ独立して処理</legend>
        <label><input type="checkbox" checked={enhancement.noiseSuppression} onChange={event => { setEnhancement(previous => ({ ...previous, noiseSuppression: event.target.checked })); setNoiseDb(undefined); }} />ノイズ抑制（RNNoise）</label>
        <label><input type="checkbox" checked={enhancement.autoGain} onChange={event => { setEnhancement(previous => ({ ...previous, autoGain: event.target.checked })); setNoiseDb(undefined); }} />自動音量調整</label>
        <div className="controls"><label>ノイズ抑制の強さ<select value={enhancement.strength} onChange={event => { setEnhancement(previous => ({ ...previous, strength: Number(event.target.value) })); setNoiseDb(undefined); }}>
          <option value={.5}>弱め（小声優先）</option><option value={.7}>標準</option><option value={.9}>強め</option></select></label>
          {(['left', 'right'] as const).map(channel => <label key={channel}>{channel === 'left' ? 'L' : 'R'}・{SPEAKER_LABELS[mapping[channel]]}の自動増幅上限<select value={enhancement.maxGainDbByChannel?.[channel] ?? enhancement.maxGainDb} onChange={event => { setEnhancement(previous => ({ ...previous, maxGainDbByChannel: { left: previous.maxGainDbByChannel?.left ?? previous.maxGainDb, right: previous.maxGainDbByChannel?.right ?? previous.maxGainDb, [channel]: Number(event.target.value) } })); setNoiseDb(undefined); }}>
            <option value={0}>増幅しない（0 dB）</option><option value={6}>+6 dB</option><option value={12}>+12 dB</option><option value={18}>+18 dB</option><option value={24}>+24 dB</option></select></label>)}</div>
      </fieldset>
      <p className="subtle">ノイズ抑制・音量調整・発話検出をL/R別々に行います。同時発話で小さい側を捨てません。上の波形は原音、ここは補正後の音量です。環境音測定も使用中の補正設定で行います。</p>
      <div className="channels">{(['left', 'right'] as const).map(channel => <div key={channel}><strong>{channel === 'left' ? 'L' : 'R'}・{SPEAKER_LABELS[mapping[channel]]}</strong>
        {processingLevels ? <><meter min={-96} max={0} value={decibels(processingLevels[channel].outputRms)} aria-label={`${channel}補正後の音量`} />
          <p className="numbers">原音 {decibels(processingLevels[channel].inputRms).toFixed(1)} → 補正後 {decibels(processingLevels[channel].outputRms).toFixed(1)} dBFS ／ 自動補正 {processingLevels[channel].gainDb.toFixed(1)} dB</p>
          {processingLevels[channel].peak >= .99 && <p className="error">補正音が上限に近づいています。</p>}</> : <p className="subtle">検出・環境音測定を開始すると表示します。</p>}
      </div>)}</div>
      <p className="subtle">原音と補正後のWAVを同じ区間で残します。検出を停止した後に聞き比べ、同じ認識設定で原音も再認識できます。相手だけが話すときに余計な文章が出る場合は、拾っている側の自動増幅上限を下げ、発話検出の開始閾値を少し上げます。その後、本人の小声と同時発話も確認してください。声の回り込みも人声なので、ノイズ抑制だけでの除去は保証できません。</p>
    </div>
    <div className="controls"><p>L：{SPEAKER_LABELS[mapping.left]} ／ R：{SPEAKER_LABELS[mapping.right]}</p>
      <button disabled={locked} onClick={() => setMapping(previous => swapChannelMapping(previous))}>本人・介護者の左右を入れ替え</button></div>
    <fieldset id="transcription-settings" disabled={locked} className="detection-settings"><legend>回り込みと小声に合わせた調整</legend>
      <div className="channels">{(['left', 'right'] as const).map(channel => <div key={channel}>
        <label>{channel === 'left' ? 'L' : 'R'}・{SPEAKER_LABELS[mapping[channel]]}の開始閾値：{settings.thresholdDb[channel]} dBFS
          <input type="range" min={-70} max={-20} step={1} value={settings.thresholdDb[channel]}
            onChange={event => setSettings(previous => ({ ...previous, thresholdDb: { ...previous.thresholdDb, [channel]: Number(event.target.value) } }))} /></label>
        <p className="subtle">環境音：{noiseDb ? `${noiseDb[channel].toFixed(1)} dBFS` : '未測定'} ／ 実効開始閾値：{thresholds[channel].toFixed(1)} dBFS</p>
      </div>)}</div>
      <div className="controls"><label>環境音からの余裕：{settings.noiseMarginDb} dB<input type="range" min={3} max={18} value={settings.noiseMarginDb}
        onChange={event => setSettings(previous => ({ ...previous, noiseMarginDb: Number(event.target.value) }))} /></label>
        <label>発話終了までの無音<select value={settings.silenceMs} onChange={event => setSettings(previous => ({ ...previous, silenceMs: Number(event.target.value) }))}>
          <option value={400}>400 ms</option><option value={600}>600 ms</option><option value={900}>900 ms</option><option value={1200}>1200 ms</option><option value={1600}>1600 ms（文章向け）</option><option value={2000}>2000 ms</option><option value={3000}>3000 ms（ゆっくり話す）</option></select></label>
        <label>長い発話の分割<select value={settings.maxDurationMs} onChange={event => setSettings(previous => ({ ...previous, maxDurationMs: Number(event.target.value) }))}>
          <option value={5000}>5秒</option><option value={15000}>15秒</option><option value={30000}>30秒</option></select></label>
        <button disabled={!info} onClick={beginCalibration}>環境音を2秒測定</button>
        <button disabled={!noiseDb} onClick={() => setNoiseDb(undefined)}>環境音の測定をリセット</button>
      </div>
    </fieldset>
    <p className="subtle">開始閾値を上げる（−48 → −42）と小さな混入を拾いにくくなり、下げる（−48 → −54）と小声を拾いやすくなります。まずマイクを口元に近づけ、ゲインを調整して、回り込みと本人の小声に音量差を作ってください。環境音の測定は無言で行います。</p>
    <p className="subtle">左右の音量比較で片方を除外しないため、同時発話は両方を保持します。回り込みと小声の音量が重なる場合、閾値だけでは区別できません。静かな発話が録音に残るか必ず聞き比べてください。</p>
    <div className="gain-controls"><h3>追加の音量補正（次の発話から反映）</h3>
      <div className="channels">{(['left', 'right'] as const).map(channel => <label key={channel}>
        {channel === 'left' ? 'L' : 'R'}・{SPEAKER_LABELS[mapping[channel]]}の音量補正：{gainDb[channel] > 0 ? '+' : ''}{gainDb[channel]} dB
        <input type="range" min={-12} max={24} step={1} value={gainDb[channel]}
          onChange={event => { const next = { ...gainRef.current, [channel]: Number(event.target.value) }; gainRef.current = next; setGainDb(next); }} />
      </label>)}</div>
      <p className="subtle">検出中も変更できます。進行中の発話とその長時間分割には同じ補正を保ち、次の発話からWAVと文字起こしに反映します。左右別の音声補正を有効にすると、発話検出にも補正後の音声を使います。この追加補正は発話検出後に反映します。マイク本体のゲインは機器側で調整してください。ソフトウェア補正では、すでに割れた音は修復できません。</p>
    </div>
    <div className="whisper-controls"><h3>ローカルWhisper</h3>
      <label>認識方法<select value={recognitionProfile} disabled={locked} onChange={event => setRecognitionProfile(event.target.value as StereoRecognitionProfile)}>
        <option value="default">標準（スマホと同じ認識設定）</option><option value="stereo-context">比較用：文章優先（発話をまとめて認識）</option>
      </select></label>
      <p className="subtle">初期値はスマホと同じ認識設定です。比較用の文章優先は、短い無音で音声を再分割せず、受け取った発話全体を認識します。処理時間は長くなる場合があります。検出を停止して設定を変え、上の「この音声を選択中の設定で再認識」で同じ録音を比較できます。音量補正は録音時のままです。</p>
      <p role="status">状態：{health} ／ 処理待ち：{pending} 件（処理中を含む・上限8件）</p>
      <div className="controls"><button disabled={checking} onClick={checkWhisper}>ローカルWhisperの起動確認</button>
        <label><input type="checkbox" checked={transcribe} disabled={locked} onChange={event => setTranscribe(event.target.checked)} />自動で文字起こしする</label></div>
      <p className="subtle">音声はこのアプリが動くPCのローカルWhisperで認識します。PCで npm run mic:local を起動してください。クラウド認識への切り替えはありません。文字起こしを有効にする場合は、起動確認後に検出を開始します。</p>
    </div>
    <div className="controls"><button className="primary" disabled={!info || locked || checking || (transcribe && !whisperReady)} onClick={() => start()}>自動発話検出を開始</button>
      <button disabled={!locked || stopping} onClick={() => stop()}>検出を停止・残りを確定</button>
      <button disabled={locked || !results.length} onClick={clearResults}>発話WAVをすべて破棄</button></div>
    <p role="status">{preparing ? '音声補正を準備中' : stopping ? '残りの補正音声を確定中' : calibrating ? '環境音を測定中（2秒）' : detecting ? `自動検出中 — L：${activity.left ? '発話中' : '待機'} ／ R：${activity.right ? '発話中' : '待機'}` : '自動検出は停止中'}</p>
    {notice && <p className="notice" role="status">{notice}</p>}
    <p className="subtle">発話前約250msを保持し、60msの開始確認・100ms以上の有声音で短い音を除外します。開始後は閾値を4dB下げて語尾を保持します。録音は16kHz・モノラルPCM16 WAVです。時刻は検出開始後の共通音声クロックで、録音区間にはプリロールと末尾の無音も含みます。</p>
    <p className="subtle">確認手順：一人ずつ普通の声 → 小声 → 短い相づち → 声量の違う同時発話 → 長い発話 → 無音。本人の小声を残したまま、相手だけが話すときの誤検出を減らせる設定を探してください。再生時は入力を切断してください。</p>
  </section>;
});

function transcriptLabel(result: StereoTranscript) {
  if (result.status === 'done') return result.text;
  if (result.status === 'skipped') return '認識対象の音声を確認できませんでした（無音・短い発話・認識フィルター等）。';
  if (result.status === 'error') return `文字起こし失敗：${result.error}`;
  if (result.status === 'processing') return `文字起こし中（試行${result.attempts}回目）…`;
  return result.error || '文字起こし待ち…';
}

function profileLabel(profile?: StereoRecognitionProfile) { return profile === 'stereo-context' ? '文章優先' : '標準（スマホと同じ）'; }

function releaseAudio(item: SavedUtterance) { URL.revokeObjectURL(item.url); if (item.rawUrl) URL.revokeObjectURL(item.rawUrl); }
