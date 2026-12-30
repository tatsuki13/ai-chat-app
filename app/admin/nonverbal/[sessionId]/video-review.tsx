"use client";
import { useEffect, useRef, useState } from "react";
import { nonverbalRequest } from "../../../../lib/client/nonverbal/session-recorder";
import { videoClip, type VideoMetadata } from "../../../../lib/nonverbal/video";
import type { Selection } from "./timeline";
const states: Record<string, string> = { recording: "録画中・未確定", completed: "保存完了", interrupted: "中断", failed: "保存失敗" };
export function VideoReview({ sessionId, selection, refreshKey }: { sessionId: string; selection: Selection | null; refreshKey: unknown }) {
  const [videos, setVideos] = useState<VideoMetadata[]>([]), [runId, setRunId] = useState("");
  const [error, setError] = useState(""), [loading, setLoading] = useState(true), [rate, setRate] = useState(1);
  const [clipMode, setClipMode] = useState(true), [mediaTime, setMediaTime] = useState(0);
  const [adjustment, setAdjustment] = useState(0);
  const player = useRef<HTMLVideoElement>(null);
  const nod = selection?.type === "event" && (selection.value.eventType === "nod" || selection.value.sourceEventId) ? selection.value : null;
  const video = videos.find(value => value.runId === runId);
  const playable = video && ["completed", "interrupted"].includes(video.status) && video.tEndMs !== null && video.byteLength > 0;
  const clip = video && nod?.runId === runId ? videoClip(video, nod.tStartMs, nod.tEndMs) : null;
  const clipStart = clip ? Math.max(0, clip.start + adjustment) : 0;
  const clipEnd = clip && video ? Math.min((video.tEndMs! - video.tStartMs) / 1000, clip.end + adjustment) : 0;
  useEffect(() => {
    let active = true; setLoading(true); setError("");
    void nonverbalRequest(`sessions/${encodeURIComponent(sessionId)}/videos`).then(result => {
      if (!active) return;
      setVideos(result.videos); setRunId(previous => previous || result.videos.find((value: VideoMetadata) => ["completed", "interrupted"].includes(value.status) && value.tEndMs !== null)?.runId || result.videos[0]?.runId || "");
    }).catch(error => { if (active) setError(error instanceof Error ? error.message : "録画一覧を取得できません。"); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [sessionId, refreshKey]);
  useEffect(() => { if (nod) { setRunId(nod.runId); setClipMode(true); } }, [selection]);
  useEffect(() => { setAdjustment(0); setError(""); }, [runId]);
  function seek(start = clipMode && clip ? clipStart : 0) {
    const element = player.current; if (!element) return;
    element.pause(); element.playbackRate = rate;
    if (element.readyState >= 1) {
      try { element.currentTime = Math.max(0, Math.min(start, Number.isFinite(element.duration) ? element.duration : start)); }
      catch { setError("映像の時刻へ移動できません。録画を再読み込みしてください。"); }
    }
  }
  useEffect(() => { if (clipMode) seek(); }, [runId, selection, clipMode, adjustment, playable]);
  useEffect(() => { if (player.current) player.current.playbackRate = rate; }, [rate]);
  async function replay() {
    seek();
    try { await player.current?.play(); } catch { setError("再生できません。動画の再生ボタンを押してください。"); }
  }
  return <section className="nv-analysis-card" aria-label="録画映像の確認">
    <div className="nv-analysis-card-heading"><h2>録画映像でうなずきを確認</h2>{videos.length > 0 && <label>計測ラン<select value={runId} onChange={event => { setRunId(event.target.value); setClipMode(false); }}>{!video && runId && <option value={runId}>選択したうなずきの録画なし</option>}{videos.map(value => <option key={value.runId} value={value.runId}>{(value.tStartMs / 1000).toFixed(1)}秒〜 ／ {states[value.status]} ／ {value.runId.slice(0, 8)}</option>)}</select></label>}</div>
    {loading && <p>録画一覧を読み込み中…</p>}{error && <p role="alert" className="nv-analysis-error">{error}</p>}
    {!loading && !videos.length && !error && <p>このセッションの録画はありません。カメラ画面で「映像もローカル保存」を選択して計測してください。</p>}
    {nod && !video && !loading && <p>選択したうなずきの計測ランには録画がありません。</p>}
    {video && !playable && <p>この録画は未確定、または保存に失敗しています。保存完了後に再読込してください。異常終了した録画は再生できない場合があります。</p>}
    {playable && <>
      <div className="nv-video-review"><video key={runId} ref={player} src={`/api/nonverbal/runs/${encodeURIComponent(runId)}/video`} controls muted playsInline preload="auto" aria-label="保存したカメラ映像（音声なし）"
        onLoadedMetadata={() => seek()} onError={() => setError("録画映像を読み込めません。ファイル・研究者ログイン・ブラウザの対応形式を確認してください。")}
        onTimeUpdate={event => { const element = event.currentTarget; setMediaTime(element.currentTime); if (clipMode && clip && element.currentTime >= clipEnd) element.pause(); }} />
        <div><p>セッション時刻：{((video.tStartMs + mediaTime * 1000) / 1000).toFixed(2)}秒</p>
          <p>録画範囲：{(video.tStartMs / 1000).toFixed(2)}〜{(video.tEndMs! / 1000).toFixed(2)}秒</p>
          <label>映像の位置（秒）<input className="nv-video-position" type="range" min={0} max={(video.tEndMs! - video.tStartMs) / 1000} step={0.1} value={mediaTime} onChange={event => { setClipMode(false); const position = Number(event.target.value); seek(position); setMediaTime(position); }} /></label>
          {nod && !clip && <p>選択したうなずきは、この録画の範囲外です。</p>}
          {clip && <p>選択したうなずきの前後3秒を確認できます。</p>}
          <div className="nv-analysis-fields"><label>再生速度<select value={rate} onChange={event => setRate(Number(event.target.value))}><option value={0.25}>0.25倍</option><option value={0.5}>0.5倍</option><option value={1}>1倍</option></select></label>
            <button onClick={() => void replay()}>{clipMode && clip ? "前後の映像を再生" : "先頭から再生"}</button>
            {clip && <button onClick={() => { player.current?.pause(); setClipMode(previous => !previous); }}>{clipMode ? "録画全体を自由に確認" : "うなずきの前後に戻る"}</button>}</div>
          {video.status === "interrupted" && <p className="nv-analysis-warning">中断して終了した録画です。</p>}
          <p className="nv-analysis-note">映像と検出時刻は録画開始を基準に合わせた概算です。フレーム単位の同期精度は未検証です。開始通知までの遅延：{video.startUncertaintyMs?.toFixed(0) ?? "不明"} ms。</p>
          {clip && <label>確認用の再生位置補正（秒）<input type="number" min={-10} max={10} step={0.1} value={adjustment} onChange={event => { const value = Number(event.target.value); if (Number.isFinite(value)) setAdjustment(Math.max(-10, Math.min(10, value))); }} /><span className="nv-analysis-note">正の値は映像の後方へ移動します。元の検出時刻や注釈は変更しません。</span></label>}
        </div></div>
    </>}
  </section>;
}
