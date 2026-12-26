import type { Language } from "../i18n/language";
import { classifiedPrefix, type QuestionHistoryItem } from "../ai/question-policy";
import {
  buildSlotControlDebugState,
  DISCUSSION_TOPICS,
  resolveDiscussionTopic,
  type NextQuestionResult,
} from "../acp-mvp";
import {
  getChangedSlotStates,
  getChangedSubSlotStates,
  getSessionContext,
  getUnprocessedSlotUtterances,
  saveSlotStates,
  saveSubSlotStates,
} from "../acp-store";
import {
  generateNextQuestionAction,
  updateSlotStateBundleFromConversation,
  updateSlotsAndGenerateNextQuestionAction,
} from "../ai/slot-state";
import { prisma } from "../prisma";
import type { Prisma } from "@prisma/client";
import { keepProcessingLeaseAlive } from "./processing-lease";

const SLOT_PROCESSING_TIMEOUT_MS = 60_000;
const SLOT_PROCESSING_POLL_MS = 250;

export type SlotUpdateOutcome =
  | "updated"
  | "already_current"
  | "no_utterances"
  | "in_progress"
  | "deferred";

export async function updateSlotsForAllTopics(input: {
  sessionId: string;
}) {
  const results = [];

  for (const topic of DISCUSSION_TOPICS) {
    const result = await updateSlotsForTopic({
      sessionId: input.sessionId,
      topicId: topic.id,
      currentTopic: topic.slot_name,
      currentTopicTitle: topic.title,
    });

    if (result.outcome === "in_progress") {
      throw new Error(`slot_processing_in_progress:${topic.id}`);
    }

    if (result.outcome === "updated") {
      const latest = await getSessionContext(input.sessionId);
      const remaining = getUnprocessedSlotUtterances(
        getTopicUtterances(latest.utterances, topic.id),
        result.processedThroughUtteranceId,
      );
      if (remaining.length > 0) {
        throw new Error(`slot_classification_incomplete:${topic.id}`);
      }
    }

    results.push({
      topicId: topic.id,
      topicSlotName: topic.slot_name,
      outcome: result.outcome,
      processedThroughUtteranceId: result.processedThroughUtteranceId,
      processedUtteranceIds: result.processedUtteranceIds,
      processingState: result.topicProcessingState ?? result.processingState,
    });
  }

  return {
    results,
    updated: results.filter((result) => result.outcome === "updated"),
    skipped: results.filter((result) => result.outcome !== "updated"),
  };
}

type SlotUpdateInput = {
  sessionId: string;
  topicId?: string | null;
  currentTopic?: string | null;
  currentTopicTitle?: string | null;
  waitForExisting?: boolean;
};

export async function updateSlotsForTopic(input: SlotUpdateInput) {
  let result = await updateSlotsForTopicOnce(input);
  while (result === null) result = await updateSlotsForTopicOnce(input);
  return result;
}

async function updateSlotsForTopicOnce(input: SlotUpdateInput) {
  const requestedAt = new Date();
  const topic = resolveDiscussionTopic(input.topicId ?? input.currentTopic ?? undefined);
  const context = await getSessionContext(input.sessionId);
  const topicUtterances = getTopicUtterances(context.utterances, topic.id);
  const existingState = await prisma.slotProcessingState.upsert({
    where: {
      sessionId_topicId: {
        sessionId: input.sessionId,
        topicId: topic.id,
      },
    },
    create: {
      sessionId: input.sessionId,
      participantCode: context.session.participantCode,
      topicId: topic.id,
      processingStatus: "idle",
    },
    update: {},
  });
  const utterancesToClassify = getUnprocessedSlotUtterances(
    topicUtterances,
    existingState.lastProcessedUtteranceId,
  );

  if (utterancesToClassify.length === 0) {
    const slotControl = buildSlotControlDebugState({
      slots: context.slotStates,
      currentTopic: topic.slot_name,
      subSlotStates: context.subSlotStates,
    });

    return {
      outcome: topicUtterances.length === 0 ? "no_utterances" : "already_current",
      participantCode: context.session.participantCode,
      slotStates: context.slotStates,
      subSlotStates: context.subSlotStates,
      slotControl,
      slotClassificationDebug: null,
      processingState: toProcessingStateResponse(existingState),
      processedThroughUtteranceId: existingState.lastProcessedUtteranceId,
      processedUtteranceIds: [] as string[],
    };
  }

  const rangeEndUtterance = utterancesToClassify.at(-1);
  if (!rangeEndUtterance?.id) {
    throw new Error("slot_processing_range_end_missing");
  }

  const claimed = await claimSlotProcessingRange({
    sessionId: input.sessionId,
    participantCode: context.session.participantCode,
    topicId: topic.id,
    rangeStartAt: parseOptionalDate(utterancesToClassify[0]?.created_at),
    rangeEndUtteranceId: rangeEndUtterance.id,
    requestedAt,
  });

  if (!claimed) {
    const completedState = input.waitForExisting === false ? null : await waitForSlotProcessingRange({
      sessionId: input.sessionId,
      topicId: topic.id,
      rangeEndUtteranceId: rangeEndUtterance.id,
      acceptReady: true,
    });
    // The other job may cover an older snapshot. Reload and classify any remaining speech.
    if (completedState) return null;
    const refreshedContext = await getSessionContext(input.sessionId);
    const slotControl = buildSlotControlDebugState({
      slots: refreshedContext.slotStates,
      currentTopic: topic.slot_name,
      subSlotStates: refreshedContext.subSlotStates,
    });

    return {
      outcome: "in_progress" as const,
      slotStates: refreshedContext.slotStates,
      subSlotStates: refreshedContext.subSlotStates,
      slotControl,
      slotClassificationDebug: null,
      processingState: toProcessingStateResponse(existingState),
      processedThroughUtteranceId: existingState.lastProcessedUtteranceId,
      processedUtteranceIds: [] as string[],
    };
  }

  const stopLease = keepSlotProcessingLeaseAlive({ sessionId: input.sessionId, topicId: topic.id, requestedAt });
  try {
    console.info("[ai slot-processing start]", {
      sessionId: input.sessionId,
      topicId: topic.id,
      utterancesToClassifyCount: utterancesToClassify.length,
      rangeEndUtteranceId: rangeEndUtterance.id,
      startedAt: requestedAt.toISOString(),
    });

    const bundle = await updateSlotStateBundleFromConversation({
      ...context,
      sessionId: input.sessionId,
      participantCode: context.session.participantCode,
      currentTopic: topic.slot_name,
      currentTopicTitle: input.currentTopicTitle ?? topic.title,
      utterancesToClassify,
    });

    if (
      utterancesToClassify.length > 0 &&
      bundle.debug.summary.llmSucceeded !== true
    ) {
      throw new Error("slot_classification_failed");
    }

    const processedUtterances = classifiedPrefix(utterancesToClassify, bundle.debug.classifiedUtteranceIds);
    const processedThroughUtteranceId = processedUtterances.at(-1)?.id ?? null;
    const changedSlotStates = getChangedSlotStates(
      context.slotStates,
      bundle.slotStates,
    );
    const changedSubSlotStates = getChangedSubSlotStates(
      context.subSlotStates,
      bundle.subSlotStates,
    );

    const transactionResult = await prisma.$transaction(async (tx) => {
      await assertSlotProcessingOwner(tx, { sessionId: input.sessionId, topicId: topic.id, requestedAt });
      if (changedSlotStates.length > 0) {
        await saveSlotStates(input.sessionId, changedSlotStates, tx);
      }
      if (changedSubSlotStates.length > 0) {
        await saveSubSlotStates(input.sessionId, changedSubSlotStates, tx);
      }

      const slotProcessingState = await tx.slotProcessingState.update({
        where: {
          sessionId_topicId: {
            sessionId: input.sessionId,
            topicId: topic.id,
          },
        },
        data: {
          participantCode: context.session.participantCode,
          lastProcessedUtteranceId: processedThroughUtteranceId ?? undefined,
          lastProcessedAt: processedThroughUtteranceId ? new Date() : undefined,
          processingRangeEndUtteranceId: processedThroughUtteranceId,
          slotRevision: { increment: processedThroughUtteranceId ? 1 : 0 },
          processingStatus: "ready",
          processingFinishedAt: new Date(),
          lastError: null,
        },
      });

      const aiProcessingState = await tx.aIProcessingState.upsert({
        where: { sessionId: input.sessionId },
        create: {
          sessionId: input.sessionId,
          participantCode: context.session.participantCode,
          lastProcessedUtteranceId: processedThroughUtteranceId ?? undefined,
          lastProcessedAt: processedThroughUtteranceId ? new Date() : undefined,
          slotRevision: processedThroughUtteranceId ? 1 : 0,
          processingStatus: "ready",
          processingFinishedAt: new Date(),
        },
        update: {
          participantCode: context.session.participantCode,
          lastProcessedUtteranceId: processedThroughUtteranceId ?? undefined,
          lastProcessedAt: processedThroughUtteranceId ? new Date() : undefined,
          slotRevision: { increment: processedThroughUtteranceId ? 1 : 0 },
          processingStatus: "ready",
          processingFinishedAt: new Date(),
          lastError: null,
        },
      });

      return { slotProcessingState, aiProcessingState };
    });

    const slotControl = buildSlotControlDebugState({
      slots: bundle.slotStates,
      currentTopic: topic.slot_name,
      subSlotStates: bundle.subSlotStates,
      classificationDebug: bundle.debug.summary,
    });

    console.info("[ai slot-processing saved]", {
      sessionId: input.sessionId,
      topicId: topic.id,
      outcome: "updated",
      processedThroughUtteranceId,
      processedUtteranceCount: processedUtterances.length,
      slotWrites: changedSlotStates.length,
      subSlotWrites: changedSubSlotStates.length,
      slotRevision: transactionResult.slotProcessingState.slotRevision,
    });

    return {
      outcome: "updated" as SlotUpdateOutcome,
      participantCode: context.session.participantCode,
      slotStates: bundle.slotStates,
      subSlotStates: bundle.subSlotStates,
      slotControl,
      slotClassificationDebug: bundle.debug,
      processingState: toProcessingStateResponse(transactionResult.aiProcessingState),
      topicProcessingState: toProcessingStateResponse(
        transactionResult.slotProcessingState,
      ),
      processedThroughUtteranceId: processedThroughUtteranceId ?? existingState.lastProcessedUtteranceId,
      processedUtteranceIds: processedUtterances
        .map((utterance) => utterance.id)
        .filter(Boolean) as string[],
    };
  } catch (error) {
    await recordSlotProcessingFailure({
      sessionId: input.sessionId,
      participantCode: context.session.participantCode,
      topicId: topic.id,
      requestedAt,
      error,
      stage: "update_slots",
    });

    throw error;
  } finally {
    stopLease();
  }
}

// Read a snapshot without taking the classification lease or persisting derived slot state.
// A classifier may be running; questions must not wait for its completion.
export async function generateQuestionFromSavedSlotsForTopic(input: {
  sessionId: string;
  language?: Language;
  topicId?: string | null;
  currentTopic?: string | null;
  currentTopicTitle?: string | null;
  aiQuestionHistory?: QuestionHistoryItem[];
  currentTopicQuestionCount?: number;
}) {
  const topic = resolveDiscussionTopic(input.topicId ?? input.currentTopic ?? undefined);
  const context = await getSessionContext(input.sessionId);
  const state = await prisma.slotProcessingState.findUnique({
    where: { sessionId_topicId: { sessionId: input.sessionId, topicId: topic.id } },
  });
  const pending = getUnprocessedSlotUtterances(getTopicUtterances(context.utterances, topic.id), state?.lastProcessedUtteranceId);
  const bundle = await generateNextQuestionAction({
    ...context,
    language: input.language ?? "ja",
    sessionId: input.sessionId,
    participantCode: context.session.participantCode,
    currentTopic: topic.slot_name,
    currentTopicTitle: input.currentTopicTitle ?? topic.title,
    aiQuestionHistory: input.aiQuestionHistory,
    currentTopicQuestionCount: input.currentTopicQuestionCount,
  });
  if (!isUsableQuestionGenerationResult(bundle.nextQuestion, bundle.nextActionDebug)) {
    throw new Error("ai_question_no_usable_result");
  }
  const processingState = toProcessingStateResponse(state ?? {
    processingStatus: "idle", lastProcessedUtteranceId: null, lastProcessedAt: null,
    slotRevision: 0, processingStartedAt: null, processingFinishedAt: null,
    lastError: null, retryCount: 0,
  });
  return {
    outcome: (pending.length ? "deferred" : "already_current") as SlotUpdateOutcome,
    participantCode: context.session.participantCode,
    slotStates: context.slotStates,
    subSlotStates: context.subSlotStates,
    slotControl: buildSlotControlDebugState({ slots: context.slotStates, currentTopic: topic.slot_name, subSlotStates: context.subSlotStates }),
    slotClassificationDebug: null,
    processingState,
    topicProcessingState: processingState,
    processedThroughUtteranceId: state?.lastProcessedUtteranceId ?? null,
    processedUtteranceIds: [] as string[],
    nextQuestion: bundle.nextQuestion,
    nextActionDebug: bundle.nextActionDebug,
  };
}

export async function generateQuestionAndUpdateSlotsForTopic(input: {
  sessionId: string;
  topicId?: string | null;
  currentTopic?: string | null;
  currentTopicTitle?: string | null;
  aiQuestionHistory?: QuestionHistoryItem[];
  currentTopicQuestionCount?: number;
}) {
  const requestedAt = new Date();
  const topic = resolveDiscussionTopic(input.topicId ?? input.currentTopic ?? undefined);
  const context = await getSessionContext(input.sessionId);
  const topicUtterances = getTopicUtterances(context.utterances, topic.id);
  const existingState = await prisma.slotProcessingState.upsert({
    where: {
      sessionId_topicId: {
        sessionId: input.sessionId,
        topicId: topic.id,
      },
    },
    create: {
      sessionId: input.sessionId,
      participantCode: context.session.participantCode,
      topicId: topic.id,
      processingStatus: "idle",
    },
    update: {},
  });
  const utterancesToClassify = getUnprocessedSlotUtterances(
    topicUtterances,
    existingState.lastProcessedUtteranceId,
  );
  const rangeEndUtterance = utterancesToClassify.at(-1) ?? null;

  const claimed = await claimSlotProcessingRange({
    sessionId: input.sessionId,
    participantCode: context.session.participantCode,
    topicId: topic.id,
    rangeStartAt: parseOptionalDate(utterancesToClassify[0]?.created_at),
    rangeEndUtteranceId: rangeEndUtterance?.id ?? null,
    requestedAt,
  });

  if (!claimed) {
    const completedState = rangeEndUtterance?.id ? await waitForSlotProcessingRange({
      sessionId: input.sessionId,
      topicId: topic.id,
      rangeEndUtteranceId: rangeEndUtterance.id,
    }) : null;
    const refreshedContext = await getSessionContext(input.sessionId);
    if (!completedState) {
      const slotControl = buildSlotControlDebugState({
        slots: refreshedContext.slotStates,
        currentTopic: topic.slot_name,
        subSlotStates: refreshedContext.subSlotStates,
      });

      return {
        outcome: "in_progress" as SlotUpdateOutcome,
        participantCode: refreshedContext.session.participantCode,
        slotStates: refreshedContext.slotStates,
        subSlotStates: refreshedContext.subSlotStates,
        slotControl,
        slotClassificationDebug: null,
        processingState: toProcessingStateResponse(existingState),
        topicProcessingState: toProcessingStateResponse(existingState),
        processedThroughUtteranceId: existingState.lastProcessedUtteranceId,
        processedUtteranceIds: [] as string[],
        nextQuestion: null,
        nextActionDebug: null,
      };
    }

    const bundle = await updateSlotsAndGenerateNextQuestionAction({
      ...refreshedContext,
      sessionId: input.sessionId,
      participantCode: refreshedContext.session.participantCode,
      currentTopic: topic.slot_name,
      currentTopicTitle: input.currentTopicTitle ?? topic.title,
      utterancesToClassify: [],
      aiQuestionHistory: input.aiQuestionHistory,
      currentTopicQuestionCount: input.currentTopicQuestionCount,
    });
    const slotControl = buildSlotControlDebugState({
      slots: bundle.slotStates,
      currentTopic: topic.slot_name,
      subSlotStates: bundle.subSlotStates,
      classificationDebug: bundle.debug.summary,
    });

    return {
      outcome: "already_current" as SlotUpdateOutcome,
      participantCode: refreshedContext.session.participantCode,
      slotStates: bundle.slotStates,
      subSlotStates: bundle.subSlotStates,
      slotControl,
      slotClassificationDebug: bundle.debug,
      processingState: toProcessingStateResponse(completedState),
      topicProcessingState: toProcessingStateResponse(completedState),
      processedThroughUtteranceId: completedState.lastProcessedUtteranceId,
      processedUtteranceIds: [] as string[],
      nextQuestion: bundle.nextQuestion,
      nextActionDebug: bundle.nextActionDebug,
    };
  }

  const stopLease = keepSlotProcessingLeaseAlive({ sessionId: input.sessionId, topicId: topic.id, requestedAt });
  try {
    console.info("[ai question combined-processing start]", {
      sessionId: input.sessionId,
      topicId: topic.id,
      utterancesToClassifyCount: utterancesToClassify.length,
      rangeEndUtteranceId: rangeEndUtterance?.id ?? null,
      startedAt: requestedAt.toISOString(),
    });

    const bundle = await updateSlotsAndGenerateNextQuestionAction({
      ...context,
      sessionId: input.sessionId,
      participantCode: context.session.participantCode,
      currentTopic: topic.slot_name,
      currentTopicTitle: input.currentTopicTitle ?? topic.title,
      utterancesToClassify,
      aiQuestionHistory: input.aiQuestionHistory,
      currentTopicQuestionCount: input.currentTopicQuestionCount,
    });

    if (!isUsableQuestionGenerationResult(bundle.nextQuestion, bundle.nextActionDebug)) {
      throw new Error("ai_question_no_usable_result");
    }

    const processedUtterances = classifiedPrefix(utterancesToClassify, bundle.debug.classifiedUtteranceIds);
    const processedThroughUtteranceId = processedUtterances.at(-1)?.id ?? null;
    const changedSlotStates = getChangedSlotStates(
      context.slotStates,
      bundle.slotStates,
    );
    const changedSubSlotStates = getChangedSubSlotStates(
      context.subSlotStates,
      bundle.subSlotStates,
    );

    const transactionResult = await prisma.$transaction(async (tx) => {
      await assertSlotProcessingOwner(tx, { sessionId: input.sessionId, topicId: topic.id, requestedAt });
      if (changedSlotStates.length > 0) {
        await saveSlotStates(input.sessionId, changedSlotStates, tx);
      }
      if (changedSubSlotStates.length > 0) {
        await saveSubSlotStates(input.sessionId, changedSubSlotStates, tx);
      }

      const slotProcessingState = processedThroughUtteranceId
        ? await tx.slotProcessingState.update({
            where: {
              sessionId_topicId: {
                sessionId: input.sessionId,
                topicId: topic.id,
              },
            },
            data: {
              participantCode: context.session.participantCode,
              lastProcessedUtteranceId: processedThroughUtteranceId,
              lastProcessedAt: new Date(),
              processingRangeEndUtteranceId: processedThroughUtteranceId,
              slotRevision: { increment: 1 },
              processingStatus: "ready",
              processingFinishedAt: new Date(),
              lastError: null,
            },
          })
        : await tx.slotProcessingState.update({
            where: {
              sessionId_topicId: {
                sessionId: input.sessionId,
                topicId: topic.id,
              },
            },
            data: {
              participantCode: context.session.participantCode,
              processingStatus: "ready",
              processingFinishedAt: new Date(),
              lastError: null,
            },
          });

      const aiProcessingState = await tx.aIProcessingState.upsert({
        where: { sessionId: input.sessionId },
        create: {
          sessionId: input.sessionId,
          participantCode: context.session.participantCode,
          lastProcessedUtteranceId: processedThroughUtteranceId,
          lastProcessedAt: processedThroughUtteranceId ? new Date() : null,
          slotRevision: processedThroughUtteranceId ? 1 : 0,
          processingStatus: "ready",
          processingFinishedAt: new Date(),
        },
        update: {
          participantCode: context.session.participantCode,
          lastProcessedUtteranceId: processedThroughUtteranceId ?? undefined,
          lastProcessedAt: processedThroughUtteranceId ? new Date() : undefined,
          slotRevision: processedThroughUtteranceId ? { increment: 1 } : undefined,
          processingStatus: "ready",
          processingFinishedAt: new Date(),
          lastError: null,
        },
      });

      return { slotProcessingState, aiProcessingState };
    });

    const slotControl = buildSlotControlDebugState({
      slots: bundle.slotStates,
      currentTopic: topic.slot_name,
      subSlotStates: bundle.subSlotStates,
      classificationDebug: bundle.debug.summary,
    });

    console.info("[ai question combined-processing saved]", {
      sessionId: input.sessionId,
      topicId: topic.id,
      outcome: processedThroughUtteranceId ? "updated" : "already_current",
      processedThroughUtteranceId,
      processedUtteranceCount: processedUtterances.length,
      slotWrites: changedSlotStates.length,
      subSlotWrites: changedSubSlotStates.length,
      slotRevision: transactionResult.slotProcessingState.slotRevision,
      nextActionType: bundle.nextActionDebug.acceptedActionType,
      resultSource: bundle.nextQuestion.policy?.result_source ?? bundle.debug.summary.resultSource,
      llmSucceeded: bundle.debug.summary.llmSucceeded,
      fallbackUsed: bundle.debug.summary.fallbackUsed,
      fallbackSucceeded: bundle.debug.summary.fallbackSucceeded,
      processingSucceeded: bundle.debug.summary.processingSucceeded,
      llmCallCount: bundle.nextQuestion.policy?.llm_call_count ?? 0,
    });

    return {
      outcome: processedThroughUtteranceId
        ? "updated"
        : ("already_current" as SlotUpdateOutcome),
      participantCode: context.session.participantCode,
      slotStates: bundle.slotStates,
      subSlotStates: bundle.subSlotStates,
      slotControl,
      slotClassificationDebug: bundle.debug,
      processingState: toProcessingStateResponse(transactionResult.aiProcessingState),
      topicProcessingState: toProcessingStateResponse(
        transactionResult.slotProcessingState,
      ),
      processedThroughUtteranceId: processedThroughUtteranceId ?? existingState.lastProcessedUtteranceId,
      processedUtteranceIds: processedUtterances
        .map((utterance) => utterance.id)
        .filter(Boolean) as string[],
      nextQuestion: bundle.nextQuestion,
      nextActionDebug: bundle.nextActionDebug,
    };
  } catch (error) {
    await recordSlotProcessingFailure({
      sessionId: input.sessionId,
      participantCode: context.session.participantCode,
      topicId: topic.id,
      requestedAt,
      error,
      stage: "generate_question",
    });

    throw error;
  } finally {
    stopLease();
  }
}

function isUsableQuestionGenerationResult(
  nextQuestion: NextQuestionResult | null | undefined,
  nextActionDebug:
    | {
        acceptedActionType: "ask_question" | "advance_topic" | "opening_question";
      }
    | null
    | undefined,
) {
  if (!nextQuestion || !nextActionDebug) return false;
  if (nextQuestion.policy?.decision === "opening_question") return nextActionDebug.acceptedActionType === "opening_question";
  if (nextQuestion.no_relevant_followup === true) {
    return (
      nextActionDebug.acceptedActionType === "advance_topic" &&
      typeof nextQuestion.target_slot === "string" &&
      nextQuestion.target_slot.trim().length > 0 &&
      typeof nextQuestion.reason === "string" &&
      nextQuestion.reason.trim().length > 0
    );
  }

  return (
    nextActionDebug.acceptedActionType === "ask_question" &&
    typeof nextQuestion.question === "string" &&
    nextQuestion.question.trim().length > 0 &&
    typeof nextQuestion.target_slot === "string" &&
    nextQuestion.target_slot.trim().length > 0 &&
    typeof nextQuestion.targetMainSlotId === "string" &&
    nextQuestion.targetMainSlotId.trim().length > 0 &&
    (nextQuestion.policy?.selected_slot_id === null ||
      (typeof nextQuestion.targetSubSlotId === "string" && nextQuestion.targetSubSlotId.trim().length > 0)) &&
    typeof nextQuestion.reason === "string" &&
    nextQuestion.reason.trim().length > 0
  );
}

function getTopicUtterances(
  utterances: Awaited<ReturnType<typeof getSessionContext>>["utterances"],
  topicId: string,
) {
  return utterances.filter((utterance) => utterance.topic_id === topicId);
}

async function claimSlotProcessingRange(input: {
  sessionId: string;
  participantCode: string | null;
  topicId: string;
  rangeStartAt: Date | null;
  rangeEndUtteranceId: string | null;
  requestedAt: Date;
}) {
  const staleBefore = new Date(
    input.requestedAt.getTime() - SLOT_PROCESSING_TIMEOUT_MS,
  );
  const result = await prisma.slotProcessingState.updateMany({
    where: {
      sessionId: input.sessionId,
      topicId: input.topicId,
      OR: [
        { processingStatus: { in: ["idle", "ready", "failed"] } },
        { processingStartedAt: null },
        { AND: [{ processingStartedAt: { lt: staleBefore } }, { updatedAt: { lt: staleBefore } }] },
      ],
    },
    data: {
      participantCode: input.participantCode,
      processingStatus: "updating_slots",
      processingStartedAt: input.requestedAt,
      processingFinishedAt: null,
      lastError: null,
      processingRangeStartedAt: input.rangeStartAt,
      processingRangeEndUtteranceId: input.rangeEndUtteranceId,
    },
  });

  return result.count > 0;
}

async function waitForSlotProcessingRange(input: {
  sessionId: string;
  topicId: string;
  rangeEndUtteranceId: string;
  acceptReady?: boolean;
}) {
  const deadline = Date.now() + SLOT_PROCESSING_TIMEOUT_MS;

  while (Date.now() <= deadline) {
    await new Promise((resolve) => setTimeout(resolve, SLOT_PROCESSING_POLL_MS));
    const state = await prisma.slotProcessingState.findUnique({
      where: {
        sessionId_topicId: {
          sessionId: input.sessionId,
          topicId: input.topicId,
        },
      },
    });

    if (
      state?.processingStatus === "ready" &&
      (input.acceptReady || state.lastProcessedUtteranceId === input.rangeEndUtteranceId)
    ) {
      return state;
    }
    if (state?.processingStatus === "failed") return null;
  }

  return null;
}

type SlotProcessingOwner = { sessionId: string; topicId: string; requestedAt: Date };

function slotProcessingOwnerWhere(input: SlotProcessingOwner) {
  return { sessionId: input.sessionId, topicId: input.topicId, processingStartedAt: input.requestedAt, processingStatus: "updating_slots" };
}

function keepSlotProcessingLeaseAlive(input: SlotProcessingOwner) {
  return keepProcessingLeaseAlive(() => prisma.slotProcessingState.updateMany({
    where: slotProcessingOwnerWhere(input), data: { updatedAt: new Date() },
  }));
}

async function assertSlotProcessingOwner(tx: Prisma.TransactionClient, input: SlotProcessingOwner) {
  // The conditional update locks the row until the result transaction commits.
  const owned = await tx.slotProcessingState.updateMany({
    where: slotProcessingOwnerWhere(input), data: { updatedAt: new Date() },
  });
  if (!owned.count) throw new Error("slot_processing_ownership_lost");
}

async function recordSlotProcessingFailure(input: SlotProcessingOwner & {
  participantCode: string | null; error: unknown; stage: "update_slots" | "generate_question";
}) {
  const message = input.error instanceof Error ? input.error.message : String(input.error);
  await prisma.$transaction(async tx => {
    const owned = await tx.slotProcessingState.updateMany({
      where: slotProcessingOwnerWhere(input),
      data: { processingStatus: "failed", processingFinishedAt: new Date(), lastError: message, retryCount: { increment: 1 } },
    });
    if (!owned.count) return;
    await tx.aIProcessingState.upsert({
      where: { sessionId: input.sessionId },
      create: { sessionId: input.sessionId, participantCode: input.participantCode, processingStatus: "failed", processingStartedAt: input.requestedAt,
        processingFinishedAt: new Date(), lastError: message, retryCount: 1 },
      update: { processingStatus: "failed", processingFinishedAt: new Date(), lastError: message, retryCount: { increment: 1 } },
    });
  }).catch(error => console.warn("[slot processing failure-state save failed]", error instanceof Error ? error.name : "unknown"));
}

function toProcessingStateResponse(state: {
  processingStatus: string;
  lastProcessedUtteranceId: string | null;
  lastProcessedAt: Date | null;
  slotRevision: number;
  processingStartedAt: Date | null;
  processingFinishedAt: Date | null;
  lastError: string | null;
  retryCount: number;
}) {
  return {
    processingStatus: state.processingStatus,
    lastProcessedUtteranceId: state.lastProcessedUtteranceId,
    lastProcessedAt: state.lastProcessedAt?.toISOString() ?? null,
    slotRevision: state.slotRevision,
    processingStartedAt: state.processingStartedAt?.toISOString() ?? null,
    processingFinishedAt: state.processingFinishedAt?.toISOString() ?? null,
    lastError: state.lastError,
    retryCount: state.retryCount,
  };
}

function parseOptionalDate(value: string | null | undefined) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function getErrorLogDetails(error: unknown) {
  return {
    name: error instanceof Error ? error.name : null,
    code:
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : null,
    message: error instanceof Error ? error.message : String(error),
  };
}
