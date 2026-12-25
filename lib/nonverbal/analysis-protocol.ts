import { id, point, object, finite, NonverbalError } from "./storage-protocol";
import type { AnalysisSettings, AnnotationPayload } from "./analysis-model";
export function analysisSettings(value: unknown): AnalysisSettings {
  const v = object(value, ["countUnit", "reactionWindowMs", "minimumCoveragePercent", "runIds"]);
  if (v.countUnit !== undefined && !["cycle", "bout"].includes(v.countUnit)) throw new NonverbalError("集計単位が不正です。");
  const reactionWindowMs = v.reactionWindowMs === undefined ? 15000 : point(v.reactionWindowMs);
  if (reactionWindowMs < 1000 || reactionWindowMs > 60000) throw new NonverbalError("反応窓は1〜60秒です。");
  const minimumCoveragePercent = v.minimumCoveragePercent === undefined ? 80 : finite(v.minimumCoveragePercent, 100);
  if (v.runIds !== undefined && (!Array.isArray(v.runIds) || v.runIds.length > 100)) throw new NonverbalError("計測ランの指定が不正です。");
  const runIds = [...new Set<string>((v.runIds ?? []).map(id))].sort();
  return { countUnit: v.countUnit ?? "cycle", reactionWindowMs, minimumCoveragePercent, runIds };
}
export function annotationInput(value: unknown) {
  const v = object(value, ["id", "targetType", "targetId", "expectedRevision", "payload"]), p = object(v.payload, ["label", "speaker", "startMs", "endMs", "timingQuality", "kind", "mode"]);
  if (!["utterance", "event", "audio_window"].includes(v.targetType) || !Number.isInteger(v.expectedRevision) || v.expectedRevision < 0) throw new NonverbalError("注釈の対象または版が不正です。");
  const labels = v.targetType === "utterance" ? ["substantive", "backchannel", "unknown", "human_question", "human_theme", "reset"] : v.targetType === "audio_window" ? ["audio_available", "audio_unavailable", "reset"] : ["exclude_nod", "include_nod", "presentation", "reset"];
  if (!labels.includes(p.label)) throw new NonverbalError("注釈ラベルが不正です。");
  const payload: AnnotationPayload = { label: p.label };
  if (["substantive", "backchannel", "unknown", "human_question", "human_theme", "audio_available", "audio_unavailable", "presentation"].includes(p.label)) {
    if (!["elder", "caregiver", "unknown", ...(v.targetType === "audio_window" ? ["both"] : [])].includes(p.speaker) || !["annotated", "estimated", "unknown"].includes(p.timingQuality)) throw new NonverbalError("話者または時刻の扱いを指定してください。");
    payload.speaker = p.speaker; payload.timingQuality = p.timingQuality;
    payload.startMs = p.startMs == null ? null : point(p.startMs); payload.endMs = p.endMs == null ? null : point(p.endMs);
    if (payload.startMs !== null && payload.endMs !== null && payload.endMs < payload.startMs) throw new NonverbalError("終了が開始より前です。");
    if (p.timingQuality === "annotated" && (payload.startMs === null || payload.endMs === null || (p.label !== "presentation" && payload.endMs <= payload.startMs))) throw new NonverbalError("確認済みの開始・終了時刻を指定してください。");
  }
  if (p.label === "presentation") {
    if (!["theme", "question"].includes(p.kind) || !["screen", "ai_audio", "human"].includes(p.mode)) throw new NonverbalError("提示の種類と方法を指定してください。");
    payload.kind = p.kind; payload.mode = p.mode;
    if (p.timingQuality === "annotated" && p.mode !== "screen" && payload.endMs! <= payload.startMs!) throw new NonverbalError("音声・人間提示は開始と終了を指定してください。");
  }
  return { id: id(v.id), targetType: v.targetType as "utterance" | "event" | "audio_window", targetId: id(v.targetId), expectedRevision: v.expectedRevision as number, payload };
}
