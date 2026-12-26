import { isLanguage } from "../../../../lib/i18n/language";
import { SESSION_LLM_PROFILE_MISMATCH, SESSION_LLM_PROFILE_RECOVERY } from "../../../../lib/session-llm-compatibility";
import { withLlmTrace } from "../../../../lib/ai/provider";
import { after, NextResponse } from "next/server";
import { generateAiQuestionForTopic } from "../../../../lib/server/ai-question";
import { updateSlotsForTopic } from "../../../../lib/server/slot-processing";
import { runSharedAnalysis } from "../../../../lib/server/shared-dialogue-background";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const body = await request.json();
    if (body.language !== undefined && !isLanguage(body.language)) return NextResponse.json({ error: "Invalid language", error_code: "invalid_language" }, { status: 400 });
    const requestId = requiredString(body.request_id ?? body.requestId);
    const sessionId = requiredString(body.session_id ?? body.sessionId);

    if (!requestId) {
      return NextResponse.json({ error: "request_id is required" }, { status: 400 });
    }
    if (!sessionId) {
      return NextResponse.json({ error: "session_id is required" }, { status: 400 });
    }

    const result = await generateAiQuestionForTopic({
      requestId,
      sessionId,
      language: body.language ?? "ja",
      currentTopicId: optionalString(
        body.current_topic_id ?? body.currentTopicId,
      ),
      currentTopic: optionalString(body.current_topic ?? body.currentTopic),
      currentTopicTitle: optionalString(
        body.current_topic_title ?? body.currentTopicTitle,
      ),
    });

    // Next keeps this work alive after sending the response, including if the browser leaves.
    // Failures leave the cursor unchanged and can be retried by the next update/finalization.
    if (result.request_status === "completed" && !("idempotent_replay" in result && result.idempotent_replay)) {
      after(async () => {
        try { await runSharedAnalysis(sessionId); }
        catch { console.warn("[shared analysis pending]", { sessionId }); }
        const startedAt = Date.now();
        try {
          const classification = await withLlmTrace({ requestId, sessionId }, () => updateSlotsForTopic({
            sessionId,
            waitForExisting: false,
            topicId: optionalString(body.current_topic_id ?? body.currentTopicId),
            currentTopic: optionalString(body.current_topic ?? body.currentTopic),
            currentTopicTitle: optionalString(body.current_topic_title ?? body.currentTopicTitle),
          }));
          console.info("[ai background classification completed]", {
            requestId, sessionId, outcome: classification.outcome,
            durationMs: Date.now() - startedAt,
            processedUtteranceCount: classification.processedUtteranceIds.length,
          });
        } catch (error) {
          console.error("[ai background classification failed]", {
            requestId, sessionId, durationMs: Date.now() - startedAt,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    }
    return NextResponse.json(result);
  } catch (error) {
    const errorDetails = classifyAiQuestionError(error);
    console.error("[ai next-question failed]", {
      stage: errorDetails.stage,
      category: errorDetails.category,
      error: errorDetails.log,
    });

    return NextResponse.json(
      {
        error: errorDetails.userMessage,
        error_code: errorDetails.category,
      },
      { status: errorDetails.status },
    );
  }
}

function requiredString(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function optionalString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function classifyAiQuestionError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code)
      : null;
  const log = {
    name: error instanceof Error ? error.name : null,
    code,
    message,
  };

  if (code === SESSION_LLM_PROFILE_MISMATCH || message.startsWith("LLM session profile mismatch.")) {
    return { status: 409, category: SESSION_LLM_PROFILE_MISMATCH,
      stage: "session_profile", userMessage: SESSION_LLM_PROFILE_RECOVERY, log };
  }

  if (
    message.includes("slot_processing_in_progress") ||
    message.includes("duplicate_ai_question_request_in_progress")
  ) {
    return {
      status: 409,
      category: "processing_conflict",
      stage: "request_claim",
      userMessage: "Question generation is already in progress.",
      log,
    };
  }

  if (isDatabaseErrorCode(code)) {
    return {
      status: 500,
      category: "database_error",
      stage: "database",
      userMessage: "Question generation could not be saved. Please try again.",
      log,
    };
  }

  if (isAiQuestionGenerationError(message)) {
    return {
      status: 502,
      category: "ai_generation_error",
      stage: "ai_generation",
      userMessage: "Question generation failed. Please try again.",
      log,
    };
  }

  return {
    status: 500,
    category: "unexpected_error",
    stage: "unknown",
    userMessage: "Question generation failed. Please try again.",
    log,
  };
}

function isDatabaseErrorCode(code: string | null) {
  if (code?.startsWith("P")) {
    return true;
  }

  return false;
}

function isAiQuestionGenerationError(message: string) {
  return (
    message.includes("ai_question_generation_failed") ||
    message.includes("ai_question_no_usable_result") ||
    message.includes("ai_question_combined_llm_failed") ||
    message.includes("llm") ||
    message.includes("LLM") ||
    message.includes("OpenAI") ||
    message.includes("fallback") ||
    message.includes("ai_next_action_")
  );
}
