import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";

export class ConversationWriteError extends Error {
  constructor(message: string, public readonly status = 409) { super(message); }
}

// Hold this lock only while reading/writing the DB, never during AI generation.
// All live utterance writes and the final snapshot check use the same session row.
export function withConversationLock<T>(sessionId: string, run: (tx: Prisma.TransactionClient) => Promise<T>) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM sessions WHERE id = ${sessionId} FOR UPDATE`;
    return run(tx);
  });
}

export async function assertConversationOpen(tx: Prisma.TransactionClient, sessionId: string) {
  const session = await tx.session.findUnique({ where: { id: sessionId }, select: { endedAt: true } });
  if (!session) throw new ConversationWriteError("対話が見つかりません。", 404);
  if (session.endedAt) throw new ConversationWriteError("終了した対話には発言を追加・変更できません。");
}

export const conversationSnapshotSelect = {
  id: true, speaker: true, text: true, updatedAt: true,
  topicId: true, topicIndex: true, startMs: true, endMs: true,
} as const;

type SnapshotRow = Prisma.SessionUtteranceGetPayload<{ select: typeof conversationSnapshotSelect }>;

export function conversationFingerprint(rows: SnapshotRow[]) {
  const content = rows.map(row => [row.id, row.speaker, row.text, row.updatedAt.toISOString(),
    row.topicId, row.topicIndex, row.startMs, row.endMs]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash("sha256").update(JSON.stringify(content)).digest("hex");
}
