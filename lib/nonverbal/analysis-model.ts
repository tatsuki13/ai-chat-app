import type { HeadPoseSample, NodParameters } from "./nod-detector";
import type { Role } from "./types";
export type AnnotationPayload = {
  label: "substantive" | "backchannel" | "unknown" | "human_question" | "human_theme" | "exclude_nod" | "include_nod" | "audio_available" | "audio_unavailable" | "presentation" | "reset";
  speaker?: Role | "unknown" | "both"; startMs?: number | null; endMs?: number | null;
  timingQuality?: "annotated" | "estimated" | "unknown"; kind?: "theme" | "question"; mode?: "screen" | "ai_audio" | "human";
};
export type Annotation = { id: string; sessionId: string; targetType: "utterance" | "event" | "audio_window"; targetId: string; revision: number; payload: AnnotationPayload; researcherId: string; createdAt: string };
export type AnalysisEvent = { id: string; runId: string; eventType: string; role: string | null; tStartMs: number; tEndMs: number | null; topicId: string | null; topicIndex: number | null; playbackId: string | null; utteranceId: string | null; promptEventId: string | null; timeMethod: string; timingUncertaintyMs: number | null; status: string; metadata?: any; parameters?: any };
export type AnalysisSpeech = { id: string; speaker: string; text: string; startMs: number | null; endMs: number | null; source: string | null; topicId: string | null; topicIndex: number | null; updatedAt: string };
export type AnalysisRun = { id: string; status: string; tStartMs: number; tEndMs: number | null; stopReason: string | null; modelSha256: string; clockSync: any; detectorParameters: NodParameters; samples: Record<Role, HeadPoseSample[]> };
export type AnalysisSource = { session: { id: string; startedAt: string; dialogueStartedAt: string | null; endedAt: string | null; condition: string | null }; runs: AnalysisRun[]; events: AnalysisEvent[]; utterances: AnalysisSpeech[]; annotations: Annotation[] };
export type AnalysisSettings = { countUnit: "cycle" | "bout"; reactionWindowMs: number; minimumCoveragePercent: number; runIds: string[] };
export function latestAnnotations(annotations: readonly Annotation[]) {
  const result = new Map<string, Annotation>();
  for (const a of annotations) { const key = `${a.targetType}:${a.targetId}`; if (!result.has(key) || result.get(key)!.revision < a.revision) result.set(key, a); }
  return result;
}
