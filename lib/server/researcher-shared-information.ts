import { sharedContextEnabled } from "../ai/shared-context-config";
import { AI_INPUT_TEXT_VERSION } from "../ai/user-content";
import { dialogueSourcesFromRows, sharedMemoryFromSnapshot } from "../ai/shared-dialogue-view";
import { sharedInputFingerprint, sharedRebuild, sharedBaseConfig } from "../ai/shared-dialogue";
import { withConversationLock } from "./conversation-write";
import { readSharedDialogueSnapshotInTransaction } from "./shared-dialogue-store";
import { NonverbalError } from "../nonverbal/storage-protocol";

// No scheduling, inference, retries, or job writes on this read path.
export function readResearcherSharedInformation(sessionId: string) {
  return withConversationLock(sessionId, async tx => {
    if (!await tx.session.findUnique({ where: { id: sessionId }, select: { id: true } })) {
      throw new NonverbalError("対話が見つかりません。", 404);
    }
    const enabled = sharedContextEnabled();
    if (!enabled) return { sessionId, enabled, state: "disabled" as const };
    const snapshot = await readSharedDialogueSnapshotInTransaction(tx, sessionId);
    const rows = await tx.sessionUtterance.findMany({ where: { sessionId }, select: {
      id: true, speaker: true, text: true, topicId: true, topicIndex: true,
      startMs: true, endMs: true, createdAt: true, updatedAt: true,
    } });
    const sources = dialogueSourcesFromRows(rows);
    const memory = sharedMemoryFromSnapshot(snapshot, sources, AI_INPUT_TEXT_VERSION);
    const job = await tx.sharedAnalysisJob.findUnique({ where: { sessionId } });
    const rebuilding = sharedRebuild(snapshot?.version.analysisConfig)?.complete === false;
    const running = Boolean(job?.leaseOwner && job.leaseExpiresAt && job.leaseExpiresAt.getTime() > Date.now());
    const state = running ? "running" : job?.status === "failed" ? "failed"
      : job?.status === "pending" || job?.status === "running" || memory.pendingUtterances.length > 0 && !!snapshot ? "pending"
      : job?.status === "ready" || snapshot ? "ready" : "not_started";
    // Rebuild checkpoints have a real processed prefix even while all facts are
    // withheld by the shared memory availability rule. Count only a verified prefix.
    const rebuildPrefix = rebuilding && snapshot && snapshot.version.sourceCount <= sources.length
      && sharedBaseConfig(snapshot.version.analysisConfig).inputTextVersion === AI_INPUT_TEXT_VERSION
      && sharedInputFingerprint(sources.slice(0, snapshot.version.sourceCount)) === snapshot.version.sourceFingerprint;
    const processedCount = rebuildPrefix ? snapshot.version.sourceCount : sources.length - memory.pendingUtterances.length;
    const pendingIds = new Set(sources.slice(processedCount).map(source => source.id));
    const pendingUtterances = memory.pendingUtterances.filter(source => pendingIds.has(source.id));
    const currentIds = new Set(memory.information.map(item => item.id));
    // Explicit allowlist: no model configuration, credentials or lease tokens leave the server.
    const history = (snapshot?.history ?? []).map(item => ({
      id: item.id, informationId: item.informationId, revision: item.revision,
      content: item.content, subjectSpeaker: item.subjectSpeaker, relationType: item.relationType,
      previousRevisionId: item.previousRevisionId, sourceRevision: item.sourceRevision,
      sourceStale: memory.sourceChanged || item.sourceStale, current: currentIds.has(item.id),
      createdAt: item.createdAt.toISOString(),
      slotAssignments: item.slotAssignments.map(({ mainSlotId, subSlotId }) => ({ mainSlotId, subSlotId })),
      evidencePairs: item.evidencePairs,
    }));
    return { sessionId, enabled, state, reanalysing: memory.sourceChanged || rebuilding,
      failure: state === "failed" ? "背景分析に失敗しました。保存済みの処理状態を確認してください。" : null,
      version: snapshot ? { revision: snapshot.version.revision, savedAt: snapshot.version.createdAt.toISOString(),
        available: !memory.sourceChanged, processedThroughUtteranceId: memory.version?.processedThroughUtteranceId ?? null,
        informationChangeCount: snapshot.history.filter(item => item.sourceRevision === snapshot.version.revision).length } : null,
      processedCount, pendingCount: pendingUtterances.length, pendingUtterances,
      processedThroughUtteranceId: sources[processedCount - 1]?.id ?? null,
      history,
    };
  });
}
export type ResearcherSharedInformation = Awaited<ReturnType<typeof readResearcherSharedInformation>>;
