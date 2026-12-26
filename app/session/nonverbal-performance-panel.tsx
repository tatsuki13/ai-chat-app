"use client";
import { useLocalizedUi } from "./localized-ui";

import { useEffect, useState } from "react";
import { displayTiming } from "../../lib/client/nonverbal/display-timing";
export function NonverbalPerformancePanel({ sessionId, ended }: { sessionId: string; ended: boolean }) {
  const ui = useLocalizedUi();
  const [condition, setCondition] = useState<"A" | "C">("A"), [active, setActive] = useState(false), [notice, setNotice] = useState("");
  useEffect(() => { displayTiming.stop(); setActive(false); return () => displayTiming.stop(); }, [sessionId]);
  useEffect(() => { if (ended) { displayTiming.stop(); setActive(false); } }, [ended]);
  function download() {
    const report = displayTiming.report(); if (report.sessionId !== sessionId) { setNotice("先にこのセッションの計測を開始してください。"); return; }
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2) + "\n"], { type: "application/json" }));
    const a = document.createElement("a"); a.href = url; a.download = `nonverbal-display-${report.condition}-${Date.now()}.json`; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice(`${report.active ? "計測中の途中結果。" : ""}${report.overflow ? "上限に達して停止。" : ""}測定 ${report.summary.measured}件 ／ 算出不可 ${report.summary.unavailable}件（表示待ち ${report.summary.pending}件を含む）。p95：${report.summary.p95Ms === null ? "算出不可" : report.summary.p95Ms.toFixed(1) + "ms"}。`);
  }
  return ui(<details className="mt-2 rounded border border-stone-200 bg-white p-3 text-sm"><summary>研究者用：文字起こし表示の時間測定（任意）</summary><p>外部ステレオマイクの確定発話を対象に、発話終了の推定境界から画面描画後の代理時刻までを測ります。本文・音声・画像は記録しません。カメラの有無は別途確認してください。</p><label>試験条件 <select aria-label="表示時間の試験条件" disabled={active} value={condition} onChange={e => setCondition(e.target.value as "A" | "C")}><option value="A">A：カメラなし＋対話</option><option value="C">C：カメラ＋対話</option></select></label><div className="mt-2 flex flex-wrap gap-3"><button type="button" disabled={active || ended} onClick={() => { if (displayTiming.start(sessionId, condition, { monoMs: performance.now(), epochMs: Date.now() })) { setActive(true); setNotice("ユーザー画面の表示時間を計測中。画面を表示したまま試験し、終了後に停止・JSON保存してください。"); } }}>表示時間の計測を開始</button><button type="button" disabled={!active} onClick={() => { displayTiming.stop(); setActive(false); setNotice("計測を停止しました。ページを閉じる前にJSONを保存してください。"); }}>計測を停止</button><button type="button" onClick={download}>計測JSONを保存</button></div><p role="status">{notice}</p><p>再開始するとこのページの前の計測は消去されます。別タブ・画面外・未表示・時計ずれは数値0にせず、未測定として保存します。A/Cの台本・モデル・操作条件を合わせて比較してください。</p></details>);
}
