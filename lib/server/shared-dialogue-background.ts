import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { describeLlmConfiguration, withLlmTrace } from "../ai/provider";
import { buildSharedSlotCatalog, sharedInputFingerprint, sharedRebuild, sharedBaseConfig, SharedDialogueError } from "../ai/shared-dialogue";
import { sharedAnalysisSettings, sharedContextEnabled } from "../ai/shared-context-config";
import { AI_INPUT_TEXT_VERSION } from "../ai/user-content";
import { extractSharedDialogueInformation, SHARED_EXTRACTION_PROMPT_VERSION } from "../ai/shared-dialogue-extraction";
import { captureSharedDialogueInput, readSharedDialogueSnapshot, saveSharedDialogueAnalysis } from "./shared-dialogue-store";
import { keepProcessingLeaseAlive } from "./processing-lease";

const LEASE_MS = 120000;

export async function markSharedAnalysisPending(sessionId: string, tx: Prisma.TransactionClient) {
  if (!sharedContextEnabled()) return;
  await tx.sharedAnalysisJob.upsert({
    where: { sessionId }, create: { sessionId },
    update: { requestedGeneration: { increment: 1 }, status: "pending" },
  });
}

export async function scheduleSharedAnalysis(sessionId: string) {
  if (!sharedContextEnabled()) return;
  try {
    const { after } = await import("next/server");
    after(async () => {
      try { await runSharedAnalysis(sessionId); }
      catch { console.warn("[shared analysis background failed]", { sessionId }); }
    });
  } catch { console.warn("[shared analysis pending]", { sessionId }); }
}

export async function runSharedAnalysis(sessionId: string) {
  if (!sharedContextEnabled()) return { outcome: "disabled" as const };
  const startedAt = Date.now();
  const result = await withLlmTrace({ sessionId }, () => runOwnedSharedAnalysis(sessionId));
  console.info("[shared analysis]", { sessionId, outcome: result.outcome,
    error: "error" in result ? result.error : null, durationMs: Date.now() - startedAt });
  return result;
}

async function runOwnedSharedAnalysis(sessionId: string) {
  const settings = sharedAnalysisSettings();
  const leaseOwner = randomUUID();
  const now = new Date();
  await prisma.sharedAnalysisJob.upsert({ where: { sessionId }, create: { sessionId }, update: {} });
  const claimed = await prisma.sharedAnalysisJob.updateMany({
    where: { sessionId, OR: [{ leaseOwner: null }, { leaseExpiresAt: { lte: now } }] },
    data: { leaseOwner, leaseExpiresAt: new Date(Date.now() + LEASE_MS), status: "running", attempts: { increment: 1 }, lastError: null },
  });
  if (!claimed.count) return { outcome: "busy" as const };
  const stop = keepProcessingLeaseAlive(() => prisma.sharedAnalysisJob.updateMany({
    where: { sessionId, leaseOwner }, data: { leaseExpiresAt: new Date(Date.now() + LEASE_MS) },
  }));
  let outcome: "pending" | "ready" | "failed" = "pending";
  let lastError: string | null = null;
  try {
    const analysisConfig = { promptVersion: SHARED_EXTRACTION_PROMPT_VERSION, inputTextVersion: AI_INPUT_TEXT_VERSION,
      model: describeLlmConfiguration().dialogue, catalog: sharedInputFingerprint(buildSharedSlotCatalog()),
      batchSize: settings.batchSize, contextCount: settings.contextCount, maxOutputTokens: settings.maxOutputTokens };
    for (let batch = 0; batch <= settings.maxBatches; batch += 1) {
      const generation = await prisma.sharedAnalysisJob.findUniqueOrThrow({ where: { sessionId }, select: { requestedGeneration: true } });
      const captured = await captureSharedDialogueInput(sessionId);
      const previous = captured.basedOnRevision ? await readSharedDialogueSnapshot(sessionId, captured.basedOnRevision) : null;
      const configChanged = previous && sharedInputFingerprint(sharedBaseConfig(previous.version.analysisConfig)) !== sharedInputFingerprint(analysisConfig);
      const priorRebuild = sharedRebuild(previous?.version.analysisConfig);
      const continuing = priorRebuild && !priorRebuild.complete && !configChanged
        && sharedInputFingerprint(captured.sources.slice(0, priorRebuild.targetSourceCount)) === priorRebuild.sourceFingerprint;
      const reanalyse = captured.sourceChanged || Boolean(configChanged) || Boolean(priorRebuild && !priorRebuild.complete && !continuing);
      const rebuild = reanalyse ? { rootRevision: captured.basedOnRevision + 1,
        targetSourceCount: captured.sources.length, sourceFingerprint: captured.sourceFingerprint, complete: false } : priorRebuild;
      const offset = reanalyse ? 0 : previous?.version.sourceCount ?? 0;
      if (offset === captured.sources.length && previous && !reanalyse) {
        // Only mark ready if no write requested more work after this snapshot was read.
        const completed = await prisma.sharedAnalysisJob.updateMany({
          where: { sessionId, leaseOwner, requestedGeneration: generation.requestedGeneration },
          data: { status: "ready", leaseOwner: null, leaseExpiresAt: null },
        });
        if (completed.count) { outcome = "ready"; return { outcome }; }
        continue;
      }
      if (batch === settings.maxBatches) break;
      let end = Math.min(captured.sources.length, offset + settings.batchSize);
      let sources = captured.sources.slice(0, end);
      if (sources.length) {
        const windowStart = Math.max(0, offset - settings.contextCount);
        // Budget/output failures reduce the work unit here, never in the provider/queue.
        // Keep all required preceding context and prior facts; if one target still cannot fit, fail explicitly.
        let extraction;
        while (true) {
          try {
            extraction = await extractSharedDialogueInformation({
              sources: sources.slice(windowStart).map((source, ordinal) => ({ ...source, ordinal })),
              targetUtteranceIds: sources.slice(offset).map(source => source.id),
              existingInformation: (reanalyse ? [] : previous?.current ?? []).map(item => ({ ...item, sourceStale: item.sourceStale })),
              maxInputChars: settings.maxInputChars,
            });
            break;
          } catch (error) {
            if (!(error instanceof SharedDialogueError) || !["shared_input_budget_exceeded", "shared_output_limit",
              "shared_incomplete_response", "shared_analysis_input_budget_exceeded", "shared_extraction_incomplete_coverage",
              "shared_extraction_invalid_schema", "shared_invalid_information", "shared_invalid_slot_assignment", "shared_invalid_evidence_pair",
              "shared_duplicate_revision_update", "shared_extraction_unknown_revision", "shared_extraction_old_information_only"].includes(error.code) || end - offset <= 1) throw error;
            end = offset + Math.max(1, Math.floor((end - offset) / 2));
            sources = captured.sources.slice(0, end);
          }
        }
        const savedConfig = rebuild ? { ...analysisConfig, rebuild: { ...rebuild, complete: end >= rebuild.targetSourceCount } } : analysisConfig;
        await saveSharedDialogueAnalysis({ ...captured, sources, analysisConfig: savedConfig,
          information: extraction.information, leaseOwner });
      } else {
        await saveSharedDialogueAnalysis({ ...captured, sources: [], analysisConfig: rebuild ? { ...analysisConfig, rebuild: { ...rebuild, complete: true } } : analysisConfig, information: [], leaseOwner });
      }
    }
    return { outcome };
  } catch (error) {
    outcome = "failed";
    lastError = error instanceof SharedDialogueError ? error.code : "shared_analysis_failed";
    return { outcome, error: lastError };
  } finally {
    stop();
    await prisma.sharedAnalysisJob.updateMany({ where: { sessionId, leaseOwner },
      data: { status: outcome, lastError, leaseOwner: null, leaseExpiresAt: null } });
  }
}

export async function ensureSharedDialogueCurrent(sessionId: string) {
  if (!sharedContextEnabled()) return;
  const deadline = Date.now() + sharedAnalysisSettings().waitMs;
  while (Date.now() < deadline) {
    const result = await runSharedAnalysis(sessionId);
    if (result.outcome === "ready") return;
    if (result.outcome === "failed") throw new SharedDialogueError(result.error ?? "shared_analysis_failed");
    // A bounded run may save only a prefix. Resume it within the caller's wait budget.
    if (result.outcome === "pending") continue;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new SharedDialogueError("shared_analysis_wait_timeout");
}
