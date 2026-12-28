import { DIALOGUE_PROTOCOL_VERSION, QUESTION_POLICY_VERSION } from "../../../../lib/ai/question-policy";
import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "../../../../lib/prisma";
import { localLlmSessionData } from "../../../../lib/ai/session-profile";
import { DISCUSSION_TOPICS } from "../../../../lib/acp-mvp";
import { createInitialSlotStates } from "../../../../lib/acp-store";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const requestedParticipantCode = optionalString(
      body.participant_code ?? body.participantCode,
    );
    const participantCode =
      requestedParticipantCode ?? (await createUniqueParticipantCode());
    const condition = optionalString(body.condition);

    if (requestedParticipantCode) {
      const existing = await prisma.session.findFirst({
        where: { participantCode: requestedParticipantCode },
        select: { id: true },
      });

      if (existing) {
        return NextResponse.json(
          { error: "participant_code already exists" },
          { status: 409 },
        );
      }
    }

    const { session, slotStates } = await prisma.$transaction(async tx => {
      const session = await tx.session.create({
        data: {
          ...localLlmSessionData(),
          protocolVersion: DIALOGUE_PROTOCOL_VERSION,
          aiPolicyVersion: QUESTION_POLICY_VERSION,
          participantCode,
          condition,
          currentTopicId: DISCUSSION_TOPICS[0]?.id,
          currentTopicIndex: 0,
        },
      });
      const slotStates = await createInitialSlotStates(session.id, tx);
      return { session, slotStates };
    });

    return NextResponse.json({
      session: {
        id: session.id,
        participant_code: session.participantCode,
        condition: session.condition,
        started_at: session.startedAt.toISOString(),
        dialogue_started_at: session.dialogueStartedAt?.toISOString() ?? null,
        ended_at: session.endedAt?.toISOString() ?? null,
        current_topic_id: session.currentTopicId,
        current_topic_index: session.currentTopicIndex,
      },
      slot_states: slotStates,
    });
  } catch (error) {
    console.error(error);

    if (isUniqueConstraintError(error)) {
      return NextResponse.json(
        { error: "participant_code already exists" },
        { status: 409 },
      );
    }

    return NextResponse.json(
      { error: "Failed to start session" },
      { status: 500 },
    );
  }
}

function optionalString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function createUniqueParticipantCode() {
  const base = createParticipantCodeBase(new Date());

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt + 1}`;
    const existing = await prisma.session.findFirst({
      where: { participantCode: candidate },
      select: { id: true },
    });

    if (!existing) return candidate;
  }

  return `${base}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function createParticipantCodeBase(date: Date) {
  const parts = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const byType = new Map(parts.map((part) => [part.type, part.value]));

  return [
    "P-",
    byType.get("year"),
    byType.get("month"),
    byType.get("day"),
    "-",
    byType.get("hour"),
    byType.get("minute"),
    byType.get("second"),
  ].join("");
}

function isUniqueConstraintError(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}
