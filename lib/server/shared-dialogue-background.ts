import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../prisma";
import { describeLlmConfiguration, withLlmTrace } from "../ai/provider";
import { buildSharedSlotCatalog, sharedInputFingerprint, SharedDialogueError } from "../ai/shared-dialogue";
import { sharedAnalysisSettings, sharedContextEnabled } from "../ai/shared-context-config";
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
    const analysisConfig = { promptVersion: SHARED_EXTRACTION_PROMPT_VERSION,
      model: describeLlmConfiguration().dialogue, catalog: sharedInputFingerprint(buildSharedSlotCatalog()),
      batchSize: settings.batchSize, contextCount: settings.contextCount };
    for (let batch = 0; batch <= settings.maxBatches; batch += 1) {
      const generation = await prisma.sharedAnalysisJob.findUniqueOrThrow({ where: { sessionId }, select: { requestedGeneration: true } });
      const captured = await captureSharedDialogueInput(sessionId);
      const previous = captured.basedOnRevision ? await readSharedDialogueSnapshot(sessionId, captured.basedOnRevision) : null;
      const configChanged = previous && sharedInputFingerprint(previous.version.analysisConfig) !== sharedInputFingerprint(analysisConfig);
      const reanalyse = captured.sourceChanged || Boolean(configChanged);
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
      const end = reanalyse ? captured.sources.length : Math.min(captured.sources.length, offset + settings.batchSize);
      const sources = captured.sources.slice(0, end);
      if (sources.length) {
        const windowStart = Math.max(0, offset - settings.contextCount);
        const extraction = await extractSharedDialogueInformation({
          sources: sources.slice(windowStart).map((source, ordinal) => ({ ...source, ordinal })),
          targetUtteranceIds: sources.slice(offset).map(source => source.id),
          existingInformation: (previous?.current ?? []).map(item => ({ ...item, sourceStale: captured.sourceChanged || item.sourceStale })),
          maxInputChars: settings.maxInputChars,
        });
        await saveSharedDialogueAnalysis({ ...captured, sources, analysisConfig,
          information: extraction.information, leaseOwner });
      } else {
        await saveSharedDialogueAnalysis({ ...captured, sources: [], analysisConfig, information: [], leaseOwner });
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
    if (result.outcome === "pending") throw new SharedDialogueError("shared_analysis_incomplete");
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new SharedDialogueError("shared_analysis_wait_timeout");
}
