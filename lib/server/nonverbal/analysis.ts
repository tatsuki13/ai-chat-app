import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { assertLocalNonverbalDatabase } from "./guard";
import { NonverbalError, id } from "../../nonverbal/storage-protocol";
import { analysisSettings, annotationInput } from "../../nonverbal/analysis-protocol";
import { analyzeSession, SESSION_ANALYSIS_VERSION } from "../../nonverbal/session-analysis";
import { latestAnnotations, type AnalysisSource, type AnalysisSettings, type AnalysisRun, type Annotation } from "../../nonverbal/analysis-model";
import { NOD_ALGORITHM_VERSION } from "../../nonverbal/nod-detector";
import { replaySample, type StoredSample } from "../../nonverbal/storage-protocol";
import { toAnalysisCsv } from "../../nonverbal/analysis-csv";
const json = (value: unknown) => value as Prisma.InputJsonValue;
async function db() { assertLocalNonverbalDatabase(); return (await import("./prisma")).nonverbalPrisma; }
function canonical(value: any): any { if (Array.isArray(value)) return value.map(canonical); if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])); return value; }
export function sourceFingerprint(source: AnalysisSource, settings: AnalysisSettings) { return createHash("sha256").update(JSON.stringify(canonical({ version: SESSION_ANALYSIS_VERSION, algorithm: NOD_ALGORITHM_VERSION, source, settings }))).digest("hex"); }
async function loadSource(tx: Prisma.TransactionClient, sessionId: string): Promise<AnalysisSource> {
  const session = await tx.session.findUnique({ where: { id: id(sessionId) } });
  if (!session) throw new NonverbalError("対話が見つかりません。", 404);
  const rawRuns = await tx.nonverbalRun.findMany({ where: { sessionId }, orderBy: [{ tStartMs: "asc" }, { id: "asc" }], take: 101 });
  if (rawRuns.length > 100) throw new NonverbalError("計測ランが多すぎます。範囲を分けてください。", 413);
  const chunks = await tx.nonverbalChunk.findMany({ where: { runId: { in: rawRuns.map(r => r.id) } }, orderBy: [{ runId: "asc" }, { role: "asc" }, { chunkSeq: "asc" }], take: 10001 });
  if (chunks.length > 10000) throw new NonverbalError("姿勢チャンクが多すぎます。", 413);
  const runs: AnalysisRun[] = rawRuns.map(r => ({ id: r.id, status: r.status, tStartMs: r.tStartMs, tEndMs: r.tEndMs, stopReason: r.stopReason, modelSha256: r.modelSha256, clockSync: r.clockSync, detectorParameters: r.detectorParameters as any, samples: { elder: [], caregiver: [] } }));
  const byId = new Map(runs.map(r => [r.id, r])); let sampleCount = 0;
  for (const c of chunks) { const samples = (c.samples as unknown as StoredSample[]).map(replaySample); sampleCount += samples.length; if (sampleCount > 500000) throw new NonverbalError("姿勢サンプルが多すぎます。", 413); byId.get(c.runId)!.samples[c.role as "elder" | "caregiver"].push(...samples); }
  const events = await tx.nonverbalEvent.findMany({ where: { runId: { in: runs.map(r => r.id) } }, orderBy: [{ tStartMs: "asc" }, { id: "asc" }], take: 20001 });
  const utterances = await tx.sessionUtterance.findMany({ where: { sessionId }, orderBy: { id: "asc" }, take: 10001 });
  const annotations = await tx.nonverbalAnnotation.findMany({ where: { sessionId }, orderBy: [{ targetType: "asc" }, { targetId: "asc" }, { revision: "asc" }], take: 20001 });
  if (events.length > 20000 || utterances.length > 10000 || annotations.length > 20000) throw new NonverbalError("分析データが多すぎます。", 413);
  return { session: { id: session.id, startedAt: session.startedAt.toISOString(), dialogueStartedAt: session.dialogueStartedAt?.toISOString() ?? null, endedAt: session.endedAt?.toISOString() ?? null, condition: session.condition }, runs,
    events: events.map(e => ({ id: e.id, runId: e.runId, eventType: e.eventType, role: e.role, tStartMs: e.tStartMs, tEndMs: e.tEndMs, topicId: e.topicId, topicIndex: e.topicIndex, playbackId: e.playbackId, utteranceId: e.utteranceId, promptEventId: e.promptEventId, timeMethod: e.timeMethod, timingUncertaintyMs: e.timingUncertaintyMs, status: e.status, metadata: e.metadata, parameters: e.parameters })),
    utterances: utterances.map(u => ({ id: u.id, speaker: u.speaker, text: u.text, startMs: u.startMs, endMs: u.endMs, source: u.source, topicId: u.topicId, topicIndex: u.topicIndex, updatedAt: u.updatedAt.toISOString() })),
    annotations: annotations.map(a => ({ ...a, createdAt: a.createdAt.toISOString(), payload: a.payload as any, targetType: a.targetType as Annotation["targetType"] })),
  };
}
async function locked<T>(sessionId: string, action: (tx: Prisma.TransactionClient) => Promise<T>) {
  const client = await db(); id(sessionId);
  return client.$transaction(async tx => { await tx.$queryRaw`SELECT id FROM sessions WHERE id=${sessionId} FOR UPDATE`; return action(tx); }, { timeout: 60000, maxWait: 10000 });
}
export async function saveAnnotation(sessionId: string, raw: unknown, researcherToken: string) {
  const input = annotationInput(raw);
  return locked(sessionId, async tx => {
    if (!await tx.session.findUnique({ where: { id: sessionId }, select: { id: true } })) throw new NonverbalError("対話が見つかりません。", 404);
    const existing = await tx.nonverbalAnnotation.findUnique({ where: { id: input.id } });
    const researcherId = createHash("sha256").update(researcherToken).digest("hex").slice(0, 24);
    if (existing) { if (existing.sessionId !== sessionId || existing.targetType !== input.targetType || existing.targetId !== input.targetId || JSON.stringify(canonical(existing.payload)) !== JSON.stringify(canonical(input.payload))) throw new NonverbalError("注釈IDが競合しています。", 409); return { annotation: existing, duplicate: true }; }
    if (input.targetType === "utterance") { const u = await tx.sessionUtterance.findUnique({ where: { id: input.targetId } }); if (u?.sessionId !== sessionId) throw new NonverbalError("発話の所属が異なります。"); }
    if (input.targetType === "event") {
      const e = await tx.nonverbalEvent.findUnique({ where: { id: input.targetId }, include: { run: { select: { sessionId: true } } } });
      if (e?.run.sessionId !== sessionId) throw new NonverbalError("イベントの所属が異なります。");
      if (["exclude_nod", "include_nod"].includes(input.payload.label) && e.eventType !== "nod") throw new NonverbalError("うなずきイベントを選択してください。");
      if (input.payload.label === "presentation" && !["theme_display", "question_display", "ai_audio_start"].includes(e.eventType)) throw new NonverbalError("提示イベントを選択してください。");
    }
    const latest = await tx.nonverbalAnnotation.findFirst({ where: { sessionId, targetType: input.targetType, targetId: input.targetId }, orderBy: { revision: "desc" } });
    if ((latest?.revision ?? 0) !== input.expectedRevision) throw new NonverbalError("注釈が更新されています。再読込して確認してください。", 409);
    const annotation = await tx.nonverbalAnnotation.create({ data: { id: input.id, sessionId, targetType: input.targetType, targetId: input.targetId, revision: input.expectedRevision + 1, payload: json(input.payload), researcherId } });
    return { annotation, duplicate: false };
  });
}
export async function recompute(sessionId: string, raw: unknown) {
  const requested = analysisSettings(raw);
  return locked(sessionId, async tx => {
    const source = await loadSource(tx, sessionId);
    const settings = { ...requested, runIds: requested.runIds.length ? requested.runIds : source.runs.filter(r => r.status !== "running").map(r => r.id).sort() };
    const sourceHash = sourceFingerprint(source, settings);
    const previous = await tx.nonverbalAnalysis.findUnique({ where: { sessionId_sourceHash: { sessionId, sourceHash } } });
    if (previous) return { analysis: previous, reused: true };
    let result;
    try { result = analyzeSession(source, settings); } catch (error) { throw new NonverbalError(error instanceof Error ? error.message : "分析できません。"); }
    const revision = randomUUID();
    const latestSequence = await tx.nonverbalAnalysis.aggregate({ where: { sessionId }, _max: { sequence: true } });
    const analysis = await tx.nonverbalAnalysis.create({ data: { id: revision, sequence: (latestSequence._max.sequence ?? 0) + 1, sessionId, sourceHash, algorithmVersion: result.algorithmVersion, aggregationVersion: result.version, settings: json(settings), result: json(result) } });
    for (const run of result.perRun) {
      const rows = [...run.listening.session, ...run.listening.byTopic.flatMap(t => t.summaries)].filter(s => s.scopeIntervals.length);
      for (const row of rows) await tx.nonverbalSummary.create({ data: { runId: run.runId, role: row.role, scopeKey: row.scopeKey === "session" ? "run" : row.scopeKey, tStartMs: Math.min(...row.scopeIntervals.map(i => i.startMs)), tEndMs: Math.max(...row.scopeIntervals.map(i => i.endMs)), nodCount: row.nodCount, candidateListenerMs: row.candidateListenerMs, validListenerMs: row.validListenerMs, nodsPerMinute: row.nodsPerMinute, coveragePercent: row.coveragePercent, aggregationVersion: result.version, analysisRevision: revision, parameters: json(settings), qualityStatus: row.quality.status } });
    }
    return { analysis, reused: false };
  });
}
export function plotPoints(samples: AnalysisRun["samples"]["elder"], startMs: number, endMs: number, limit = 2400) {
  const visible = samples.filter(s => s.tMs >= startMs && s.tMs <= endMs);
  if (visible.length <= limit) return { samples: visible, reduced: false };
  const size = Math.ceil(visible.length / Math.max(1, Math.floor(limit / 8))), result: typeof visible = [];
  for (let i = 0; i < visible.length; i += size) {
    const bucket = visible.slice(i, i + size);
    if (bucket.some(s => !s.valid)) { result.push({ ...bucket[0], pitch: null, yaw: null, roll: null, valid: false, reason: "reduced_missing_bin" }, { ...bucket.at(-1)!, pitch: null, yaw: null, roll: null, valid: false, reason: "reduced_missing_bin" }); continue; }
    const extrema = (["pitch", "yaw", "roll"] as const).flatMap(axis => { const ordered = [...bucket].sort((a, b) => a[axis]! - b[axis]!); return [ordered[0], ordered.at(-1)!]; });
    result.push(...[...new Map([bucket[0], ...extrema, bucket.at(-1)!].map(s => [s.tMs, s])).values()].sort((a, b) => a.tMs - b.tMs));
  }
  return { samples: result, reduced: true };
}
export async function analysisData(sessionId: string, url: URL) {
  const client = await db();
  return client.$transaction(async tx => {
    const source = await loadSource(tx, sessionId);
    const revisionId = url.searchParams.get("revision");
    const latest = revisionId ? await tx.nonverbalAnalysis.findUnique({ where: { id: id(revisionId) } }) : await tx.nonverbalAnalysis.findFirst({ where: { sessionId }, orderBy: { sequence: "desc" } });
    if (latest && latest.sessionId !== sessionId || revisionId && !latest) throw new NonverbalError("分析版の所属が異なります。", 404);
    const revisions = await tx.nonverbalAnalysis.findMany({ where: { sessionId }, orderBy: { sequence: "desc" }, take: 100, select: { id: true, sequence: true, createdAt: true, settings: true, sourceHash: true } });
    const annotations = [...latestAnnotations(source.annotations).values()];
    const end = source.runs.reduce((max, r) => Math.max(max, r.tEndMs ?? r.samples.elder.at(-1)?.tMs ?? r.tStartMs), 0);
    const from = url.searchParams.get("from") == null ? source.runs.filter(r => r.status !== "running").at(-1)?.tStartMs ?? 0 : Number(url.searchParams.get("from")), to = url.searchParams.get("to") == null ? end : Number(url.searchParams.get("to"));
    if (![from, to].every(Number.isFinite) || from < 0 || to < from) throw new NonverbalError("表示範囲が不正です。");
    const settings = latest?.settings as unknown as AnalysisSettings | undefined;
    const stale = !latest || sourceFingerprint(source, settings!) !== latest.sourceHash;
    return { session: source.session, runs: source.runs.map(({ samples, ...r }) => r), events: source.events, utterances: source.utterances, annotations, annotationHistory: source.annotations, analysis: latest, revisions, stale,
      plots: source.runs.flatMap(r => (["elder", "caregiver"] as const).map(role => ({ runId: r.id, role, ...plotPoints(r.samples[role], from, to), maxSampleGapMs: r.detectorParameters.maxSampleGapMs, pitchDownSign: r.detectorParameters.pitchDownSign }))), view: { startMs: from, endMs: to } };
  }, { timeout: 60000, isolationLevel: "RepeatableRead" });
}
export async function exportAnalysis(sessionId: string, url: URL) {
  const client = await db(), revision = id(url.searchParams.get("revision")), kind = url.searchParams.get("kind") ?? "summary";
  if (!["summary", "responses"].includes(kind)) throw new NonverbalError("CSVの種類が不正です。");
  const analysis = await client.nonverbalAnalysis.findUnique({ where: { id: revision } });
  if (analysis?.sessionId !== sessionId) throw new NonverbalError("分析結果が見つかりません。", 404);
  return new Response("\uFEFF" + toAnalysisCsv({ sessionId, revision, sourceHash: analysis.sourceHash, result: analysis.result as any }, kind as "summary" | "responses"), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="nonverbal-${kind}-${revision}.csv"`, "Cache-Control": "no-store" } });
}
