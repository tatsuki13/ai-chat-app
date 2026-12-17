import { prisma } from "../prisma";
import type {
  RemoteMicRealtimeEvent,
  RemoteMicSpeechContentType,
} from "../remote-mic/control-events";
import { getRemoteMicRuntimeStore } from "../remote-mic/runtime-store";

export type AiSpeechContentType = RemoteMicSpeechContentType;

export const AI_SPEECH_RELEASE_DELAY_MS = 500;
export const AI_SPEECH_CLIENT_SAFETY_TIMEOUT_MS = 45_000;

export async function startAiSpeech(input: {
  sessionId: string;
  playbackId: string;
  contentType: AiSpeechContentType;
  expectedEndAt?: Date | null;
}) {
  const session = await prisma.session.findUnique({
    where: { id: input.sessionId },
    select: { participantCode: true },
  });
  if (!session) {
    throw new Error("Session not found");
  }

  const startedAt = new Date();
  const requestedEnd = input.expectedEndAt?.getTime();
  const expectedEndAt = new Date(Math.min(startedAt.getTime() + 120000,
    Number.isFinite(requestedEnd) ? Math.max(startedAt.getTime() + 1000, requestedEnd!) : startedAt.getTime() + AI_SPEECH_CLIENT_SAFETY_TIMEOUT_MS));
  const state = await prisma.aISpeechState.upsert({
    where: { sessionId: input.sessionId },
    create: {
      sessionId: input.sessionId,
      participantCode: session.participantCode,
      active: true,
      playbackId: input.playbackId,
      contentType: input.contentType,
      revision: 1,
      startedAt,
      expectedEndAt,
      endedAt: null,
      releaseAfter: null,
    },
    update: {
      participantCode: session.participantCode,
      active: true,
      playbackId: input.playbackId,
      contentType: input.contentType,
      revision: { increment: 1 },
      startedAt,
      expectedEndAt,
      endedAt: null,
      releaseAfter: null,
    },
  });

  publishRemoteMicRealtimeEvent({
    type: "ai_speech_started",
    sessionId: input.sessionId,
    active: true,
    playbackId: state.playbackId,
    activePlaybackId: state.playbackId,
    contentType: toAiSpeechContentType(state.contentType),
    revision: state.revision,
    startedAt: state.startedAt?.toISOString() ?? null,
    expectedEndAt: state.expectedEndAt?.toISOString() ?? null,
    endedAt: null,
    releaseAfter: null,
    speechPhase: "playing",
    timestamp: new Date().toISOString(),
  });

  return state;
}

export async function endAiSpeech(input: {
  sessionId: string;
  playbackId: string;
  cancelled?: boolean;
}) {
  const endedAt = new Date();
  const releaseAfter = new Date(endedAt.getTime() + AI_SPEECH_RELEASE_DELAY_MS);
  const existing = await prisma.aISpeechState.findUnique({
    where: { sessionId: input.sessionId },
  });
  if (!existing || existing.playbackId !== input.playbackId) return existing;
  const changed = await prisma.aISpeechState.updateMany({
    where: { sessionId: input.sessionId, playbackId: input.playbackId, revision: existing.revision },
    data: { active: false, revision: { increment: 1 }, endedAt, releaseAfter },
  });
  const state = await prisma.aISpeechState.findUnique({ where: { sessionId: input.sessionId } });
  if (!changed.count || !state || state.playbackId !== input.playbackId) return state;

  publishRemoteMicRealtimeEvent({
    type: "ai_speech_ended",
    sessionId: input.sessionId,
    active: false,
    playbackId: state.playbackId,
    activePlaybackId: null,
    contentType: toAiSpeechContentType(state.contentType),
    revision: state.revision,
    startedAt: state.startedAt?.toISOString() ?? null,
    expectedEndAt: state.expectedEndAt?.toISOString() ?? null,
    endedAt: state.endedAt?.toISOString() ?? null,
    releaseAfter: state.releaseAfter?.toISOString() ?? null,
    speechPhase: "echo-guard",
    timestamp: new Date().toISOString(),
  });

  return state;
}

export async function getAiSpeechState(sessionId: string) {
  const state = await prisma.aISpeechState.findUnique({ where: { sessionId } });
  const deadline = state?.expectedEndAt ?? (state?.startedAt ? new Date(state.startedAt.getTime() + AI_SPEECH_CLIENT_SAFETY_TIMEOUT_MS) : null);
  if (state?.active && state.playbackId && deadline && Date.now() > deadline.getTime()) {
    return endAiSpeech({ sessionId, playbackId: state.playbackId, cancelled: true });
  }
  return state;
}

export function isAiSpeechBlockingTranscription(state: {
  active: boolean;
  startedAt: Date | null;
  endedAt: Date | null;
  releaseAfter: Date | null;
} | null) {
  if (!state) return false;
  const now = Date.now();

  if (state.active) return true;
  if (state.releaseAfter && now <= state.releaseAfter.getTime()) return true;

  return false;
}

export function subscribeAiSpeechEvents(
  listener: (event: RemoteMicRealtimeEvent) => void,
) {
  const store = getRemoteMicRuntimeStore();
  store.aiSpeechSubscribers.add(listener as (event: unknown) => void);

  return () => {
    store.aiSpeechSubscribers.delete(listener as (event: unknown) => void);
  };
}

export function publishRemoteMicRealtimeEvent(event: RemoteMicRealtimeEvent) {
  const store = getRemoteMicRuntimeStore();
  for (const listener of store.aiSpeechSubscribers) {
    try {
      listener(event);
    } catch {}
  }
}

function toAiSpeechContentType(value: string | null | undefined) {
  return value === "topic" || value === "question" ? value : null;
}
