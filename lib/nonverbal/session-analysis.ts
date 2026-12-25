import { detectNods, NOD_ALGORITHM_VERSION } from "./nod-detector";
import { observationIntervalsFromSamples } from "./observation-intervals";
import { summarizeListeningNods, type AnalysisUtterance, type ObservationInterval, type TopicInterval } from "./summaries";
import { analyzePresentationResponses, type Presentation, type Reaction, type ReactionAvailability } from "./responses";
import { normalizeIntervals, intersectIntervals, subtractIntervals, intervalDurationMs, type TimeInterval } from "./intervals";
import { latestAnnotations, type AnalysisSource, type AnalysisSettings, type AnalysisEvent } from "./analysis-model";
import type { Role } from "./types";
export const SESSION_ANALYSIS_VERSION = "session-analysis-0.1.0";
const roles: Role[] = ["elder", "caregiver"];
export function analyzeSession(source: AnalysisSource, settings: AnalysisSettings) {
  const runs = source.runs.filter(r => !settings.runIds.length || settings.runIds.includes(r.id));
  if (!runs.length) throw new Error("分析対象の計測ランがありません。");
  if (runs.some(r => r.status === "running")) throw new Error("計測を停止してから再計算してください。");
  if (settings.runIds.some(id => !runs.some(r => r.id === id))) throw new Error("計測ランの所属が異なります。");
  if (settings.countUnit === "bout" && runs.some(r => r.detectorParameters.mergeWindowMs === 0)) throw new Error("周期別に記録したランがあります。個別周期で集計してください。");
  const runIds = new Set(runs.map(r => r.id)), events = source.events.filter(e => runIds.has(e.runId)), annotations = latestAnnotations(source.annotations);
  const speech = source.utterances.map(u => {
    const annotation = annotations.get(`utterance:${u.id}`), p = annotation?.payload.label === "reset" ? undefined : annotation?.payload;
    const kind: AnalysisUtterance["kind"] = p?.label === "backchannel" ? "backchannel" : ["substantive", "human_question", "human_theme"].includes(p?.label || "") ? "substantive" : "unknown";
    return { ...u, speaker: (p?.speaker === "elder" || p?.speaker === "caregiver" ? p.speaker : p ? "unknown" : roles.includes(u.speaker as Role) ? u.speaker : "unknown") as AnalysisUtterance["speaker"], kind,
      startMs: p ? p.startMs ?? null : u.startMs, endMs: p ? p.endMs ?? null : u.endMs, timingQuality: p?.timingQuality ?? "estimated" as AnalysisUtterance["timingQuality"], annotationRevision: annotation?.revision ?? 0 };
  });
  const runEnd = (r: typeof runs[number]) => r.tEndMs ?? Math.max(r.tStartMs, r.samples.elder.at(-1)?.tMs ?? 0, r.samples.caregiver.at(-1)?.tMs ?? 0);
  const relative = (s: string | null) => s ? Math.max(0, Date.parse(s) - Date.parse(source.session.startedAt)) : 0;
  const window: TimeInterval = { startMs: relative(source.session.dialogueStartedAt), endMs: Math.max(relative(source.session.endedAt), runs.reduce((max, r) => Math.max(max, runEnd(r)), 0), speech.reduce((max, u) => Math.max(max, u.endMs ?? 0), 0), events.reduce((max, e) => Math.max(max, e.tEndMs ?? e.tStartMs), 0)) };
  window.startMs = Math.min(window.startMs, window.endMs);
  const camera: ObservationInterval[] = [], detection: ObservationInterval[] = [];
  const nods: { id: string; sourceEventId: string; runId: string; role: Role; tStartMs: number; tEndMs: number; countUnit: "cycle" | "bout"; amplitudeDeg: number; cycleCount: number; excluded: boolean }[] = [];
  const provenance = runs.map(r => ({ runId: r.id, status: r.status, stopReason: r.stopReason, modelSha256: r.modelSha256, parameters: r.detectorParameters, clockSync: r.clockSync }));
  for (const run of runs) for (const role of roles) {
    const replay = detectNods(run.samples[role], { runId: run.id, role }, run.detectorParameters);
    const coverage = observationIntervalsFromSamples(run.samples[role], { runId: run.id, role }, { maxSampleGapMs: run.detectorParameters.maxSampleGapMs, assessments: replay.assessments });
    camera.push(...coverage.camera); detection.push(...coverage.detection!);
    for (const event of replay.events) {
      const excluded = annotations.get(`event:${event.id}`)?.payload.label === "exclude_nod";
      if (settings.countUnit === "cycle") event.cycles.forEach((c, index) => nods.push({ id: `${event.id}:cycle:${index}`, sourceEventId: event.id, runId: run.id, role, tStartMs: c.tStartMs, tEndMs: c.tEndMs, countUnit: "cycle", amplitudeDeg: c.amplitudeDeg, cycleCount: 1, excluded }));
      else nods.push({ id: event.id, sourceEventId: event.id, runId: run.id, role, tStartMs: event.tStartMs, tEndMs: event.tEndMs, countUnit: "bout", amplitudeDeg: event.amplitudeDeg, cycleCount: event.cycleCount, excluded });
    }
  }
  nods.sort((a, b) => a.tStartMs - b.tStartMs || a.role.localeCompare(b.role));
  const audio: Record<Role, TimeInterval[]> = { elder: [], caregiver: [] };
  for (const role of roles) {
    const positives: TimeInterval[] = [], negatives: TimeInterval[] = [];
    for (const run of runs) {
      let cursor = run.tStartMs, available = false;
      const changes = events.filter(e => e.runId === run.id && e.role === role && e.eventType.startsWith("mic_unavailable_")).sort((a, b) => a.tStartMs - b.tStartMs || a.id.localeCompare(b.id));
      for (const e of changes) { if (available && e.tStartMs > cursor) positives.push({ startMs: cursor, endMs: e.tStartMs }); cursor = e.tStartMs; available = e.eventType === "mic_unavailable_end" && e.status === "observed"; }
      if (available && runEnd(run) > cursor) positives.push({ startMs: cursor, endMs: runEnd(run) });
    }
    for (const a of annotations.values()) if (a.targetType === "audio_window" && a.payload.timingQuality === "annotated" && [role, "both"].includes(a.payload.speaker || "") && a.payload.startMs != null && a.payload.endMs != null) {
      const interval = { startMs: a.payload.startMs, endMs: a.payload.endMs };
      if (a.payload.label === "audio_available") positives.push(interval); else if (a.payload.label === "audio_unavailable") negatives.push(interval);
    }
    audio[role] = intersectIntervals(subtractIntervals(positives, negatives), [window]);
  }
  const bothAudio = intersectIntervals(audio.elder, audio.caregiver), audioUnavailable = subtractIntervals([window], bothAudio);
  const presentations: Presentation[] = [], unresolvedPresentationIds: string[] = [];
  for (const e of events) {
    const p = annotations.get(`event:${e.id}`)?.payload;
    if (p?.label === "presentation") {
      const trusted = p.timingQuality === "annotated";
      presentations.push({ id: e.id, kind: p.kind!, mode: p.mode!, startMs: p.startMs ?? null, endMs: p.endMs ?? null, status: trusted ? "completed" : "failed", timeMethod: trusted ? p.mode === "screen" ? "screen_render" : p.mode === "ai_audio" ? "audio_ended_proxy" : "annotated_utterance_end" : "unknown", timingUncertaintyMs: null });
    } else if (e.eventType === "theme_display" || e.eventType === "question_display") presentations.push({ id: e.id, kind: e.eventType === "theme_display" ? "theme" : "question", mode: "screen", startMs: e.tStartMs, endMs: null, status: e.status === "observed" ? "completed" : "failed", timeMethod: e.timeMethod === "screen_render" ? "screen_render" : "unknown", timingUncertaintyMs: e.timingUncertaintyMs });
    else if (e.eventType === "ai_audio_start") {
      const end = events.filter(other => other.runId === e.runId && other.eventType === "ai_audio_end" && other.playbackId === e.playbackId && other.tStartMs >= e.tStartMs);
      if (!["theme", "question"].includes(e.metadata?.presentationKind)) { unresolvedPresentationIds.push(e.id); continue; }
      presentations.push({ id: e.id, kind: e.metadata.presentationKind, mode: "ai_audio", startMs: e.tStartMs, endMs: end.length === 1 ? end[0].tStartMs : null, status: end.length === 1 && end[0].status === "completed" ? "completed" : end[0]?.status === "cancelled" ? "cancelled" : "failed", timeMethod: e.timeMethod === "audio_start_proxy" && end[0]?.timeMethod === "audio_ended_proxy" ? "audio_ended_proxy" : "unknown", timingUncertaintyMs: Math.max(e.timingUncertaintyMs ?? 0, end[0]?.timingUncertaintyMs ?? 0) });
    }
  }
  for (const u of speech) { const p = annotations.get(`utterance:${u.id}`)?.payload; if (p?.label === "human_question" || p?.label === "human_theme") presentations.push({ id: `human:${u.id}`, kind: p.label === "human_theme" ? "theme" : "question", mode: "human", startMs: u.startMs, endMs: u.endMs, status: p.timingQuality === "annotated" ? "completed" : "failed", timeMethod: p.timingQuality === "annotated" ? "annotated_utterance_end" : "unknown" }); }
  presentations.sort((a, b) => (a.startMs ?? Infinity) - (b.startMs ?? Infinity));
  const themeRecords = source.events.filter(e => e.eventType === "theme_display" && e.topicId && e.topicIndex !== null).sort((a, b) => a.tStartMs - b.tStartMs || a.id.localeCompare(b.id));
  const themeTimes = new Map<number, AnalysisEvent[]>();
  for (const e of themeRecords) themeTimes.set(e.tStartMs, [...(themeTimes.get(e.tStartMs) ?? []), e]);
  const groups = [...themeTimes.entries()], ambiguousThemeTimes: number[] = [], themes: TopicInterval[] = [];
  for (let i = 0; i < groups.length; i++) {
    const [startMs, changes] = groups[i], endMs = groups[i + 1]?.[0] ?? window.endMs;
    if (new Set(changes.map(e => `${e.topicId}:${e.topicIndex}`)).size !== 1) { ambiguousThemeTimes.push(startMs); continue; }
    const e = changes[0]; if (endMs > startMs) themes.push({ id: e.id, topicId: e.topicId!, topicIndex: e.topicIndex!, startMs, endMs });
  }
  const base = { window, utterances: speech, observations: detection, nods: nods.filter(n => !n.excluded), audioUnavailable, topics: themes, countUnit: settings.countUnit, minimumCoveragePercent: settings.minimumCoveragePercent };
  function summarize(scope: TimeInterval) {
    const result = summarizeListeningNods({ ...base, window: scope });
    const mark = (row: typeof result.session[number]) => {
      const knownAudioMs = intervalDurationMs(intersectIntervals(bothAudio, row.scopeIntervals));
      return knownAudioMs === 0 ? { ...row, nodCount: null, nodsPerMinute: null, coveragePercent: null, quality: { ...row.quality, status: "audio_unobservable" } } : row;
    };
    return { ...result, session: result.session.map(mark), byTopic: result.byTopic.map(t => ({ ...t, summaries: t.summaries.map(mark) })) };
  }
  const reactions: Reaction[] = [], availability: ReactionAvailability[] = [];
  for (const role of roles) {
    for (const interval of detection.filter(o => o.role === role && o.usable)) availability.push({ ...interval, role, kind: "nod", observable: true });
    for (const kind of ["speech_start", "backchannel", "substantive_response"] as const) for (const interval of audio[role]) availability.push({ ...interval, role, kind, observable: true });
  }
  for (const u of speech) if (u.speaker === "elder" || u.speaker === "caregiver") {
    reactions.push({ id: u.id, role: u.speaker, kind: "speech_start", startMs: u.startMs, endMs: u.endMs, timingQuality: u.timingQuality });
    if (u.kind === "unknown") for (const kind of ["backchannel", "substantive_response"] as const) reactions.push({ id: `unknown:${u.id}`, role: u.speaker, kind, startMs: u.startMs, timingQuality: "unknown" });
    else reactions.push({ id: u.id, role: u.speaker, kind: u.kind === "backchannel" ? "backchannel" : "substantive_response", startMs: u.startMs, endMs: u.endMs, timingQuality: u.timingQuality });
  } else for (const role of roles) for (const kind of ["speech_start", "backchannel", "substantive_response"] as const) reactions.push({ id: `unknown-speaker:${u.id}`, role, kind, startMs: u.startMs, timingQuality: "unknown" });
  for (const n of nods.filter(n => !n.excluded)) reactions.push({ id: n.id, role: n.role, kind: "nod", startMs: n.tStartMs, endMs: n.tEndMs, timingQuality: "captured", countUnit: n.countUnit });
  return { version: SESSION_ANALYSIS_VERSION, algorithmVersion: NOD_ALGORITHM_VERSION, window, settings, provenance, listening: summarize(window),
    perRun: runs.map(r => ({ runId: r.id, listening: summarize({ startMs: r.tStartMs, endMs: runEnd(r) }) })),
    nods, camera, detection, audio, presentations, themes, speech: speech.map(({ text, ...u }) => u),
    responses: analyzePresentationResponses({ window, presentations, reactions, availability, nodCountUnit: settings.countUnit, reactionWindowMs: settings.reactionWindowMs }),
    quality: { ambiguousThemeTimes, unresolvedPresentationIds, unannotatedUtteranceIds: speech.filter(u => u.kind === "unknown" || u.timingQuality !== "annotated").map(u => u.id), audioKnownMs: { elder: intervalDurationMs(audio.elder), caregiver: intervalDurationMs(audio.caregiver) }, abortedRunIds: runs.filter(r => r.status !== "completed").map(r => r.id), excludedNodIds: nods.filter(n => n.excluded).map(n => n.id), mixedParameters: new Set(runs.map(r => JSON.stringify(Object.fromEntries(Object.entries(r.detectorParameters).sort(([a], [b]) => a.localeCompare(b)))))).size > 1 },
  };
}
export type SessionAnalysisResult = ReturnType<typeof analyzeSession>;
