import { NextResponse } from "next/server";
import { prisma } from "../../../lib/prisma";
import { normalizeConversationSpeaker } from "../../../lib/acp-mvp";
import { assertConversationOpen, ConversationWriteError, withConversationLock } from "../../../lib/server/conversation-write";
import { markSharedAnalysisPending, scheduleSharedAnalysis } from "../../../lib/server/shared-dialogue-background";
import {
  createUtteranceTiming,
  pickUtteranceTimingBase,
} from "../../../lib/server/utterance-timing";
import {
  normalizeUtteranceSource,
  UTTERANCE_ANALYSIS_VERSION,
} from "../../../lib/server/utterance-metadata";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    const sessionId = requiredString(body.session_id ?? body.sessionId);
    const rawSpeaker = requiredString(body.speaker);
    const speaker = normalizeSpeaker(rawSpeaker);
    const text = requiredString(body.text);
    const clientUtteranceId = optionalString(body.clientUtteranceId);
    if (clientUtteranceId && (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientUtteranceId) || body.source !== "local_voice")) {
      return NextResponse.json({ error: "Invalid local utterance ID" }, { status: 400 });
    }
    const requestedAt = new Date();
    const source = normalizeUtteranceSource(
      body.source,
      body.source === "local_voice" ? "local_voice" : "manual",
    );
    const requestedTopicId = optionalString(body.topic_id ?? body.topicId);
    const requestedTopicIndex =
      typeof body.topic_index === "number" && Number.isInteger(body.topic_index)
        ? body.topic_index
        : typeof body.topicIndex === "number" && Number.isInteger(body.topicIndex)
          ? body.topicIndex
          : null;

    if (!sessionId || !isSpeaker(rawSpeaker) || !text) {
      return NextResponse.json(
        { error: "session_id, speaker, and text are required" },
        { status: 400 },
      );
    }

    const session = await prisma.session.findUnique({
      where: { id: sessionId },
      select: {
        participantCode: true,
        startedAt: true,
        dialogueStartedAt: true,
        currentTopicId: true,
        currentTopicIndex: true,
      },
    });

    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    const timing = createUtteranceTiming({
      baseAt: pickUtteranceTimingBase(session),
      startedAt: body.startedAt ?? body.started_at,
      endedAt: body.endedAt ?? body.ended_at,
      fallbackAt: requestedAt,
    });

    const utterance = await withConversationLock(sessionId, async tx => {
      if (clientUtteranceId) {
        const existing = await tx.sessionUtterance.findUnique({ where: { id: clientUtteranceId } });
        if (existing) {
          if (existing.sessionId !== sessionId || existing.speaker !== speaker || existing.text !== text) {
            throw new ConversationWriteError("発話IDが既存の発話と一致しません。", 409);
          }
          return existing;
        }
      }
      await assertConversationOpen(tx, sessionId);
      const saved = await tx.sessionUtterance.create({
        data: {
          ...(clientUtteranceId ? { id: clientUtteranceId } : {}),
          sessionId,
          participantCode: session.participantCode,
          speaker,
          text,
          startMs: timing.startMs,
          endMs: timing.endMs,
          source,
          topicId: requestedTopicId ?? session.currentTopicId,
          topicIndex: requestedTopicIndex ?? session.currentTopicIndex,
          analysisVersion: UTTERANCE_ANALYSIS_VERSION,
        },
      });
      await markSharedAnalysisPending(sessionId, tx);
      return saved;
    });
    await scheduleSharedAnalysis(sessionId);
    return NextResponse.json({
      utterance: {
        id: utterance.id,
        session_id: utterance.sessionId,
        speaker: utterance.speaker,
        text: utterance.text,
        start_ms: utterance.startMs,
        end_ms: utterance.endMs,
        source: utterance.source,
        topic_id: utterance.topicId,
        topic_index: utterance.topicIndex,
        analysis_version: utterance.analysisVersion,
        created_at: utterance.createdAt.toISOString(),
      },
    });
  } catch (error) {
    console.error(error);

    return NextResponse.json(
      { error: error instanceof ConversationWriteError ? error.message : "Failed to save utterance" },
      { status: error instanceof ConversationWriteError ? error.status : 500 },
    );
  }
}

function requiredString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function optionalString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeSpeaker(value: string) {
  return normalizeConversationSpeaker(value);
}

function isSpeaker(value: string): value is "elder" | "caregiver" {
  return value === "elder" || value === "caregiver";
}
