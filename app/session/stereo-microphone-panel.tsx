'use client';
import { useLocalizedUi } from "./localized-ui";


import { useEffect, useState } from 'react';
import { listAudioInputs, requestInputPermission, type CaptureInfo } from '../../lib/client/stereo-mic/capture';
import { decibels } from '../../lib/client/stereo-mic/diagnostics';
import { SPEAKER_LABELS, swapChannelMapping } from '../../lib/client/stereo-mic/channel-mapping';
import type { SessionStereoSettings } from '../../lib/client/stereo-mic/session-input';

export function StereoMicrophonePanel(props: {
  settings: SessionStereoSettings; onSettings: (next: SessionStereoSettings) => void;
  deviceId: string; onDevice: (id: string) => void; info: CaptureInfo | null;
  listening: boolean; paused: boolean; busy: boolean; pending: number; error: string;
  meter: Record<'left' | 'right', number>; connecting?: boolean; onConnect: () => void;
  onPause: () => void; onResume: () => void; onRetry: () => void;
}) {
  const ui = useLocalizedUi();
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceError, setDeviceError] = useState('');
  const [loading, setLoading] = useState(false);
  const locked = props.busy || props.listening || props.pending > 0;
  // A stale listening flag or unrelated session work must not strand a disconnected mic.
  const connectionLocked = Boolean(props.connecting) || props.pending > 0 || (Boolean(props.info) && (props.busy || props.listening));
  useEffect(() => {
    let active = true;
    const refresh = () => { void listAudioInputs().then(items => { if (active) setDevices(items); }).catch(() => {}); };
    refresh(); navigator.mediaDevices?.addEventListener('devicechange', refresh);
    return () => { active = false; navigator.mediaDevices?.removeEventListener('devicechange', refresh); };
  }, []);
  async function refresh() {
    setLoading(true); setDeviceError('');
    try { await requestInputPermission(); setDevices(await listAudioInputs()); }
    catch { setDeviceError('マイクの使用許可と接続を確認してください。'); }
    finally { setLoading(false); }
  }
  return ui(<aside className="space-y-3 rounded-md border border-emerald-200 bg-white p-3 text-[12px] font-bold text-stone-700" aria-label="外部ステレオマイク設定">
    <details className="group">
    <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-black text-emerald-800">
      <span>外部ステレオマイク</span>
      <span className="text-[11px]">{props.error ? '要確認' : props.connecting ? '接続中' : props.info ? '接続済み' : '未接続'} <span className="inline-block transition group-open:rotate-180">▼</span></span>
    </summary>
    <div className="space-y-3 pt-3">
    <p>「対話を開始」を押すと、左右それぞれの文字起こしが始まります。読み上げ中は入力を止めます。</p>
    <label className="block">入力デバイス<select aria-label="ステレオ入力デバイス" className="mt-1 w-full rounded border p-2" value={props.deviceId} disabled={connectionLocked || loading} onChange={event => props.onDevice(event.target.value)}>
      <option value="">OSの既定の入力</option>{devices.map((device, index) => <option data-preserve-language={Boolean(device.label)} key={device.deviceId || index} value={device.deviceId}>{device.label || `入力 ${index + 1}`}</option>)}
    </select></label>
    <div className="flex flex-wrap gap-2">
      <button type="button" disabled={connectionLocked || loading} onClick={() => void refresh()} className="rounded border px-3 py-2 disabled:opacity-40">マイク一覧を更新</button>
      <button type="button" disabled={connectionLocked || loading} onClick={props.onConnect} className="rounded border px-3 py-2 disabled:opacity-40">入力を確認・再接続</button>
      {props.listening ? <button type="button" disabled={props.busy} onClick={props.onPause} className="rounded border px-3 py-2">入力を一時停止</button> : props.paused && props.info ? <button type="button" disabled={props.busy || Boolean(props.error)} onClick={props.onResume} className="rounded border px-3 py-2 disabled:opacity-40">入力を再開</button> : null}
    </div>
    <p role="status">{props.connecting ? 'マイクを接続しています' : !props.info ? '未接続' : props.busy ? '音声処理の完了を待っています' : props.listening ? '左右を自動で文字起こし中' : props.paused ? '文字起こしを一時停止中' : '接続済み・「対話を開始」で文字起こし'} ／ 未処理 {props.pending}件</p>
    {props.info ? <p>{props.info.label} ／ {props.info.trackChannels} ch・{props.info.sampleRate} Hz</p> : null}
    {props.error || deviceError ? <div role="alert" className="rounded bg-red-50 p-2 text-red-800"><p>{props.error || deviceError}</p>{props.pending > 0 ? <button type="button" onClick={props.onRetry} disabled={props.busy} className="mt-2 rounded border px-2 py-1">未処理の音声を再試行</button> : null}</div> : null}
    <p>L：{SPEAKER_LABELS[props.settings.mapping.left]} ／ R：{SPEAKER_LABELS[props.settings.mapping.right]}</p>
    <button type="button" disabled={locked} onClick={() => props.onSettings({ ...props.settings, mapping: swapChannelMapping(props.settings.mapping) })} className="rounded border px-3 py-2 disabled:opacity-40">本人・介護者の左右を入れ替え</button>
    {(['left', 'right'] as const).map(channel => <div key={channel} className="space-y-1 border-t pt-2">
      <p>{channel === 'left' ? 'L' : 'R'}・{SPEAKER_LABELS[props.settings.mapping[channel]]}：原音 {decibels(props.meter[channel]).toFixed(1)} dBFS</p>
      <meter className="w-full" min={-96} max={0} value={decibels(props.meter[channel])} aria-label={`${channel}原音の音量`} />
      <label className="block">開始閾値：{props.settings.detection.thresholdDb[channel]} dBFS<input type="range" min={-66} max={-24} step={1} value={props.settings.detection.thresholdDb[channel]} disabled={locked} aria-label={`${channel}開始閾値`} className="w-full" onChange={event => props.onSettings({ ...props.settings, detection: { ...props.settings.detection, noiseDb: undefined, thresholdDb: { ...props.settings.detection.thresholdDb, [channel]: Number(event.target.value) } } })} /></label>
      <label>自動増幅上限<select aria-label={`${channel}自動増幅上限`} disabled={locked} value={props.settings.enhancement.maxGainDbByChannel?.[channel] ?? 18} className="ml-2 rounded border p-1" onChange={event => props.onSettings({ ...props.settings, enhancement: { ...props.settings.enhancement, maxGainDbByChannel: { left: 18, right: 18, ...props.settings.enhancement.maxGainDbByChannel, [channel]: Number(event.target.value) } } })}>{[0, 6, 12, 18, 24].map(db => <option key={db} value={db}>{db === 0 ? '増幅しない' : `+${db} dB`}</option>)}</select></label>
    </div>)}
    <details><summary className="cursor-pointer">ノイズ抑制・文章の区切り</summary><div className="space-y-2 pt-2">
      <label className="block"><input type="checkbox" disabled={locked} checked={props.settings.enhancement.noiseSuppression} onChange={event => props.onSettings({ ...props.settings, enhancement: { ...props.settings.enhancement, noiseSuppression: event.target.checked } })} /> ノイズ抑制</label>
      <label className="block"><input type="checkbox" disabled={locked} checked={props.settings.enhancement.autoGain} onChange={event => props.onSettings({ ...props.settings, enhancement: { ...props.settings.enhancement, autoGain: event.target.checked } })} /> 自動音量調整</label>
      <label className="block">抑制の強さ<select disabled={locked} value={props.settings.enhancement.strength} className="ml-2 rounded border p-1" onChange={event => props.onSettings({ ...props.settings, enhancement: { ...props.settings.enhancement, strength: Number(event.target.value) } })}><option value={.5}>弱め（小声優先）</option><option value={.7}>標準</option><option value={.9}>強め</option></select></label>
      <label className="block">発話終了までの無音<select disabled={locked} value={props.settings.detection.silenceMs} className="ml-2 rounded border p-1" onChange={event => props.onSettings({ ...props.settings, detection: { ...props.settings.detection, silenceMs: Number(event.target.value) } })}>{[900, 1600, 2000, 3000].map(ms => <option key={ms} value={ms}>{ms / 1000}秒</option>)}</select></label>
    </div></details>
    <p className="text-stone-500">調整は入力を一時停止して行います。回り込みが文章になる場合は、その側の増幅上限を下げ、開始閾値を少し上げてください。調整後は本人の小声・同時発話も確認してください。</p>
    <a href="/stereo-mic-test" target="_blank" rel="noreferrer" className="inline-block underline">原音・補正音を検証する</a>
    </div>
    </details>
  </aside>);
}
