import { prisma } from "../prisma";
import { toJsonValue } from "../acp-mvp";
import type { Prisma } from "@prisma/client";

export async function loadMinutePart(sessionId: string, inputVersion: string, partId: string) {
  const part = await prisma.minutePart.findUnique({
    where: { sessionId_inputVersion_partId: { sessionId, inputVersion, partId } },
  });
  return part?.status === "succeeded" ? part.content : null;
}

export async function saveMinutePart(input: {
  sessionId: string; inputVersion: string; partId: string;
  content?: unknown; error?: string; diagnostic?: unknown;
}) {
  const { sessionId, inputVersion, partId } = input;
  const status = input.error ? "failed" : "succeeded";
  if (status === "succeeded" && (!input.content || typeof input.content !== "object" || Array.isArray(input.content))) {
    throw new Error("minutes_checkpoint_content_required");
  }
  const content = input.content === undefined ? undefined : toJsonValue(input.content) as Prisma.InputJsonValue;
  // A late failure may not overwrite a successful checkpoint from another request.
  if (status === "failed") {
    await prisma.minutePart.createMany({
      data: [{ sessionId, inputVersion, partId, status, lastError: input.error, attempts: 0 }],
      skipDuplicates: true,
    });
    await prisma.minutePart.updateMany({
      where: { sessionId, inputVersion, partId, status: "failed" },
      data: { lastError: input.error, attempts: { increment: 1 },
        ...(input.diagnostic ? { content: toJsonValue({ diagnostic: input.diagnostic }) as Prisma.InputJsonValue } : {}) },
    });
    const failed = await prisma.minutePart.findUnique({ where: { sessionId_inputVersion_partId: { sessionId, inputVersion, partId } } });
    console.warn("[minutes checkpoint failure]", { sessionId, inputVersion, partId, attempts: failed?.attempts,
      ...(input.diagnostic ? { diagnostic: input.diagnostic } : {}) });
    return;
  }
  await prisma.minutePart.createMany({
    data: [{ sessionId, inputVersion, partId, status, content, attempts: 1 }],
    skipDuplicates: true,
  });
  await prisma.minutePart.updateMany({
    where: { sessionId, inputVersion, partId, status: "failed" },
    data: { status, content, lastError: null, attempts: { increment: 1 } },
  });
  // Successful content is immutable. Concurrent requests converge on the first saved result.
  const saved = await loadMinutePart(sessionId, inputVersion, partId);
  if (!saved) throw new Error("minutes_checkpoint_not_saved");
  return saved;
}
