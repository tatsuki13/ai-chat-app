import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { detectNods, NOD_ALGORITHM_VERSION } from "../../nonverbal/nod-detector";
import { chunk, event, id, metrics, MODEL_SHA256, NonverbalError, object, point, replaySample, start, type StoredSample } from "../../nonverbal/storage-protocol";
import { assertLocalNonverbalDatabase } from "./guard";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const json = (value: unknown) => value as Prisma.InputJsonValue;
const STALE_MS = 30000;
async function db() { assertLocalNonverbalDatabase(); return (await import("./prisma")).nonverbalPrisma; }
async function session(tx: Prisma.TransactionClient, sessionId: string) {
  const row = await tx.session.findUnique({ where: { id: sessionId } });
  if (!row) throw new NonverbalError("対話が見つかりません。", 404);
  return row;
}
async function lockedRun<T>(runId: string, action: (tx: Prisma.TransactionClient, run: NonNullable<Awaited<ReturnType<Prisma.TransactionClient["nonverbalRun"]["findUnique"]>>>) => Promise<T>) {
  const client = await db(); id(runId);
  return client.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM nonverbal_runs WHERE id = ${runId} FOR UPDATE`;
    const run = await tx.nonverbalRun.findUnique({ where: { id: runId } });
    if (!run) throw new NonverbalError("計測ランが見つかりません。", 404);
    return action(tx, run);
  }, { timeout: 20000 });
}
function active(run: { status: string; lastHeartbeatAt: Date }) {
  if (run.status !== "running" || Date.now() - run.lastHeartbeatAt.getTime() > STALE_MS) throw new NonverbalError("計測ランが終了または中断しました。新しい計測を開始してください。", 409);
}
async function withinTime(tx: Prisma.TransactionClient, run: { sessionId: string; tStartMs: number }, tMs: number) {
  const current = await session(tx, run.sessionId);
  if (tMs < run.tStartMs || tMs > Date.now() - current.startedAt.getTime() + 3000) throw new NonverbalError("取得時刻が計測範囲外です。");
  return current;
}
export async function listSessions() {
  const client = await db();
  return { sessions: await client.session.findMany({ where: { endedAt: null }, select: { id: true, participantCode: true, startedAt: true, dialogueStartedAt: true, endedAt: true }, orderBy: { startedAt: "desc" }, take: 50 }) };
}
export async function sessionInfo(sessionId: string) {
  const client = await db(), current = await session(client, id(sessionId));
  await client.nonverbalRun.updateMany({ where: { sessionId, status: "running", lastHeartbeatAt: { lt: new Date(Date.now() - STALE_MS) } }, data: { status: "aborted", stopReason: "heartbeat_timeout", endedAt: new Date() } });
  return { serverMs: Date.now(), session: { id: current.id, startedAt: current.startedAt.toISOString(), dialogueStartedAt: current.dialogueStartedAt?.toISOString() ?? null, endedAt: current.endedAt?.toISOString() ?? null },
    runs: await client.nonverbalRun.findMany({ where: { sessionId }, orderBy: { startedAt: "desc" }, take: 50 }) };
}
export async function startRun(raw: unknown) {
  const input = start(raw), payloadHash = hash(input), client = await db();
  return client.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${input.sessionId} FOR UPDATE`;
    const current = await session(tx, input.sessionId);
    const existing = await tx.nonverbalRun.findUnique({ where: { id: input.id } });
    if (existing) { if (existing.payloadHash !== payloadHash) throw new NonverbalError("同じランIDの内容が異なります。", 409); return { run: existing, duplicate: true }; }
    if (current.endedAt) throw new NonverbalError("終了した対話では計測を開始できません。", 409);
    if (Math.abs(Date.now() - current.startedAt.getTime() - input.tStartMs) > 5000) throw new NonverbalError("時計同期が古くなっています。再接続してください。");
    await tx.nonverbalRun.updateMany({ where: { sessionId: input.sessionId, status: "running", lastHeartbeatAt: { lt: new Date(Date.now() - STALE_MS) } }, data: { status: "aborted", stopReason: "heartbeat_timeout", endedAt: new Date() } });
    if (await tx.nonverbalRun.count({ where: { sessionId: input.sessionId, status: "running" } })) throw new NonverbalError("この対話は別の計測ランが動作中です。停止してください。接続が切れた場合は30秒後に再試行してください。", 409);
    const run = await tx.nonverbalRun.create({ data: { ...input, roleAssignment: json(input.roleAssignment), clockSync: json(input.clockSync), detectorParameters: json(input.detectorParameters), actualCamera: json(input.actualCamera),
      modelName: "MediaPipe Face Landmarker", modelVersion: "1", modelSha256: MODEL_SHA256, sdkVersion: "0.10.32", requestedCamera: { width: 1280, height: 720, frameRate: 30, analysisHz: 10, audio: false }, payloadHash } });
    return { run, duplicate: false };
  });
}
export async function saveChunks(runId: string, raw: unknown) {
  const input = object(raw, ["chunks"]);
  if (!Array.isArray(input.chunks) || !input.chunks.length || input.chunks.length > 2) throw new NonverbalError("チャンクは二役割分までです。");
  const chunks = input.chunks.map(chunk);
  return lockedRun(runId, async (tx, run) => {
    const acknowledgements = [];
    for (const item of chunks) {
      const payloadHash = hash(item), key = { runId_role_chunkSeq: { runId, role: item.role, chunkSeq: item.chunkSeq } };
      const existing = await tx.nonverbalChunk.findUnique({ where: key });
      if (existing) { if (existing.payloadHash !== payloadHash) throw new NonverbalError("同じチャンク番号の内容が異なります。", 409); acknowledgements.push({ role: item.role, chunkSeq: item.chunkSeq, duplicate: true }); continue; }
      active(run); await withinTime(tx, run, item.tEndMs);
      if (item.tStartMs < run.tStartMs) throw new NonverbalError("チャンクがラン開始前です。");
      const previous = await tx.nonverbalChunk.findFirst({ where: { runId, role: item.role }, orderBy: { chunkSeq: "desc" } });
      if (item.chunkSeq !== (previous?.chunkSeq ?? -1) + 1 || previous && item.tStartMs <= previous.tEndMs) throw new NonverbalError("チャンクの順序または時刻が連続していません。", 409);
      await tx.nonverbalChunk.create({ data: { ...item, runId, samples: json(item.samples), payloadHash } });
      acknowledgements.push({ role: item.role, chunkSeq: item.chunkSeq, duplicate: false });
    }
    if (run.status === "running") await tx.nonverbalRun.update({ where: { id: runId }, data: { lastHeartbeatAt: new Date() } });
    return { acknowledgements };
  });
}
export async function saveEvents(runId: string, raw: unknown) {
  const input = object(raw, ["events"]);
  if (!Array.isArray(input.events) || input.events.length < 1 || input.events.length > 50) throw new NonverbalError("イベント数が不正です。");
  const events = input.events.map(event);
  return lockedRun(runId, async (tx, run) => {
    const acknowledgements: string[] = [];
    for (const item of events) {
      const payloadHash = hash(item), existing = await tx.nonverbalEvent.findUnique({ where: { id: item.id } });
      if (existing) { if (existing.runId !== runId || existing.payloadHash !== payloadHash) throw new NonverbalError("イベントIDが競合しています。", 409); acknowledgements.push(item.id); continue; }
      active(run); await withinTime(tx, run, item.tEndMs ?? item.tStartMs);
      if (item.tStartMs < run.tStartMs) throw new NonverbalError("イベントがラン開始前です。");
      if (item.utteranceId && (await tx.sessionUtterance.findUnique({ where: { id: item.utteranceId }, select: { sessionId: true } }))?.sessionId !== run.sessionId) throw new NonverbalError("発話の所属が異なります。");
      if (item.promptEventId && (await tx.nonverbalEvent.findUnique({ where: { id: item.promptEventId }, select: { runId: true } }))?.runId !== runId) throw new NonverbalError("提示の所属が異なります。");
      const { clockCheck, presentationKind, questionId, ...fields } = item;
      await tx.nonverbalEvent.create({ data: { ...fields, runId, payloadHash, ...(clockCheck || presentationKind || questionId ? { metadata: json({ ...(clockCheck ? { clockCheck } : {}), ...(presentationKind ? { presentationKind } : {}), ...(questionId ? { questionId } : {}) }) } : {}) } }); acknowledgements.push(item.id);
    }
    return { acknowledgements };
  });
}
export async function heartbeat(runId: string) {
  return lockedRun(runId, async (tx, run) => {
    active(run); const current = await session(tx, run.sessionId);
    await tx.nonverbalRun.update({ where: { id: runId }, data: { lastHeartbeatAt: new Date() } });
    return { serverMs: Date.now(), sessionEnded: !!current.endedAt, dialogueStartedAt: current.dialogueStartedAt?.toISOString() ?? null };
  });
}
export async function finishRun(runId: string, raw: unknown) {
  const input = object(raw, ["tEndMs", "expectedLastSeq", "stopReason", "metrics"]), tEndMs = point(input.tEndMs), expected = object(input.expectedLastSeq, ["elder", "caregiver"]);
  for (const role of ["elder", "caregiver"]) if (!Number.isInteger(expected[role]) || expected[role] < -1 || expected[role] > 100000) throw new NonverbalError("最終チャンク番号が不正です。");
  if (!["user_stop", "session_end", "page_hidden", "camera_error", "clock_discontinuity", "role_change"].includes(input.stopReason)) throw new NonverbalError("停止理由が不正です。");
  const actualMetrics = metrics(input.metrics);
  return lockedRun(runId, async (tx, run) => {
    if (run.status !== "running") { if (run.tEndMs === tEndMs && run.stopReason === input.stopReason) return { run, duplicate: true }; throw new NonverbalError("ランは既に閉じています。", 409); }
    await withinTime(tx, run, tEndMs);
    const speech = await tx.sessionUtterance.findMany({ where: { sessionId: run.sessionId, startMs: { lte: tEndMs }, endMs: { gte: run.tStartMs } }, select: { id: true, startMs: true, endMs: true, source: true } });
    const prompts = await tx.nonverbalEvent.findMany({ where: { runId, eventType: { in: ["question_display", "theme_display"] } }, orderBy: { tStartMs: "asc" } });
    for (const role of ["elder", "caregiver"] as const) {
      const chunks = await tx.nonverbalChunk.findMany({ where: { runId, role }, orderBy: { chunkSeq: "asc" } });
      if ((chunks.at(-1)?.chunkSeq ?? -1) !== expected[role] || chunks.at(-1) && chunks.at(-1)!.tEndMs > tEndMs) throw new NonverbalError("未保存チャンクがあります。", 409);
      const series = chunks.flatMap(c => (c.samples as unknown as StoredSample[]).map(replaySample));
      if (series.length > 500000) throw new NonverbalError("再計算範囲が大きすぎます。", 413);
      const result = detectNods(series, { runId, role }, run.detectorParameters as any);
      for (const nod of result.events) {
        const overlapping = speech.filter(u => (u.source === "local_voice" || u.source?.startsWith("remote_realtime")) && u.startMs !== null && u.endMs !== null && u.endMs > u.startMs && u.startMs <= nod.tStartMs && nod.tStartMs < u.endMs);
        const nearby = prompts.filter(p => p.tStartMs <= nod.tStartMs && nod.tStartMs - p.tStartMs < 15000);
        const theme = prompts.filter(p => p.eventType === "theme_display" && p.tStartMs <= nod.tStartMs).at(-1);
        await tx.nonverbalEvent.create({ data: { id: nod.id, runId, role, eventType: "nod", utteranceId: overlapping.length === 1 ? overlapping[0].id : null, promptEventId: nearby.length === 1 ? nearby[0].id : null, topicId: theme?.topicId ?? null, topicIndex: theme?.topicIndex ?? null, tStartMs: nod.tStartMs, tEndMs: nod.tEndMs, timeMethod: "frame_acquisition", status: "completed",
        algorithmVersion: NOD_ALGORITHM_VERSION, parameters: json(nod.parameters), quality: json(nod.quality), metadata: json({ durationMs: nod.durationMs, amplitudeDeg: nod.amplitudeDeg, countUnit: nod.countUnit, cycleCount: nod.cycleCount, cycles: nod.cycles, association: "temporal_candidate", overlappingUtteranceIds: overlapping.map(u => u.id), nearbyPromptIds: nearby.map(p => p.id) }), payloadHash: hash(nod) } });
      }
    }
    const closed = await tx.nonverbalRun.update({ where: { id: runId }, data: { status: ["user_stop", "session_end", "role_change"].includes(input.stopReason) ? "completed" : "aborted", tEndMs, endedAt: new Date(), stopReason: input.stopReason, metrics: json(actualMetrics) } });
    return { run: closed, duplicate: false };
  });
}
export async function readRun(runId: string) {
  const client = await db(); id(runId);
  const run = await client.nonverbalRun.findUnique({ where: { id: runId }, include: { _count: { select: { chunks: true, events: true } } } });
  if (!run) throw new NonverbalError("計測ランが見つかりません。", 404);
  return { run, events: await client.nonverbalEvent.findMany({ where: { runId }, orderBy: [{ tStartMs: "asc" }, { id: "asc" }], take: 5000 }) };
}
export async function readChunks(runId: string, url: URL) {
  const client = await db(); id(runId);
  const role = url.searchParams.get("role"); if (role !== "elder" && role !== "caregiver") throw new NonverbalError("役割が不正です。");
  const after = Number(url.searchParams.get("after") ?? -1); if (!Number.isInteger(after) || after < -1) throw new NonverbalError("ページが不正です。");
  const chunks = await client.nonverbalChunk.findMany({ where: { runId, role, chunkSeq: { gt: after } }, orderBy: { chunkSeq: "asc" }, take: 100 });
  return { chunks, nextAfter: chunks.length === 100 ? chunks.at(-1)!.chunkSeq : null };
}
export async function readUtterances(sessionId: string, url: URL) {
  const client = await db(); await session(client, id(sessionId));
  const after = url.searchParams.get("after");
  const utterances = await client.sessionUtterance.findMany({ where: { sessionId }, orderBy: { id: "asc" }, ...(after ? { cursor: { id: id(after) }, skip: 1 } : {}), take: 200, select: { id: true, speaker: true, text: true, startMs: true, endMs: true, source: true, topicId: true, topicIndex: true, createdAt: true, analysisVersion: true } });
  return { utterances, nextAfter: utterances.length === 200 ? utterances.at(-1)!.id : null, timingBase: "sessions.started_at", warning: "発話のsourceと取得方式を確認し、ASR確定時刻や手入力時刻を実発話時刻とみなさないでください。" };
}
