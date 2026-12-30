"use client";
import { useLocalizedUi } from "./../session/localized-ui";

import { useEffect, useRef, useState } from "react";
import { NonverbalCapture, type CameraMetrics } from "../../lib/client/nonverbal/capture";
import { SeatTracker } from "../../lib/nonverbal/tracking";
import type { Face, Observation } from "../../lib/nonverbal/types";
import { FaceOverlays } from "./face-overlays";
import { DEFAULT_NOD_PARAMETERS, resolveNodParameters } from "../../lib/nonverbal/nod-detector";
import { NodTrial, type NodTrialSnapshot } from "../../lib/nonverbal/nod-trial";
import { NodPanel, nodDraft } from "./nod-panel";
import { SessionRecorder, type SaveState } from "../../lib/client/nonverbal/session-recorder";
import { CameraVideoRecorder, type VideoSaveState } from "../../lib/client/nonverbal/video-recorder";
import { registerNonverbalStop, subscribeNonverbalSignals, type SessionSignal } from "../../lib/client/nonverbal/session-signals";
import "./nonverbal-test.css";
const roleName = { elder: "親世代", caregiver: "子世代" };
const reasons: Record<string, string> = { confirm_roles: "役割の確認待ち", face_missing: "顔が見えていません（角度は欠測、左右の役割設定は保持）", reacquiring: "戻った顔の位置を確認中（角度は欠測）", tracking_lost: "追跡が途切れました。この役割は再確認が必要です", tracking_gap: "計測時刻が不正なため、このフレームは欠測です", role_ambiguous: "顔が中央・重なり・同じ側にあり、このフレームは欠測です", pose_unavailable: "頭部角度を取得できません", face_too_small: "顔が小さく映っています", frame_edge: "顔が画角の端にあります", large_rotation: "大きな横向き・傾きのため角度は欠測です（役割は保持）" };
const blank: Observation[] = ["elder", "caregiver"].map(role => ({ role: role as "elder" | "caregiver", face: null, valid: false, reason: "confirm_roles" }));
const number = (n: number | null | undefined, unit = "") => n == null ? "—" : `${n.toFixed(1)}${unit}`;
import type { NonverbalOperationalState } from "../../lib/client/nonverbal/session-status";
import { watchCameraPage } from "../../lib/client/nonverbal/camera-page";
export default function NonverbalTest({ authenticated: initial, boundSession, onAuthenticationChange, researcherView = false, onOperationalState }: { authenticated: boolean; researcherView?: boolean; onOperationalState?: (state: NonverbalOperationalState) => void; onAuthenticationChange?: (authenticated: boolean) => void; boundSession?: { id: string; dialogueStarted: boolean; ended: boolean } }) {
  const ui = useLocalizedUi();
  const [authenticated, setAuthenticated] = useState(initial), [key, setKey] = useState("");
  useEffect(() => { onAuthenticationChange?.(authenticated); }, [authenticated, onAuthenticationChange]);
  const [status, setStatus] = useState("停止中"), [error, setError] = useState("");
  const [running, setRunning] = useState(false), [starting, setStarting] = useState(false);
  const [frame, setFrame] = useState<{ faces: Face[]; observations: Observation[]; assigned: boolean }>({ faces: [], observations: blank, assigned: false });
  const { faces, observations, assigned } = frame;
  const [metrics, setMetrics] = useState<CameraMetrics | null>(null), [elderLeft, setElderLeft] = useState(true);
  const [parameters, setParameters] = useState(() => resolveNodParameters());
  const [draft, setDraft] = useState(() => nodDraft({ ...DEFAULT_NOD_PARAMETERS }));
  const [trial, setTrial] = useState<NodTrialSnapshot | null>(null);
  const nodTrial = useRef<NodTrial | null>(null);
  const [saveState, setSaveState] = useState<SaveState | null>(null);
  const [saveVideo, setSaveVideo] = useState(false), [videoState, setVideoState] = useState<VideoSaveState | null>(null);
  const videoRecorder = useRef<CameraVideoRecorder | null>(null);
  const videoSaveId = useRef<string | null>(null);
  const closingStorage = useRef<Promise<unknown>>(Promise.resolve());
  const [sessionId, setSessionId] = useState(boundSession?.id || "");
  const pendingSignals = useRef<SessionSignal[]>([]);
  const saveId = useRef<string | null>(null);
  const recorder = useRef<SessionRecorder | null>(null), connecting = useRef(false), storageGeneration = useRef(0);
  const metricsRef = useRef<CameraMetrics | null>(null);
  const operationalObserver = useRef(onOperationalState); operationalObserver.current = onOperationalState;
  useEffect(() => { if (boundSession) operationalObserver.current?.({ sessionId: boundSession.id, capture: starting ? "starting" : running ? "running" : "stopped", error: !!error }); }, [boundSession?.id, running, starting, error]);
  const saving = saveState?.status === "starting" || saveState?.status === "saving" || videoState?.status === "starting" || videoState?.status === "saving";
  function closeRecording(reason: "user_stop" | "session_end" | "page_hidden" | "camera_error" | "role_change" = "user_stop") {
    const recording = videoRecorder.current; videoRecorder.current = null;
    storageGeneration.current++; const current = recorder.current; recorder.current = null;
    if (recording || current) closingStorage.current = Promise.all([recording?.close(reason), current?.close(reason)]);
    return closingStorage.current;
  }
  async function startRecording() {
    if (connecting.current || recorder.current || !metricsRef.current || !tracker.current.assigned || !sessionId.trim()) return;
    connecting.current = true; pendingSignals.current = []; saveId.current = null; const attempt = ++storageGeneration.current;
    try {
      const next = await SessionRecorder.start({ sessionId: sessionId.trim(), elderOnLeft: elderLeft, parameters, metrics: metricsRef.current,
        notify: state => { if (attempt === storageGeneration.current || saveId.current === state.runId) { saveId.current = state.runId; setSaveState(state); operationalObserver.current?.({ sessionId: sessionId.trim(), save: state.status, error: state.status === "failed" }); } },
        fatal: message => { if (attempt === storageGeneration.current) { stop("非言語計測を停止しました", "camera_error"); setError(message); } },
      });
      if (attempt !== storageGeneration.current) { await next.close("user_stop"); return; }
      recorder.current = next;
      if (saveVideo) {
        try {
          const stream = capture.current?.getVideoStream();
          if (!stream) throw new Error("録画できるカメラ映像がありません。");
          videoSaveId.current = next.runId;
          videoRecorder.current = CameraVideoRecorder.start({ runId: next.runId, stream, time: at => next.time(at),
            notify: state => { if (videoSaveId.current === state.runId) setVideoState(state); } });
        } catch (error) {
          setVideoState({ runId: next.runId, status: "failed", bytes: 0, error: error instanceof Error ? error.message : "録画を開始できません。" });
        }
      }
      for (const signal of pendingSignals.current) next.recordEvent(signal.event, signal.capturedAt);
      pendingSignals.current = [];
    } catch (e) { setError(e instanceof Error ? e.message : "保存を開始できません。"); setSaveState(previous => previous ? { ...previous, status: "failed", error: "保存開始に失敗しました。" } : null); }
    finally { connecting.current = false; }
  }
  useEffect(() => {
    if (!boundSession) return;
    if (boundSession.ended) { stop("対話終了のため停止しました。", "session_end"); return; }
    if (boundSession.dialogueStarted && running && assigned && authenticated && !recorder.current && !connecting.current && !saveState) void startRecording();
  }, [boundSession?.dialogueStarted, boundSession?.ended, running, assigned, authenticated]);
  useEffect(() => {
    if (!sessionId) return;
    const unsubscribe = subscribeNonverbalSignals(signal => {
      if (signal.sessionId !== sessionId) return;
      if (recorder.current) recorder.current.recordEvent(signal.event, signal.capturedAt);
      else if (connecting.current && pendingSignals.current.length < 100) pendingSignals.current.push(signal);
    });
    const unregister = registerNonverbalStop(sessionId, () => stop("対話終了のため停止しました。", "session_end"));
    return () => { unsubscribe(); unregister(); };
  }, [sessionId]);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]), [deviceId, setDeviceId] = useState("");
  const [history, setHistory] = useState<{ t: number; elder: number | null; caregiver: number | null }[]>([]);
  const video = useRef<HTMLVideoElement>(null), capture = useRef<NonverbalCapture | null>(null), tracker = useRef(new SeatTracker());
  const latest = useRef({ faces: [] as Face[], at: 0 });
  const generation = useRef(0), historyStart = useRef(0);
  function endTrial() {
    if (nodTrial.current) { setTrial(nodTrial.current.finish()); nodTrial.current = null; }
  }
  function applyParameters() {
    if (running || starting) return;
    try {
      if (Object.values(draft).some(value => !value.trim())) throw new Error("空欄があります");
      const next = resolveNodParameters(Object.fromEntries(Object.entries(draft).map(([key, value]) => [key, Number(value)])));
      endTrial(); setParameters(next); setDraft(nodDraft(next)); setTrial(null); setHistory([]); setError("");
    } catch { setError("検出設定を適用できません。開始幅・復帰幅・基準安定幅は最小角度変化より小さくし、動作時間などの範囲を確認してください。"); }
  }
  function stop(message = "停止中", reason: "user_stop" | "session_end" | "page_hidden" | "camera_error" | "role_change" = "user_stop") {
    const closed = closeRecording(reason);
    generation.current++; capture.current?.stop(); capture.current = null; tracker.current.reset(); endTrial();
    latest.current = { faces: [], at: 0 }; setRunning(false); setStarting(false); setFrame({ faces: [], observations: blank, assigned: false }); setStatus(message);
    return closed;
  }
  useEffect(() => {
    const ownerWindow = video.current?.ownerDocument.defaultView ?? window;
    const warn = (event: BeforeUnloadEvent) => {
      if (videoRecorder.current || videoState?.status === "saving" || videoState?.status === "starting") { event.preventDefault(); event.returnValue = ""; }
    };
    ownerWindow.addEventListener("beforeunload", warn);
    return () => ownerWindow.removeEventListener("beforeunload", warn);
  }, [videoState?.status, researcherView]);
  useEffect(() => {
    const stopForPage = () => stop("画面を離れたため停止しました。再接続してください。", "page_hidden");
    const unwatch = watchCameraPage(video.current?.ownerDocument ?? document, stopForPage);
    const auth = setInterval(() => { void fetch("/api/researcher/session", { cache: "no-store" }).then(r => r.json()).then(data => {
      if (!data.authenticated) { stop("研究者認証の有効期限が切れました。"); setAuthenticated(false); }
    }).catch(() => stop("認証状態を確認できないため停止しました。")); }, 30000);
    return () => { generation.current++; closeRecording("page_hidden"); capture.current?.stop(); nodTrial.current?.finish(); nodTrial.current = null; clearInterval(auth); unwatch(); };
  }, [authenticated, researcherView]);
  async function login(event: React.FormEvent) {
    event.preventDefault(); setError("");
    try { const response = await fetch("/api/researcher/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key }) });
      const data = await response.json(); if (!response.ok) throw new Error(data.error); setKey(""); setAuthenticated(true); setStatus("停止中");
    } catch (e) { setError(e instanceof Error ? e.message : "認証できませんでした。"); }
  }
  async function start(modelOnly = false) {
    stop(); const attempt = generation.current; setError(""); setMetrics(null); setHistory([]); setTrial(null); setSaveState(null); setVideoState(null); videoSaveId.current = null; setStarting(true); setStatus(modelOnly ? "モデルを確認しています…" : "モデルの準備・カメラの接続中…");
    historyStart.current = 0;
    const controller = new NonverbalCapture({ onError: message => { stop("解析を停止しました", "camera_error"); setError(message); },
      onStage: stage => { if (attempt === generation.current) setStatus(stage === "model" ? "モデルを準備しています…" : stage === "permission" ? "カメラの許可・接続を待っています…" : "カメラ映像を準備しています…"); },
      onMetrics: value => { metricsRef.current = value; setMetrics(value); }, onFrame: frame => {
        if (attempt !== generation.current) return;
        if (!historyStart.current) historyStart.current = frame.capturedAt;
        latest.current = { faces: frame.faces, at: frame.capturedAt };
        const observed = tracker.current.update(frame.faces, frame.capturedAt);
        if (metricsRef.current) recorder.current?.push(frame.capturedAt, observed, metricsRef.current);
        if (nodTrial.current) {
          try { setTrial(nodTrial.current.push(frame.capturedAt, observed)); }
          catch { stop("検出を停止しました"); setError("うなずき検出の時刻に不整合がありました。カメラを再接続してください。"); return; }
        }
        setFrame({ faces: frame.faces, observations: observed, assigned: tracker.current.assigned });
        setStatus(!tracker.current.assigned ? "計測中・役割の確認が必要" : observed.every(o => o.valid) ? "計測中・役割確認済み" : "計測中・一部観測不能");
        const angle = (role: "elder" | "caregiver") => { const item = observed.find(o => o.role === role); return item?.valid ? item.face!.pose!.pitch * parameters.pitchDownSign : null; };
        setHistory(previous => [...previous, { t: frame.capturedAt - historyStart.current, elder: angle("elder"), caregiver: angle("caregiver") }].slice(-150));
      } });
    capture.current = controller;
    try {
      const auth = await fetch("/api/researcher/session", { cache: "no-store" }).then(response => response.json());
      if (attempt !== generation.current) return;
      if (!auth.authenticated) { setAuthenticated(false); throw new Error("研究者認証をやり直してください。"); }
      await controller.start(video.current!, deviceId || undefined, modelOnly);
      if (attempt !== generation.current) return;
      setStarting(false); setRunning(!modelOnly); setStatus(modelOnly ? "モデル動作確認済み（カメラ未使用）" : "計測中・役割を確認してください");
      if (!modelOnly) { const inputs = await navigator.mediaDevices.enumerateDevices(); if (attempt === generation.current) setDevices(inputs.filter(d => d.kind === "videoinput")); }
    } catch (e) { if (attempt === generation.current) { stop("接続できませんでした"); setError(e instanceof Error ? e.message : "カメラを開始できませんでした。"); } }
  }
  function confirmRoles() {
    closeRecording("role_change"); endTrial();
    if (performance.now() - latest.current.at > 500 || !tracker.current.confirm(latest.current.faces, elderLeft, latest.current.at)) { setError("左右の座席に二人の顔が十分な大きさで、重ならず映るようにしてください。"); return; }
    nodTrial.current = new NodTrial(crypto.randomUUID(), historyStart.current, parameters);
    setTrial(nodTrial.current.snapshot());
    setError(""); setStatus("計測中・役割確認済み"); setHistory([]);
  }
  const compact = !researcherView && !!boundSession?.dialogueStarted && assigned;
  const Root = boundSession ? "section" : "main";
  return ui(<Root className={`nv-page ${boundSession && !researcherView ? "nv-embedded" : ""} ${compact ? "nv-compact" : ""}`}>
    <header className="nv-header"><div><p className="nv-kicker">研究者向け · Phase 4</p><h1>カメラ・うなずき検出の確認</h1><p>座席固定で計測します。最初に左右と役割を設定してください。</p></div><span className={`nv-status ${running ? "active" : ""}`} role="status">{status}</span></header>
    <p className="nv-notice">角度と欠測理由をこのPCへ保存します。映像保存を選択すると、音声なしのカメラ映像もこのPCへ録画します。顔のランドマークは保存しません。角度から同意・理解・心理状態を判定しません。</p>
    {!authenticated ? <form onSubmit={login} className="nv-card nv-login"><h2>研究者の確認</h2><label>研究者キー（ログイン用パスワード）<input type="password" autoComplete="current-password" value={key} onChange={e => setKey(e.target.value)} required /></label><button type="submit">確認画面を開く</button><p>この画面を起動した研究者が設定したログイン用パスワードを入力してください。</p></form> : <>
      <section className="nv-toolbar nv-card" aria-label="カメラ操作">
        <label>カメラ<select value={deviceId} disabled={running || starting} onChange={e => setDeviceId(e.target.value)}><option value="">ブラウザの既定（内蔵カメラを確認）</option>{devices.map((d, i) => <option key={d.deviceId || i} value={d.deviceId}>{d.label || `カメラ ${i + 1}`}</option>)}</select></label>
        <button disabled={running || starting || saving} onClick={() => void start()}>カメラを開始</button><button className="secondary" disabled={!running && !starting} onClick={() => stop()}>停止</button><button className="secondary" disabled={running || starting || saving} onClick={() => void start(true)}>モデルのみ動作確認</button>
        <button className="secondary" disabled={saving} onClick={() => { void stop().then(() => fetch("/api/researcher/session", { method: "DELETE" })).finally(() => setAuthenticated(false)); }}>ログアウト</button>
      </section>
      <section className="nv-card nv-storage" aria-label="非言語データの保存">
        <h2>ローカルDB保存</h2>
        <label><input type="checkbox" checked={saveVideo} disabled={saving || saveState?.status === "recording"} onChange={event => { setSaveVideo(event.target.checked); setVideoState(null); }} />映像もローカル保存（音声なし）</label>
        <p className="nv-small">録画は非言語データの保存開始に合わせて開始します。終了時は映像の保存完了を待ってから画面を閉じてください。</p>
        {videoState && <p role="status">映像保存：{({ starting: "録画の保存準備中", recording: "録画中", saving: "映像を保存中（画面を閉じないでください）", saved: "映像の保存完了", interrupted: "中断した映像を保存済み", failed: "映像保存失敗・未保存データがあります" })[videoState.status]} · {(videoState.bytes / 1024 / 1024).toFixed(1)} MB</p>}
        {videoState?.error && <p role="alert">{videoState.error}</p>}
        {sessionId && <a href={`/nonverbal-data/${encodeURIComponent(sessionId)}`} target="_blank" rel="noopener noreferrer" className="nv-small">保存データと発話の時刻を確認</a>
        }{sessionId && <a href={`/admin/nonverbal/${encodeURIComponent(sessionId)}`} target="_blank" rel="noopener noreferrer" className="nv-small">　分析タイムラインを開く</a>}
        {!boundSession && <><label>保存先のセッションID<input value={sessionId} disabled={saveState?.status === "recording" || saving} onChange={e => setSessionId(e.target.value)} /></label>
        <button disabled={!running || !assigned || !sessionId.trim() || saving || saveState?.status === "recording"} onClick={() => { void startRecording(); }}>このセッションへ保存を開始</button></>}
        {boundSession && !boundSession.dialogueStarted && <p className="nv-small">カメラと役割を準備すると、対話開始に合わせて保存を開始します。</p>}
        <p role="status">{saveState ? ({ starting: "時計同期・保存準備中", recording: "ローカル保存中", saving: "終了データを保存中（画面を閉じないでください）", saved: "最終チャンク・再計算結果の保存完了", failed: "保存失敗・未保存データがあります" }[saveState.status]) : "未保存・画面内だけで確認中"}</p>
        {saveState && <p className="nv-small">保存確認済み：{saveState.acknowledgedSamples} サンプル ／ 待ち：{saveState.pendingBatches} 件 ／ ラン：{saveState.runId}</p>}
        <p className="nv-small">顔が見えない区間は角度nullと理由を記録します。約5秒ごとに保存し、停止時に残りを送信します。発話と同じセッション開始時刻が基準です。</p>
      </section>
      <div className="nv-grid" inert={compact}><section className="nv-card"><h2>カメラ映像 <span className="nv-small">左右反転なし</span></h2><div className="nv-preview"><video ref={video} muted playsInline autoPlay aria-label="カメラのプレビュー" />
        <div className="nv-seat left">画像左</div><div className="nv-seat right">画像右</div>
        <FaceOverlays faces={faces} observations={observations} />
        {!running && <div className="nv-placeholder">{starting ? "準備中…" : "カメラ停止中"}</div>}</div>
        <p className="nv-small">検出：{faces.length} / 2名。横向き中は角度を欠測にします。左右の役割設定は保持され、顔が戻ると時間制限なく再開します。座席を入れ替えた場合は設定し直してください。</p>
        <div className="nv-assignment"><label>座席の役割<select disabled={saveState?.status === "recording" || saving} value={elderLeft ? "left" : "right"} onChange={e => { setElderLeft(e.target.value === "left"); tracker.current.reset(); closeRecording("role_change"); endTrial(); setFrame(previous => ({ faces: previous.faces, observations: blank, assigned: false })); setHistory([]); }}><option value="left">画像左＝親世代 ／ 画像右＝子世代</option><option value="right">画像左＝子世代 ／ 画像右＝親世代</option></select></label><button disabled={!running || faces.length !== 2 || saving || saveState?.status === "recording"} onClick={confirmRoles}>二人の役割を確認</button></div>
        {running && !assigned && <p className="nv-warning">役割未確認です。二人が映っていることを確認し、上のボタンを押してください。</p>}
      </section>
      <section className="nv-side"><div className="nv-card"><h2>頭部角度</h2>{observations.map(o => <div className="nv-person" key={o.role}><h3>{roleName[o.role]} <span className={`nv-pill ${o.valid ? "ok" : ""}`}>{o.valid ? "観測可能" : "観測不能"}</span></h3><p className="nv-small">{o.reason ? reasons[o.reason] || o.reason : "設定済みの左右の座席で役割を判定中"}</p><dl className="nv-angles"><div><dt>Pitch</dt><dd>{number(o.valid ? o.face!.pose!.pitch * parameters.pitchDownSign : null, "°")}</dd></div><div><dt>Yaw</dt><dd>{number(o.valid ? o.face!.pose!.yaw : null, "°")}</dd></div><div><dt>Roll</dt><dd>{number(o.valid ? o.face!.pose!.roll : null, "°")}</dd></div></dl></div>)}
        <p className="nv-small">Pitch＝上下、Yaw＝左右、Roll＝傾き。表示Pitchは検出設定の符号を反映します。下を向いたときに増える向きか確認し、必要なら停止して検出設定で反転してください。</p></div>
        <div className="nv-card"><h2>計測状態</h2><dl className="nv-metrics"><dt>実解像度</dt><dd>{metrics ? `${metrics.width} × ${metrics.height}` : "—"}</dd><dt>実取得頻度</dt><dd>{number(metrics?.observedCaptureHz, " fps")}</dd><dt>カメラ設定fps</dt><dd>{number(metrics?.captureFps)}</dd><dt>実解析頻度 / 目標</dt><dd>{number(metrics?.analysisHz, " Hz")} / 10 Hz</dd><dt>推論 p50 / p95（直近600件）</dt><dd>{number(metrics?.inferenceP50)} / {number(metrics?.inferenceP95, " ms")}</dd><dt>起動後全体 p50 / p95 上限</dt><dd>{number(metrics?.inferenceDistribution?.p50UpperMs)} / {number(metrics?.inferenceDistribution?.p95UpperMs, " ms")}</dd><dt>全体の有効 / 範囲外 / 不正件数</dt><dd>{metrics?.inferenceDistribution ? `${metrics.inferenceDistribution.sampleCount} / ${metrics.inferenceDistribution.overflowCount} / ${metrics.inferenceDistribution.invalidCount}` : "—"}</dd><dt>解析済み / 処理待ち破棄</dt><dd>{metrics ? `${metrics.processed} / ${metrics.dropped}` : "—"}</dd></dl><p className="nv-small">全体値はカメラ起動後（保存前の準備時間を含む）の分布を1ms刻みで切り上げた上限値です。5秒を超える値は範囲外として数え、分位点が範囲外なら「—」とします。CPU・WASM・Web Workerで処理します。</p></div></section></div>
      <NodPanel trial={trial} draft={draft} applied={parameters} locked={running || starting} onDraft={(key, value) => setDraft(previous => ({ ...previous, [key]: value }))} onApply={applyParameters} />
      <section className="nv-card nv-pitch"><h2>Pitchの変化 <span className="nv-small">直近150サンプル · 青＝親世代 ／ 橙＝子世代</span></h2><svg className="nv-chart" viewBox="0 0 900 160" role="img" aria-label="親世代と子世代のPitchの時系列。欠測区間は線をつなぎません。"><line x1="40" y1="80" x2="890" y2="80" stroke="#ccd7e0" />{[-45,0,45].map(value => <text key={value} x="0" y={84-value*1.4} fontSize="12">{value}°</text>)}{(["elder", "caregiver"] as const).map(role => { const first = history[0]?.t || 0, duration = Math.max(15000, (history.at(-1)?.t || 0) - first); let d = "", connected = false, previousTime = -Infinity; for (const point of history) { if (point.t - previousTime > 250) connected = false; previousTime = point.t; const value = point[role]; if (value === null) { connected = false; continue; } d += `${connected ? "L" : "M"}${40 + (point.t-first)/duration*850},${80-Math.max(-50,Math.min(50,value))*1.4} `; connected = true; } return <path key={role} d={d} fill="none" stroke={role === "elder" ? "#2563a6" : "#b95b20"} strokeWidth="2" />; })}</svg><p className="nv-small">時刻はこの計測開始からの経過時間です。保存を開始したランは、セッション発話と同じ開始時刻へ同期してDBに保存します。欠測を0度として補いません。</p></section>
    </>}
    {error && <p className="nv-error" role="alert">{error}</p>}
    <footer className="nv-small">カメラは停止、画面離脱、タブ非表示、接続エラー時に終了します。通常の対話画面とは独立しています。</footer>
  </Root>);
}
