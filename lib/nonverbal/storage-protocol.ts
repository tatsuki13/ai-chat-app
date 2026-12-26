import { INFERENCE_TIMING_METHOD } from "./inference-timing";
import { resolveNodParameters } from "./nod-detector";
import type { HeadPoseSample } from "./nod-detector";
export const STORAGE_VERSION = 1;
export const MAX_SESSION_MS = 2_000_000_000;
export const MODEL_SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff";
export class NonverbalError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
export function object(value: unknown, keys: string[]): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) throw new NonverbalError("保存データの項目が不正です。");
  return value as Record<string, any>;
}
export function id(value: unknown) { if (typeof value !== "string" || !/^[a-zA-Z0-9:._-]{1,512}$/.test(value)) throw new NonverbalError("IDが不正です。"); return value; }
export function point(value: unknown) { if (!Number.isInteger(value) || Number(value) < 0 || Number(value) > MAX_SESSION_MS) throw new NonverbalError("相対時刻が不正です。"); return Number(value); }
export function finite(value: unknown, max = Number.MAX_SAFE_INTEGER) { if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) throw new NonverbalError("数値が不正です。"); return value; }
export function role(value: unknown): "elder" | "caregiver" { if (value !== "elder" && value !== "caregiver") throw new NonverbalError("役割が不正です。"); return value; }
export function samples(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 100) throw new NonverbalError("チャンクは1〜100サンプルです。");
  let last = -1;
  return value.map(raw => {
    const v = object(raw, ["t_ms", "pitch", "yaw", "roll", "valid", "reason"]), t_ms = point(v.t_ms);
    if (t_ms <= last || typeof v.valid !== "boolean") throw new NonverbalError("サンプル時刻は厳密な昇順が必要です。"); last = t_ms;
    if (v.valid) {
      if (![v.pitch, v.yaw, v.roll].every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 180) || v.reason !== null) throw new NonverbalError("有効角度が不正です。");
    } else if (v.pitch !== null || v.yaw !== null || v.roll !== null || typeof v.reason !== "string" || !/^[a-z_]{1,64}$/.test(v.reason)) throw new NonverbalError("欠測角度はnullと理由を指定してください。");
    return { t_ms, pitch: v.pitch as number | null, yaw: v.yaw as number | null, roll: v.roll as number | null, valid: v.valid as boolean, reason: v.reason as string | null };
  });
}
export type StoredSample = ReturnType<typeof samples>[number];
export function observationSample(tMs: number, observation: { valid: boolean; face: { pose: { pitch: number; yaw: number; roll: number } | null } | null; reason: string | null }): StoredSample {
  const pose = observation.valid ? observation.face?.pose : null;
  return { t_ms: point(tMs), pitch: pose?.pitch ?? null, yaw: pose?.yaw ?? null, roll: pose?.roll ?? null, valid: !!pose, reason: pose ? null : observation.reason || "pose_unavailable" };
}
export function replaySample(sample: StoredSample): HeadPoseSample { return { tMs: sample.t_ms, pitch: sample.pitch, yaw: sample.yaw, roll: sample.roll, valid: sample.valid, reason: sample.reason }; }
export function chunk(value: unknown) {
  const v = object(value, ["role", "chunkSeq", "samples"]), values = samples(v.samples);
  return { role: role(v.role), chunkSeq: point(v.chunkSeq), tStartMs: values[0].t_ms, tEndMs: values.at(-1)!.t_ms, schemaVersion: STORAGE_VERSION, samples: values };
}
export function clock(value: unknown) {
  const v = object(value, ["monotonicMs", "serverEpochMs", "uncertaintyMs", "timeOrigin"]);
  return { monotonicMs: finite(v.monotonicMs), serverEpochMs: finite(v.serverEpochMs), uncertaintyMs: finite(v.uncertaintyMs, 1000), timeOrigin: finite(v.timeOrigin) };
}
function inferenceDistribution(value: unknown, processed: unknown) {
  const v = object(value, ["method", "bucketWidthMs", "maxTrackedMs", "sampleCount", "invalidCount", "overflowCount", "minMs", "maxMs", "p50UpperMs", "p95UpperMs"]);
  if (v.method !== INFERENCE_TIMING_METHOD || v.bucketWidthMs !== 1 || v.maxTrackedMs !== 5000) throw new NonverbalError("推論時間の集計方法が不正です。");
  for (const key of ["sampleCount", "invalidCount", "overflowCount"]) if (!Number.isSafeInteger(v[key]) || finite(v[key], 1e12) !== v[key]) throw new NonverbalError("推論時間の件数が不正です。");
  if (v.sampleCount + v.invalidCount !== processed || v.overflowCount > v.sampleCount) throw new NonverbalError("推論時間の件数が一致しません。");
  for (const key of ["minMs", "maxMs"]) {
    if (v.sampleCount === 0 ? v[key] !== null : v[key] === null) throw new NonverbalError("推論時間の範囲が不正です。");
    if (v[key] !== null) finite(v[key], 1e12);
  }
  if (v.sampleCount && (v.minMs > v.maxMs || (v.maxMs > 5000) !== (v.overflowCount > 0))) throw new NonverbalError("推論時間の範囲が不正です。");
  for (const [key, fraction] of [["p50UpperMs", .5], ["p95UpperMs", .95]] as const) {
    const unavailable = v.sampleCount === 0 || Math.ceil(v.sampleCount * fraction) > v.sampleCount - v.overflowCount;
    if (unavailable ? v[key] !== null : !Number.isInteger(v[key]) || v[key] < 0 || v[key] > 5000) throw new NonverbalError("推論時間の分位値が不正です。");
  }
  if (v.p50UpperMs !== null && v.p95UpperMs !== null && v.p50UpperMs > v.p95UpperMs) throw new NonverbalError("推論時間の分位値が不正です。");
  return { ...v };
}
export function metrics(value: unknown) {
  const v = object(value, ["width", "height", "captureFps", "observedCaptureHz", "analysisHz", "inferenceP50", "inferenceP95", "dropped", "processed", "elapsedMs", "inferenceDistribution"]);
  const { inferenceDistribution: distribution, ...base } = v;
  return { ...Object.fromEntries(Object.entries(base).map(([key, value]) => [key, value === null && ["captureFps", "inferenceP50", "inferenceP95"].includes(key) ? null : finite(value, 1e12)])),
    ...(distribution === undefined ? {} : { inferenceDistribution: inferenceDistribution(distribution, v.processed) }) };
}
export function start(value: unknown) {
  const v = object(value, ["id", "sessionId", "elderOnLeft", "tStartMs", "clockSync", "detectorParameters", "actualCamera"]);
  if (typeof v.id !== "string" || v.id.length > 128) throw new NonverbalError("ランIDが長すぎます。");
  if (typeof v.elderOnLeft !== "boolean") throw new NonverbalError("座席を確認してください。");
  let detectorParameters;
  try { detectorParameters = resolveNodParameters(v.detectorParameters); } catch { throw new NonverbalError("検出パラメータが不正です。"); }
  return { id: id(v.id), sessionId: id(v.sessionId), tStartMs: point(v.tStartMs), roleAssignment: { mode: "fixed_seats", elderOnLeft: v.elderOnLeft },
    clockSync: clock(v.clockSync), detectorParameters, actualCamera: metrics(v.actualCamera) };
}
export const eventTypes = ["theme_display", "question_display", "ai_audio_start", "ai_audio_end", "mic_unavailable_start", "mic_unavailable_end", "dialogue_start", "dialogue_end", "clock_check"] as const;
export function event(value: unknown) {
  const v = object(value, ["id", "eventType", "role", "tStartMs", "tEndMs", "timeMethod", "timingUncertaintyMs", "status", "topicId", "topicIndex", "playbackId", "promptEventId", "utteranceId", "clockCheck", "presentationKind", "questionId"]);
  if (!eventTypes.includes(v.eventType) || !["screen_render", "audio_start_proxy", "audio_ended_proxy", "capture_state", "session_state", "clock_roundtrip"].includes(v.timeMethod) || !["observed", "completed", "cancelled", "failed", "unknown"].includes(v.status)) throw new NonverbalError("イベントの種類が不正です。");
  const tStartMs = point(v.tStartMs), tEndMs = v.tEndMs == null ? null : point(v.tEndMs);
  if (tEndMs !== null && tEndMs < tStartMs) throw new NonverbalError("イベント時刻が不正です。");
  if (v.presentationKind !== undefined && !["theme", "question"].includes(v.presentationKind)) throw new NonverbalError("提示種別が不正です。");
  const clockCheck = v.clockCheck == null ? undefined : object(v.clockCheck, ["monotonicMs", "serverEpochMs", "uncertaintyMs", "driftMs"]);
  if (clockCheck && (v.eventType !== "clock_check" || typeof clockCheck.driftMs !== "number" || !Number.isFinite(clockCheck.driftMs))) throw new NonverbalError("時計検査が不正です。");
  if (v.eventType.startsWith("mic_") && v.role == null || !v.eventType.startsWith("mic_") && v.role != null) throw new NonverbalError("イベントの役割が不正です。");
  // A question/request ID is correlation metadata, never a nonverbal event reference.
  return { ...(v.questionId == null ? {} : { questionId: id(v.questionId) }), ...(v.presentationKind ? { presentationKind: v.presentationKind as "theme" | "question" } : {}), ...(clockCheck ? { clockCheck: { monotonicMs: finite(clockCheck.monotonicMs), serverEpochMs: finite(clockCheck.serverEpochMs), uncertaintyMs: finite(clockCheck.uncertaintyMs, 10000), driftMs: clockCheck.driftMs as number } } : {}), id: id(v.id), eventType: v.eventType as string, role: v.role == null ? null : role(v.role), tStartMs, tEndMs, timeMethod: v.timeMethod as string,
    timingUncertaintyMs: v.timingUncertaintyMs == null ? null : finite(v.timingUncertaintyMs, 10000), status: v.status as string,
    topicId: v.topicId == null ? null : id(v.topicId), topicIndex: v.topicIndex == null ? null : point(v.topicIndex), playbackId: v.playbackId == null ? null : id(v.playbackId),
    promptEventId: v.promptEventId == null ? null : id(v.promptEventId), utteranceId: v.utteranceId == null ? null : id(v.utteranceId) };
}
export type StoredEventInput = ReturnType<typeof event>;
