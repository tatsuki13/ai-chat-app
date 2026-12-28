import { NextResponse } from "next/server";
import { resetSlotProcessingAfterUtteranceChange } from "../../../../lib/acp-store";
import { prisma } from "../../../../lib/prisma";
import { assertConversationOpen, ConversationWriteError, withConversationLock } from "../../../../lib/server/conversation-write";
import { markSharedAnalysisPending, scheduleSharedAnalysis } from "../../../../lib/server/shared-dialogue-background";

export const runtime = "nodejs";

type RouteContext = {
  params: Promise<{
    id: string;
  }>;
};

export async function PATCH(request: Request, context: RouteContext) {
  try {
    const { id } = await context.params;
    const body = await request.json().catch(() => null);
    const text = requiredString(body?.text);

    // Editing a finalized transcript must never change its capture metadata.
    if (!body || Array.isArray(body) || Object.keys(body).some(key => key !== "text") || !text) {
      return NextResponse.json(
        { error: "Only non-empty text can be updated" },
        { status: 400 },
      );
    }

    const target = await prisma.sessionUtterance.findUnique({ where: { id }, select: { sessionId: true } });
    if (!target) return NextResponse.json({ error: "Utterance not found" }, { status: 404 });
    const utterance = await withConversationLock(target.sessionId, async tx => {
      await assertConversationOpen(tx, target.sessionId);
      const saved = await tx.sessionUtterance.update({
        where: { id },
        data: {
          text,
        },
      });
      await resetSlotProcessingAfterUtteranceChange(saved.sessionId, [saved.id], tx);
      await markSharedAnalysisPending(target.sessionId, tx);
      return saved;
    });
    await scheduleSharedAnalysis(utterance.sessionId);

    return NextResponse.json({
      utterance: {
        id: utterance.id,
        session_id: utterance.sessionId,
        speaker: utterance.speaker,
        text: utterance.text,
        start_ms: utterance.startMs,
        end_ms: utterance.endMs,
        source: utterance.source,
        analysis_version: utterance.analysisVersion,
        created_at: utterance.createdAt.toISOString(),
        updated_at: utterance.updatedAt.toISOString(),
      },
    });
  } catch (error) {
    console.error("Failed to update utterance", error);

    return NextResponse.json(
      { error: error instanceof ConversationWriteError ? error.message : "Failed to update utterance" },
      { status: error instanceof ConversationWriteError ? error.status : 500 },
    );
  }
}

export async function DELETE(_request: Request, context: RouteContext) {
  try {
    const { id } = await context.params;
    const utterance = await prisma.sessionUtterance.findUnique({
      where: { id },
      select: {
        id: true,
        sessionId: true,
      },
    });

    if (!utterance) {
      return NextResponse.json({ error: "Utterance not found" }, { status: 404 });
    }

    await withConversationLock(utterance.sessionId, async tx => {
      await assertConversationOpen(tx, utterance.sessionId);
      const deleted = await tx.sessionUtterance.delete({ where: { id } });
      await resetSlotProcessingAfterUtteranceChange(utterance.sessionId, [utterance.id], tx);
      await markSharedAnalysisPending(utterance.sessionId, tx);
      return deleted;
    });
    await scheduleSharedAnalysis(utterance.sessionId);

    return NextResponse.json({ ok: true });
  } catch (error) {
    console.error("Failed to delete utterance", error);

    return NextResponse.json(
      { error: error instanceof ConversationWriteError ? error.message : "Failed to delete utterance" },
      { status: error instanceof ConversationWriteError ? error.status : 500 },
    );
  }
}

function requiredString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}
