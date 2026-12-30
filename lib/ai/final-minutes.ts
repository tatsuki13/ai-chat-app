import { createHash } from "node:crypto";
import {
  buildACPMinutesFromStructuredInput, buildFallbackMinutes, renderACPMinutesMarkdown, validateACPMinutes, diagnoseACPMinutes,
  type ACPMinutes, type FinalMinutesResult,
} from "../acp-mvp";
import { generateFinalMinutes as generateBaseline, generateFinalMinutesPart } from "../llm";
import { describeLlmConfiguration } from "./provider";
import { containsEndOfLifeContent } from "./acp-output-safety";
import { sharedDisplayThemes, sharedMinutesInput } from "./shared-dialogue-view";
import { AI_INPUT_TEXT_VERSION } from "./user-content";

const PROMPT_VERSION = "theme-minutes-v7";
type Context = Parameters<typeof generateBaseline>[0];
type Part = Awaited<ReturnType<typeof generateFinalMinutesPart>>;

export class MinutesIncompleteError extends Error {
  constructor(public readonly inputVersion: string, public readonly failedParts: string[]) {
    super("議事録の一部を生成できませんでした。再試行すると保存済みのテーマを利用して再開します。");
    this.name = "MinutesIncompleteError";
  }
}

export async function generateFinalMinutes(context: Context): Promise<FinalMinutesResult> {
  const mode = process.env.ACP_MINUTES_MODE?.trim() || "theme";
  if (mode === "single") {
    if (context.sharedDialogue) throw new Error("Shared context requires ACP_MINUTES_MODE=theme");
    const result = await generateBaseline(context);
    const meta = result.json.acp_minutes_llm_meta;
    if (meta?.llmSucceeded === false || meta?.fallbackUsed === true) {
      const version = createHash("sha256").update(JSON.stringify({ promptVersion: PROMPT_VERSION, inputTextVersion: AI_INPUT_TEXT_VERSION,
        input: result.json.acp_minutes_llm_input, utterances: context.utterances, configuration: describeLlmConfiguration() })).digest("hex");
      console.warn("[minutes validation failed]", { callId: meta.callId ?? null, inputVersion: version,
        partId: "single", attempt: 1, errorType: meta.source === "error" ? "LlmError" : "MinutesValidationError",
        errorCode: meta.errorCode ?? meta.failureReason ?? "minutes_content_rejected", issues: meta.validationIssues ?? [] });
      throw new MinutesIncompleteError(version, ["single"]);
    }
    return result;
  }
  if (mode !== "theme") throw new Error("ACP_MINUTES_MODE must be single or theme");
  if (!context.sessionId) throw new Error("sessionId is required for theme minutes");
  const { loadMinutePart, saveMinutePart } = await import("../server/minute-parts");
  const fallback = buildFallbackMinutes(context.utterances, context.slotStates,
    { id: context.sessionId, participant_code: context.participantCode }, context.subSlotStates ?? []);
  if (context.sharedDialogue) {
    if (context.sharedDialogue.sourceChanged || context.sharedDialogue.pendingUtterances.length || !context.sharedDialogue.version) {
      throw new MinutesIncompleteError("shared_analysis_pending", ["shared_analysis"]);
    }
    fallback.json.shared_dialogue = context.sharedDialogue;
    fallback.json.acp_minutes_llm_input = sharedMinutesInput(context.sharedDialogue);
    fallback.json.themes = sharedDisplayThemes(context.sharedDialogue, fallback.json.acp_minutes_llm_input);
    fallback.json.acp_minutes = buildACPMinutesFromStructuredInput(fallback.json.acp_minutes_llm_input);
  }
  const base = fallback.json.acp_minutes!;
  const extractedInput = fallback.json.acp_minutes_llm_input!;
  // The baseline omits empty themes. The split workflow checkpoints all six, even if empty.
  const input = { ...extractedInput, themes: (Object.keys(base.themes) as Array<keyof ACPMinutes["themes"]>)
    .map(themeId => extractedInput.themes.find(theme => theme.theme_id === themeId) ?? {
      theme_id: themeId, title: base.themes[themeId].title, aspects: [],
    }) };
  fallback.json.acp_minutes_llm_input = input;
  // Exclude generated_at; include dialogue, slot state and generation config to invalidate stale work.
  const configuration = describeLlmConfiguration();
  const inputVersion = createHash("sha256").update(JSON.stringify({
    promptVersion: PROMPT_VERSION, inputTextVersion: AI_INPUT_TEXT_VERSION, input, utterances: context.utterances,
    ...(!context.sharedDialogue ? {
      slots: context.slotStates.map(({ updated_at: _time, ...state }) => state),
      subSlots: (context.subSlotStates ?? []).map(({ updatedAt: _time, ...state }) => state),
    } : {}),
    model: configuration.minutes, localOnly: configuration.localOnly,
    ...(context.sharedDialogue ? { sharedDialogue: context.sharedDialogue } : {}),
  })).digest("hex");
  const narratives: NonNullable<ACPMinutes["narratives"]> = {};
  const failed: string[] = [];
  const endOfLifeMentioned = context.utterances.some(item => containsEndOfLifeContent(item.text));

  const maxAttempts = Number(process.env.ACP_MINUTES_PART_MAX_ATTEMPTS ?? "2");
  const deadlineMs = Number(process.env.ACP_MINUTES_PART_DEADLINE_MS ?? "300000");
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 4
    || !Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > 3600000) throw new Error("invalid_minutes_retry_config");
  const retryableParts = new Set<string>();
  const feedback = new Map<string, ReturnType<typeof diagnoseACPMinutes>>();
  async function runPart(partId: string, themeId?: keyof ACPMinutes["themes"]): Promise<Part | null> {
    const deadlineAt = Date.now() + deadlineMs;
    for (let attempt = 1; attempt <= maxAttempts && Date.now() < deadlineAt; attempt++) {
      retryableParts.delete(partId);
      const result = await runPartOnce(partId, themeId, attempt, deadlineAt);
      if (result) return result;
      if (!retryableParts.has(partId)) break;
    }
    failed.push(partId);
    return null;
  }
  async function runPartOnce(partId: string, themeId: keyof ACPMinutes["themes"] | undefined, attempt: number, deadlineAt: number): Promise<Part | null> {
    const stored = await loadMinutePart(context.sessionId!, inputVersion, partId);
    if (stored) return stored as unknown as Part;
    let result: Part;
    let diagnostics: ReturnType<typeof diagnoseACPMinutes> = [];
    try {
      // Summary may cite only evidence used in the six completed narratives.
      const usedIds = new Set(Object.values(narratives).flatMap(theme => Object.values(theme ?? {})
        .flatMap(section => (Array.isArray(section) ? section : section ? [section] : [])
          .flatMap(item => item.sourceUtteranceIds))));
      const minutes = themeId ? fallback : { ...fallback, json: { ...fallback.json,
        acp_minutes_llm_input: { ...input, themes: input.themes.map(theme => ({ ...theme,
          aspects: theme.aspects.map(aspect => ({ ...aspect,
            evidence: aspect.evidence.filter(e => e.sourceUtteranceId && usedIds.has(e.sourceUtteranceId)),
          })),
        })) },
      } };
      result = await generateFinalMinutesPart({ minutes, themeId, narratives, endOfLifeMentioned, regenerationCount: attempt - 1, deadlineAt, validationFeedback: feedback.get(partId) });
      diagnostics = diagnoseACPMinutes(result.content, minutes.json.acp_minutes_llm_input!);
      assertReferences(result.content, minutes.json.acp_minutes_llm_input!, themeId);
      if (diagnostics.length) throw new Error("minutes_part_rejected_narrative");
      const scopedInput = { ...input, themes: input.themes.filter(theme => !themeId || theme.theme_id === themeId) };
      const normalized = validateACPMinutes({ ...base, ...result.content }, scopedInput)!;
      if (themeId) {
        const raw = (result.content.narratives as NonNullable<ACPMinutes["narratives"]>)[themeId]!;
        const accepted = normalized.narratives?.[themeId];
        // The legacy validator supplies fallback text. A checkpoint must contain only accepted LLM text.
        for (const [field, value] of Object.entries(raw)) {
          const sections = (Array.isArray(value) ? value : value ? [value] : []);
          const candidate = accepted?.[field as keyof typeof accepted];
          const validated = Array.isArray(candidate) ? candidate : candidate ? [candidate] : [];
          if (sections.some(section => !validated.some(item => item.text === section.text.trim()))) {
            throw new Error("minutes_part_rejected_narrative");
          }
        }
      } else {
        const raw = result.content.overall_summary as ACPMinutes["overall_summary"];
        for (const field of ["core_values", "cross_theme_connections", "undecided_things"] as const) {
          if (raw[field].some(item => !normalized.overall_summary[field].some(candidate => candidate.text === item.text.trim()))) {
            throw new Error("minutes_part_rejected_summary");
          }
        }
      }
    } catch (error) {
      // Avoid storing raw participant text or model output in error messages.
      const knownErrors = ["parse_error", "api_error", "missing_api_key", "minutes_part_invalid_schema",
        "minutes_part_invalid_evidence", "minutes_part_invalid_aspect", "minutes_part_rejected_narrative", "minutes_part_rejected_summary"];
      const reason = error instanceof Error && knownErrors.includes(error.message) ? error.message : "generation_or_validation_failed";
      const cause = error as { code?: unknown; name?: unknown; callId?: unknown; issues?: typeof diagnostics };
      const safeCode = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(value) ? value : null;
      const diagnostic = { attempt, callId: result!?.meta?.callId ?? safeCode(cause.callId), inputVersion, partId,
        errorType: safeCode(cause.name), errorCode: safeCode(cause.code) ?? reason, issues: diagnostics.length ? diagnostics : cause.issues ?? [] };
      feedback.set(partId, diagnostic.issues);
      console.warn("[minutes validation failed]", diagnostic);
      await saveMinutePart({ sessionId: context.sessionId!, inputVersion, partId, error: reason, diagnostic });
      if (knownErrors.includes(reason) && !["input_budget_exceeded", "tokenizer_unavailable"].includes(String(cause.code))) retryableParts.add(partId);
      return null;
    }
    // A persistence error must abort, never be mistaken for a saved checkpoint.
    const saved = await saveMinutePart({ sessionId: context.sessionId!, inputVersion, partId, content: result });
    return saved as unknown as Part;
  }

  for (const theme of input.themes) {
    const part = await runPart(theme.theme_id, theme.theme_id);
    if (part) {
      narratives[theme.theme_id] = (part.content.narratives as ACPMinutes["narratives"])?.[theme.theme_id];
    }
  }
  if (failed.length) throw new MinutesIncompleteError(inputVersion, failed);
  const summary = await runPart("overall_summary");
  if (!summary) throw new MinutesIncompleteError(inputVersion, failed);
  const minutes = validateACPMinutes({ ...base, narratives, overall_summary: summary.content.overall_summary }, input)!;
  minutes.narratives = narratives;
  return {
    markdown: renderACPMinutesMarkdown(minutes, fallback.json.generated_at, { includeNarratives: true }),
    json: { ...fallback.json, acp_minutes: minutes,
      acp_minutes_generation: { mode: "theme", inputVersion, promptVersion: PROMPT_VERSION,
        partIds: [...input.themes.map(theme => theme.theme_id), "overall_summary"], configuration: configuration.minutes },
      acp_minutes_llm_meta: { source: summary.meta.source, llmSucceeded: true,
        narrativeGenerationStatus: "success", fallbackUsed: false },
    },
  };
}

function assertReferences(value: unknown, input: NonNullable<FinalMinutesResult["json"]["acp_minutes_llm_input"]>, themeId?: string) {
  const themes = input.themes.filter(theme => !themeId || theme.theme_id === themeId);
  const utteranceIds = new Set(themes.flatMap(theme => theme.aspects.flatMap(aspect => aspect.evidence.map(e => e.sourceUtteranceId))));
  const aspectIds = new Set(themes.flatMap(theme => theme.aspects.map(aspect => aspect.aspect_id)));
  function visit(item: unknown) {
    if (!item || typeof item !== "object") return;
    const row = item as Record<string, unknown>;
    if (typeof row.text === "string" && row.text.trim()) {
      if (!Array.isArray(row.sourceUtteranceIds) || !row.sourceUtteranceIds.length ||
          row.sourceUtteranceIds.some(id => typeof id !== "string" || !utteranceIds.has(id))) {
        throw new Error("minutes_part_invalid_evidence");
      }
      if (Array.isArray(row.sourceAspectIds) && row.sourceAspectIds.some(id => !aspectIds.has(String(id)))) {
        throw new Error("minutes_part_invalid_aspect");
      }
    }
    Object.values(row).forEach(visit);
  }
  visit(value);
}
