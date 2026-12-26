"use client";
import { useLocalizedUi } from "./../session/localized-ui";
import type { NodParameters } from "../../lib/nonverbal/nod-detector";
import type { NodTrialSnapshot } from "../../lib/nonverbal/nod-trial";

export const nodParameterFields: { key: Exclude<keyof NodParameters, "pitchDownSign">; label: string; step: number }[] = [
  { key: "smoothingMs", label: "平滑化時間（ms）", step: 10 },
  { key: "minAmplitudeDeg", label: "最小角度変化（°）", step: .5 },
  { key: "minDurationMs", label: "最小動作時間（ms）", step: 10 },
  { key: "maxDurationMs", label: "最大動作時間（ms）", step: 50 },
  { key: "onsetDeg", label: "動作開始幅（°）", step: .5 },
  { key: "returnToleranceDeg", label: "復帰の許容幅（°）", step: .5 },
  { key: "mergeWindowMs", label: "連続動作をまとめる時間（ms、0で周期別）", step: 50 },
  { key: "refractoryMs", label: "再検出禁止時間（ms）", step: 10 },
  { key: "maxSampleGapMs", label: "許容するサンプル間隔（ms）", step: 10 },
  { key: "baselineWindowMs", label: "基準姿勢の準備時間（ms）", step: 50 },
  { key: "baselineStableDeg", label: "基準姿勢の安定幅（°）", step: .5 },
  { key: "baselineAdaptMs", label: "基準姿勢の追従時間（ms）", step: 100 },
  { key: "maxYawDeg", label: "横向きの上限（°）", step: 1 },
  { key: "maxRollDeg", label: "傾きの上限（°）", step: 1 },
];
export type NodDraft = Record<keyof NodParameters, string>;
export const nodDraft = (parameters: NodParameters): NodDraft => Object.fromEntries(Object.entries(parameters).map(([key, value]) => [key, String(value)])) as NodDraft;
const names = { elder: "親世代", caregiver: "子世代" };
const phases = { calibrating: "基準姿勢を準備中", idle: "検出待ち", descending: "下向き動作中", returning: "復帰動作中", refractory: "再検出待機中" };
const reasons: Record<string, string> = { calibrating: "正面で少し静止してください", large_rotation: "横向き・傾きのため判定対象外", face_missing: "顔が見えないため欠測", role_ambiguous: "左右の対応が曖昧なため欠測", motion_too_long: "長い動作を除外し、基準姿勢を準備中", face_too_small: "顔が小さいため欠測", pose_unavailable: "角度が得られないため欠測", frame_edge: "画角端のため欠測", invalid_angles: "角度が無効なため欠測", tracking_gap: "計測時刻が不正なため欠測" };

export function NodPanel({ trial, draft, applied, locked, onDraft, onApply }: {
  trial: NodTrialSnapshot | null; draft: NodDraft; applied: NodParameters; locked: boolean;
  onDraft: (key: keyof NodParameters, value: string) => void; onApply: () => void;
}) {
  const ui = useLocalizedUi();
  return ui(<section className="nv-card nv-nods" aria-label="うなずき検出の確認">
    <h2>うなずき検出（試作）</h2>
    <p className="nv-small">最初に役割を確認し、正面で少し静止してから、下を向いて元へ戻す動作を試してください。数値は未検証の暫定値です。メモを見る動作や前傾と完全には区別できず、同意・理解を示しません。</p>
    <p className="nv-small">集計単位：{applied.mergeWindowMs === 0 ? "個別周期" : "連続動作のまとまり"}。まとまりは復帰後の待ち時間を経て表示します。頭部角度とは別に、基準準備中・横向き・欠測を判定対象から除きます。</p>
    {!trial ? <p>役割を確認すると、この試行のうなずき検出を開始します。</p> : <>
      <div className="nv-nod-roles">{trial.roles.map(item => <div key={item.role} className="nv-nod-role"><h3>{names[item.role]}</h3>
        <p>{trial.stopped ? "検出停止・結果を保持" : item.assessment.usable ? phases[item.assessment.phase] : reasons[item.assessment.reason || ""] || "観測不能・基準姿勢の再準備待ち"}</p>
        <dl><dt>確定{trial.parameters.mergeWindowMs === 0 ? "周期" : "まとまり"}数</dt><dd>{item.eventCount}</dd><dt>個別周期数</dt><dd>{item.cycleCount}</dd><dt>判定可能時間</dt><dd>{(item.usableMs / 1000).toFixed(1)} 秒</dd></dl>
      </div>)}</div>
      <h3>確定イベント（直近20件）</h3>
      {trial.recentEvents.length === 0 ? <p className="nv-small">まだ確定イベントはありません。欠測を「うなずきなし」とは扱いません。</p> : <div className="nv-event-table"><table><thead><tr><th>役割</th><th>開始（秒）</th><th>終了（秒）</th><th>継続（ms）</th><th>角度変化（°）</th><th>周期数</th></tr></thead><tbody>{[...trial.recentEvents].reverse().map(event => <tr key={event.id}><td>{names[event.role]}</td><td>{(event.tStartMs / 1000).toFixed(2)}</td><td>{(event.tEndMs / 1000).toFixed(2)}</td><td>{event.durationMs.toFixed(0)}</td><td>{event.amplitudeDeg.toFixed(1)}</td><td>{event.cycleCount}</td></tr>)}</tbody></table></div>}
      <p className="nv-small">試行ID：{trial.runId} / {trial.algorithmVersion}。時刻はカメラ計測開始基準。回数はこの試行全体、一覧は直近20件。再接続・役割の再確認・設定適用で新しい試行になります。画面を閉じると結果は失われます。</p>
    </>}
    <details><summary>検出パラメータ（変更はカメラ停止中）</summary>
      <fieldset disabled={locked}><div className="nv-nod-parameters">{nodParameterFields.map(field => <label key={field.key}>{field.label}<input type="number" step={field.step} value={draft[field.key]} onChange={event => onDraft(field.key, event.target.value)} /></label>)}
        <label>下向きのPitchの符号<select value={draft.pitchDownSign} onChange={event => onDraft("pitchDownSign", event.target.value)}><option value="1">下を向くと標準Pitchが増える</option><option value="-1">下を向くと標準Pitchが減る</option></select></label></div>
        <button type="button" onClick={onApply}>設定を適用して結果をクリア</button>
      </fieldset><p className="nv-small">下を向いたとき、頭部角度欄のPitchが増える向きになるよう符号を合わせます。停止しただけでは結果を保持し、次の試行へは混ぜません。</p>
    </details>
  </section>);
}
