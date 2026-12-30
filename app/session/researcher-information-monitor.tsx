"use client";
import { useLocalizedUi } from "./localized-ui";

import { useEffect, useState } from "react";
import { DISCUSSION_TOPICS, getSubSlotDefinitions } from "../../lib/acp-mvp";
import type { ResearcherSharedInformation } from "../../lib/server/researcher-shared-information";
import { pollResearcherInformation } from "../../lib/client/researcher-information-poll";

type EnabledData = Extract<ResearcherSharedInformation, { history: unknown }>;
type Information = EnabledData["history"][number];
const states: Record<string, string> = { not_started: "未開始", pending: "待機中", running: "分析中", ready: "完了", failed: "失敗", disabled: "無効" };
const relations: Record<string, string> = { initial: "新規", supplements: "補足", corrects: "訂正", changes: "変更", unresolved: "未解決" };
const slots = getSubSlotDefinitions();
const person = (value: string) => value === "elder" ? "本人" : value === "caregiver" ? "家族・介護者" : `不明（${value}）`;
const time = (value?: string | null) => value ? new Date(value).toLocaleString("ja-JP") : "なし";
function tags(item: Information) {
  return item.slotAssignments.map(slot => `${DISCUSSION_TOPICS.find(topic => topic.id === slot.mainSlotId)?.title ?? slot.mainSlotId}／${slots.find(def => def.mainSlotId === slot.mainSlotId && def.id === slot.subSlotId)?.label ?? slot.subSlotId}`);
}

export function ResearcherInformationMonitor({ sessionId, active, owner }: { sessionId?: string; active: boolean; owner: Document }) {
  const ui = useLocalizedUi();
  const [snapshot, setSnapshot] = useState<{ data: ResearcherSharedInformation; at: string } | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<string | null>(null);
  // A session-keyed mount in the parent also clears all prior participant data synchronously.
  useEffect(() => {
    if (!active || !sessionId) return;
    return pollResearcherInformation<ResearcherSharedInformation>({ sessionId, owner,
      onSuccess(data, at) { if (data.sessionId === sessionId) { setSnapshot({ data, at }); setError(""); } },
      onError(message, forbidden) { setError(message); if (forbidden) setSnapshot(null); },
    });
  }, [sessionId, active, owner]);
  if (!sessionId) return ui(<p>対話セッションを選択してください。</p>);
  const data = snapshot?.data.sessionId === sessionId ? snapshot.data : null;
  const enabled = data?.enabled ? data as EnabledData : null;
  const current = enabled?.history.filter(item => item.current) ?? [];
  const chosen = enabled?.history.find(item => item.id === selected);
  const chain = chosen ? enabled?.history.filter(item => item.informationId === chosen.informationId) ?? [] : [];
  return ui(<section aria-label="テーマ別情報" className="space-y-4">
    <div className="rounded-lg border border-stone-300 bg-white p-4 text-sm">
      <h2 className="text-lg font-bold">共有情報の登録・処理状況</h2>
      <p>背景分析：<strong>{data ? states[data.state] ?? data.state : "未取得"}</strong>{enabled?.reanalysing ? " ／ 原文変更または再分析中（旧結果は参考情報）" : ""}</p>
      {enabled && <><p>分析済み {enabled.processedCount} 発話 ／ 未処理 {enabled.pendingCount} 発話</p>
        {enabled.state === "ready" && enabled.pendingCount === 0 && enabled.version?.available
          && enabled.version.informationChangeCount === 0 && <p role="status">分析完了（直近の保存分は追加・変更なし）</p>}
        <p>利用可能な分析版：{enabled.version?.available ? `第${enabled.version.revision}版` : "なし"} ／ 最終保存版：{enabled.version ? `第${enabled.version.revision}版` : "なし"}</p>
        <p>最終分析保存：{time(enabled.version?.savedAt)}</p>
        <p className="break-all">処理済み範囲の末尾ID：{enabled.processedThroughUtteranceId ?? "なし"}</p>
        {enabled.failure && <p className="text-red-700">{enabled.failure}</p>}</>}
      <p>画面取得：{error ? "更新停止（自動再接続中）" : snapshot ? active ? "自動更新中" : "停止中" : "取得中"} ／ 最終取得成功：{time(snapshot?.at)}</p>
      {error && <p role="alert" className="text-red-700">{error}{snapshot ? " 直前に取得した表示を保持しています。" : ""}</p>}
      <p className="mt-2 text-xs text-slate-600">表示は約2秒間隔で取得します。AI分析の完了時間を示すものではありません。登録件数は質問済み・確認完了・本人の意思の確定を意味しません。</p>
    </div>
    {data && !data.enabled && <p>共有分析が無効のため表示できません</p>}
    {enabled && <>
      {enabled.pendingCount > 0 && <details className="rounded border p-3 text-sm"><summary>分析待ちの発話：{enabled.pendingCount}件</summary>{enabled.pendingUtterances.map(source => <p key={source.id} className="mt-2 whitespace-pre-wrap">{person(source.original_speaker ?? source.speaker)}［{source.id}］：<span data-preserve-language>{source.text}</span></p>)}</details>}
      <div className="grid gap-3 md:grid-cols-2">
        {DISCUSSION_TOPICS.map(topic => {
          const items = current.filter(item => item.slotAssignments.some(slot => slot.mainSlotId === topic.id));
          return <section key={topic.id} className="rounded-lg border border-stone-300 bg-white p-4">
            <h3 className="font-bold">{topic.title} <span className="text-sm">（{items.length}件）</span></h3>
            {items.length === 0 && <p className="mt-2 text-sm">登録情報なし{enabled.pendingCount > 0 ? " ／ 分析待ちの発話あり" : ""}</p>}
            {items.map(item => <button key={item.id} type="button" onClick={() => setSelected(item.id)} aria-pressed={selected === item.id} className="mt-2 block w-full rounded border border-slate-300 p-2 text-left text-sm hover:bg-slate-50">
              <span className="block text-xs text-slate-600">{item.slotAssignments.filter(slot => slot.mainSlotId === topic.id).map(slot => slots.find(def => def.mainSlotId === slot.mainSlotId && def.id === slot.subSlotId)?.label ?? slot.subSlotId).join("・")} ／ {relations[item.relationType]}</span>
              <span className="block line-clamp-2"><span data-preserve-language>{item.content}</span></span><span className="block break-all text-xs">情報ID：{item.informationId}</span>
            </button>)}
          </section>;
        })}
      </div>
      <p className="text-xs text-slate-600">空欄や登録情報なしは、拒否や希望なしを意味しません。同じ情報IDのカードは複数テーマに登録された同一情報です。</p>
      {chosen && <section aria-label="情報の詳細" className="rounded-lg border border-slate-400 bg-white p-4">
        <h2 className="text-lg font-bold">情報の詳細と変更履歴</h2>
        <p className="break-all text-xs">情報ID：{chosen.informationId}</p>
        <p className="my-2 whitespace-pre-wrap font-bold"><span data-preserve-language>{chosen.content}</span></p>
        <p>情報の対象者：{person(chosen.subjectSpeaker)}</p>
        <div className="my-2 flex flex-wrap gap-1">{tags(chosen).map(tag => <span key={tag} className="rounded bg-slate-100 px-2 py-1 text-xs">{tag}</span>)}</div>
        <p className="text-sm">保存済みの版間参照に沿って表示します。分類・変更理由は保存されていません。</p>
        {chain.map(item => <article key={item.id} className="mt-4 space-y-2 border-t pt-3 text-sm">
          <h3 className="font-bold">情報の第{item.revision}版 ／ {relations[item.relationType] ?? item.relationType} ／ {item.current ? "現在利用可能" : "過去版・参考情報"}{item.sourceStale ? "（原文変更または再分析により現行利用不可）" : ""}</h3>
          <p className="whitespace-pre-wrap"><span data-preserve-language>{item.content}</span></p><p>情報の対象者：{person(item.subjectSpeaker)}</p>
          <p>{tags(item).join("、")}</p>
          <p>分析第{item.sourceRevision}版 ／ 登録：{time(item.createdAt)}</p>
          <p className="break-all">版ID：{item.id} ／ 前の版：{item.previousRevisionId ? <button type="button" className="underline" onClick={() => setSelected(item.previousRevisionId)}>{item.previousRevisionId}</button> : "なし"}</p>
          {item.evidencePairs.map((pair, index) => <div key={index} className="rounded bg-stone-50 p-3">
            <h4 className="font-bold">根拠と前後の会話（保存時の原文） #{index + 1}</h4>
            {pair.dialogue.map(source => <div key={source.id} className={`mt-2 whitespace-pre-wrap border-l-4 pl-2 ${pair.evidenceUtteranceIds.includes(source.id) ? "border-blue-600" : "border-stone-300"}`}>
              <p className="text-xs">{pair.evidenceUtteranceIds.includes(source.id) ? "根拠発話" : pair.contextUtteranceIds.includes(source.id) ? "対応する文脈" : "前後の会話"} ／ 話者：{person(source.speaker)} ／ {source.id}</p><p><span data-preserve-language>{source.text}</span></p>
            </div>)}
          </div>)}
        </article>)}
      </section>}
      <details className="rounded border p-3 text-sm"><summary>保存済み履歴（参考情報を含む）：{enabled.history.length}件</summary>
        {enabled.history.map(item => <button key={item.id} type="button" onClick={() => setSelected(item.id)} className="mt-2 block w-full border-t py-2 text-left">{item.current ? "現在利用可能" : "過去版・参考情報"} ／ {relations[item.relationType]} ／ 情報第{item.revision}版：<span data-preserve-language>{item.content}</span></button>)}
      </details>
    </>}
  </section>);
}
