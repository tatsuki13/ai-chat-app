import { createHash } from "node:crypto";
import { mkdir, open, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { resolve, join } from "node:path";
import { Readable } from "node:stream";
import type { Prisma } from "@prisma/client";
import { assertLocalNonverbalDatabase } from "./guard";
import { id, object, point, finite, NonverbalError } from "../../nonverbal/storage-protocol";
import { VIDEO_MIME_TYPES, VIDEO_CHUNK_BYTES, byteRange } from "../../nonverbal/video";

// Never put footage in public/. Only guarded localhost routes can serve it.
function directory(runId: string) {
  const key = createHash("sha256").update(id(runId)).digest("hex");
  return join(resolve(process.env.NONVERBAL_VIDEO_DIR || ".local-runtime/nonverbal-video"), key);
}
function mediaPath(runId: string, mimeType: string) { return join(directory(runId), mimeType.startsWith("video/mp4") ? "camera.mp4" : "camera.webm"); }
async function db() { assertLocalNonverbalDatabase(); return (await import("./prisma")).nonverbalPrisma; }
async function locked<T>(runId: string, action: (tx: Prisma.TransactionClient, run: { id: string; sessionId: string; status: string; tStartMs: number; tEndMs: number | null; lastHeartbeatAt: Date; session: { startedAt: Date; endedAt: Date | null } }) => Promise<T>) {
  const client = await db(); id(runId);
  return client.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM nonverbal_runs WHERE id = ${runId} FOR UPDATE`;
    const run = await tx.nonverbalRun.findUnique({ where: { id: runId }, include: { session: { select: { startedAt: true, endedAt: true } } } });
    if (!run) throw new NonverbalError("計測ランが見つかりません。", 404);
    return action(tx, run);
  }, { timeout: 30000 });
}
function publicVideo<T extends { byteLength: bigint }>(value: T) { return { ...value, byteLength: Number(value.byteLength) }; }
export async function startVideo(runId: string, raw: unknown) {
  const input = object(raw, ["mimeType", "tStartMs"]), tStartMs = point(input.tStartMs), mimeType = input.mimeType;
  if (!VIDEO_MIME_TYPES.includes(mimeType)) throw new NonverbalError("録画形式に対応していません。");
  return locked(runId, async (tx, run) => {
    const existing = await tx.nonverbalVideo.findUnique({ where: { runId } });
    if (existing) {
      if (existing.mimeType !== mimeType || existing.tStartMs !== tStartMs) throw new NonverbalError("録画の開始情報が異なります。", 409);
      return { video: publicVideo(existing) };
    }
    if (run.status !== "running" || run.session.endedAt || Date.now() - run.lastHeartbeatAt.getTime() > 30000) throw new NonverbalError("計測が終了または中断しています。", 409);
    if (tStartMs < run.tStartMs || Math.abs(tStartMs - (Date.now() - run.session.startedAt.getTime())) > 5000) throw new NonverbalError("録画開始時刻が計測範囲外です。");
    await mkdir(directory(runId), { recursive: true, mode: 0o700 });
    const file = await open(mediaPath(runId, mimeType), "w", 0o600); await file.close();
    return { video: publicVideo(await tx.nonverbalVideo.create({ data: { runId, mimeType, tStartMs } })) };
  });
}
export async function videoBody(request: Request) {
  if (Number(request.headers.get("content-length")) > VIDEO_CHUNK_BYTES) throw new NonverbalError("録画データが大きすぎます。", 413);
  const reader = request.body?.getReader(); if (!reader) throw new NonverbalError("録画データがありません。");
  const buffers: Uint8Array[] = []; let size = 0;
  try { while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength;
    if (size > VIDEO_CHUNK_BYTES) { await reader.cancel(); throw new NonverbalError("録画データが大きすぎます。", 413); }
    buffers.push(part.value);
  } } finally { reader.releaseLock(); }
  if (!size) throw new NonverbalError("録画データが空です。");
  return Buffer.concat(buffers);
}
export async function appendVideo(runId: string, sequence: number, bytes: Buffer) {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence > 100000 || !bytes.length || bytes.length > VIDEO_CHUNK_BYTES) throw new NonverbalError("録画データの番号・容量が不正です。");
  const payloadHash = createHash("sha256").update(bytes).digest("hex");
  return locked(runId, async (tx) => {
    const video = await tx.nonverbalVideo.findUnique({ where: { runId } });
    if (!video) throw new NonverbalError("録画が見つかりません。", 404);
    const previous = await tx.nonverbalVideoChunk.findUnique({ where: { runId_sequence: { runId, sequence } } });
    if (previous) {
      if (previous.payloadHash !== payloadHash) throw new NonverbalError("同じ録画番号の内容が異なります。", 409);
      return { sequence, duplicate: true };
    }
    if (video.status !== "recording" || video.chunkCount !== sequence) throw new NonverbalError("録画の保存順序または状態が異なります。", 409);
    // The committed DB byte length is authoritative. A failed transaction or
    // process crash can leave a tail, which is truncated before the next write.
    const file = await open(mediaPath(runId, video.mimeType), "r+");
    try {
      const offset = Number(video.byteLength);
      if ((await file.stat()).size < offset) throw new NonverbalError("保存した録画ファイルが不足しています。", 409);
      await file.truncate(offset);
      let written = 0;
      while (written < bytes.length) { const result = await file.write(bytes, written, bytes.length - written, offset + written); if (!result.bytesWritten) throw new Error("video_write_failed"); written += result.bytesWritten; }
      await file.sync();
    } finally { await file.close(); }
    await tx.nonverbalVideoChunk.create({ data: { runId, sequence, byteLength: bytes.length, payloadHash } });
    await tx.nonverbalVideo.update({ where: { runId }, data: { chunkCount: sequence + 1, byteLength: video.byteLength + BigInt(bytes.length) } });
    return { sequence, duplicate: false };
  });
}
export async function finishVideo(runId: string, raw: unknown) {
  const input = object(raw, ["chunkCount", "tEndMs", "startUncertaintyMs", "reason", "failed"]);
  const tEndMs = point(input.tEndMs), startUncertaintyMs = finite(input.startUncertaintyMs, 60000);
  if (!Number.isInteger(input.chunkCount) || input.chunkCount < 0 || input.chunkCount > 100001 || typeof input.failed !== "boolean" || !["user_stop", "session_end", "page_hidden", "camera_error", "role_change", "recording_error"].includes(input.reason)) throw new NonverbalError("録画終了情報が不正です。");
  return locked(runId, async (tx, run) => {
    const video = await tx.nonverbalVideo.findUnique({ where: { runId } });
    if (!video) throw new NonverbalError("録画が見つかりません。", 404);
    const status = input.failed || !video.byteLength ? "failed" : ["user_stop", "session_end", "role_change"].includes(input.reason) ? "completed" : "interrupted";
    if (video.status !== "recording") {
      if (video.tEndMs !== tEndMs || video.stopReason !== input.reason || video.chunkCount !== input.chunkCount || video.status !== status || video.startUncertaintyMs !== startUncertaintyMs) throw new NonverbalError("録画は既に別の情報で終了しています。", 409);
      return { video: publicVideo(video) };
    }
    if (tEndMs < video.tStartMs || tEndMs > Date.now() - run.session.startedAt.getTime() + 3000 || run.tEndMs !== null && tEndMs > run.tEndMs + 3000 || input.chunkCount !== video.chunkCount) throw new NonverbalError("未保存の録画データ、または終了時刻の不一致があります。", 409);
    const file = await open(mediaPath(runId, video.mimeType), "r+");
    try {
      if ((await file.stat()).size < Number(video.byteLength)) throw new NonverbalError("保存した録画ファイルが不足しています。", 409);
      await file.truncate(Number(video.byteLength)); await file.sync();
    } finally { await file.close(); }
    return { video: publicVideo(await tx.nonverbalVideo.update({ where: { runId }, data: { status, tEndMs, startUncertaintyMs, stopReason: input.reason } })) };
  });
}
export async function listVideos(sessionId: string) {
  const client = await db(); id(sessionId);
  const videos = await client.nonverbalVideo.findMany({ where: { run: { sessionId } }, orderBy: { tStartMs: "asc" } });
  return { videos: videos.map(video => publicVideo({ ...video, status: video.status === "recording" && Date.now() - video.updatedAt.getTime() > 60000 ? "interrupted" : video.status })) };
}
export async function readVideo(runId: string, request: Request) {
  const client = await db(); id(runId);
  const video = await client.nonverbalVideo.findUnique({ where: { runId } });
  if (!video || !["completed", "interrupted"].includes(video.status) || video.tEndMs === null || !video.byteLength) throw new NonverbalError("再生できる保存済み録画がありません。", 404);
  const path = mediaPath(runId, video.mimeType), size = Number(video.byteLength);
  const actual = await stat(path).catch(() => null);
  if (!actual || actual.size !== size) throw new NonverbalError("録画ファイルが見つからないか、保存サイズが異なります。", 404);
  const range = byteRange(request.headers.get("range"), size);
  const headers = { "Content-Type": video.mimeType, "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Disposition": `inline; filename="camera-${createHash("sha256").update(runId).digest("hex").slice(0, 12)}.${video.mimeType.startsWith("video/mp4") ? "mp4" : "webm"}"` };
  if (!range) return new Response(null, { status: 416, headers: { ...headers, "Content-Range": `bytes */${size}` } });
  const partial = !!request.headers.get("range");
  return new Response(Readable.toWeb(createReadStream(path, range)) as ReadableStream, { status: partial ? 206 : 200, headers: { ...headers, "Content-Length": String(range.end - range.start + 1), ...(partial ? { "Content-Range": `bytes ${range.start}-${range.end}/${size}` } : {}) } });
}
