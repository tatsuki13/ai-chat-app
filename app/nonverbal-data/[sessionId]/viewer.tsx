"use client";
import { useEffect, useState } from "react";
import { nonverbalRequest } from "../../../lib/client/nonverbal/session-recorder";
export default function DataViewer({ sessionId }: { sessionId: string }) {
  const [data, setData] = useState<any>(null), [run, setRun] = useState<any>(null), [chunks, setChunks] = useState<any[]>([]), [speech, setSpeech] = useState<any[]>([]), [error, setError] = useState("");
  async function refresh() {
    try { const result = await nonverbalRequest(`sessions/${encodeURIComponent(sessionId)}`); setData(result); setError("");
      const rows: any[] = []; let after: string | null = null;
      do { const page: any = await nonverbalRequest(`sessions/${encodeURIComponent(sessionId)}/utterances${after ? `?after=${encodeURIComponent(after)}` : ""}`); rows.push(...page.utterances); after = page.nextAfter; } while (after && rows.length < 10000);
      setSpeech(rows);
    } catch (e) { setError(e instanceof Error ? e.message : "取得できません。"); }
  }
  async function selectRun(runId: string) {
    try {
      const detail = await nonverbalRequest(`runs/${encodeURIComponent(runId)}`); setRun(detail); setError("");
      const rows: any[] = [];
      // The inspection page deliberately limits raw data. APIs remain paginated.
      for (const role of ["elder", "caregiver"]) { const page = await nonverbalRequest(`runs/${encodeURIComponent(runId)}/chunks?role=${role}&after=-1`); rows.push(...page.chunks); }
      setChunks(rows);
    } catch (e) { setError(e instanceof Error ? e.message : "取得できません。"); }
  }
  useEffect(() => { void refresh(); }, [sessionId]);
  return <main style={{ maxWidth: 1100, padding: 24, margin: "auto", fontFamily: "system-ui" }}>
    <h1>非言語保存データの確認</h1><p>共通の時刻基準：sessions.started_at。欠測はnullと理由で保持します。この画面は保存内容の点検用です。</p>
    <button onClick={() => void refresh()}>最新の保存状態を読み込む</button> <a href="/nonverbal-test">研究者ログイン・カメラ確認へ</a>
    {error && <p role="alert" style={{ color: "#a13623" }}>{error}</p>}
    {data && <><h2>セッション</h2><pre>{JSON.stringify(data.session, null, 2)}</pre><h2>計測ラン</h2><ul>{data.runs.map((r: any) => <li key={r.id}><button onClick={() => void selectRun(r.id)}>{r.id} ／ {r.status} ／ {r.stopReason || "計測中"}</button></li>)}</ul></>}
    {run && <><h2>ランとイベント</h2><p>イベントは最大5000件。姿勢チャンクは各役割の先頭100件まで表示します。全データの取得にはページ付きAPIを使います。</p><details><summary>ラン・時計同期・モデル・検出パラメータ</summary><pre>{JSON.stringify(run.run, null, 2)}</pre></details><details open><summary>保存イベント（開始・終了はセッション相対ms）</summary><pre>{JSON.stringify(run.events, null, 2)}</pre></details><details><summary>保存姿勢JSONB（欠測を含む）</summary><pre>{JSON.stringify(chunks, null, 2)}</pre></details></>}
    <h2>既存の発話（startMs / endMs）</h2><p>手入力や推定時刻を実発話の開始とみなさないでください。本文や元の発話データはこの画面から変更しません。</p><pre>{JSON.stringify(speech, null, 2)}</pre>
  </main>;
}
