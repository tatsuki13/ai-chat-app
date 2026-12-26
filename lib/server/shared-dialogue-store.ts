import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { toJsonValue } from "../acp-mvp";
import {
  expandEvidencePair, sharedInputFingerprint, sharedRebuild, SharedDialogueError, validateSharedInformation, validateSourceSnapshot,
  type DialogueSource, type EvidencePairInput, type SharedInformationInput,
} from "../ai/shared-dialogue";
import { withConversationLock } from "./conversation-write";

export type SharedAnalysisInput = {
  sessionId: string;
  basedOnRevision: number;
  sources: DialogueSource[];
  analysisConfig: { promptVersion: string; [key: string]: unknown };
  information: SharedInformationInput[];
  leaseOwner?: string;
};

const sourceSelect = {
  id: true, speaker: true, text: true, createdAt: true, updatedAt: true,
  topicId: true, topicIndex: true, startMs: true, endMs: true,
} as const;

async function liveSources(tx: Prisma.TransactionClient, sessionId: string): Promise<DialogueSource[]> {
  const rows = await tx.sessionUtterance.findMany({
    where: { sessionId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: sourceSelect,
  });
  return rows.map((row, ordinal) => ({ ...row, ordinal,
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  }));
}

async function assertSession(tx: Prisma.TransactionClient, sessionId: string) {
  if (!await tx.session.findUnique({ where: { id: sessionId }, select: { id: true } })) {
    throw new SharedDialogueError("shared_session_not_found");
  }
}

function archivedSources(value: Prisma.JsonValue): DialogueSource[] {
  const sources = value as unknown as DialogueSource[];
  validateSourceSnapshot(sources);
  return sources;
}

// Capture only while holding the existing conversation-write lock; release before inference.
export function captureSharedDialogueInput(sessionId: string) {
  return withConversationLock(sessionId, async tx => {
    await assertSession(tx, sessionId);
    const latest = await tx.sharedDialogueVersion.findFirst({ where: { sessionId }, orderBy: { revision: "desc" } });
    const sources = await liveSources(tx, sessionId);
    const prior = latest ? archivedSources(latest.sourceSnapshot) : [];
    return {
      sessionId, basedOnRevision: latest?.revision ?? 0, sources,
      sourceFingerprint: sharedInputFingerprint(sources),
      processedThroughUtteranceId: latest?.processedThroughUtteranceId ?? null,
      sourceChanged: prior.length > sources.length
        || sharedInputFingerprint(prior) !== sharedInputFingerprint(sources.slice(0, prior.length)),
    };
  });
}

// The information rows, evidence pairs, assignments and processed cursor commit as one version.
export function saveSharedDialogueAnalysis(input: SharedAnalysisInput) {
  // Freeze the caller's input before the first await, including nested ID arrays.
  const snapshot = structuredClone(input);
  if (!snapshot.sessionId?.trim() || !Number.isSafeInteger(snapshot.basedOnRevision) || snapshot.basedOnRevision < 0
    || !snapshot.analysisConfig || typeof snapshot.analysisConfig !== "object" || Array.isArray(snapshot.analysisConfig)
    || typeof snapshot.analysisConfig.promptVersion !== "string" || !snapshot.analysisConfig.promptVersion.trim()) {
    throw new SharedDialogueError("shared_invalid_analysis_input");
  }
  validateSharedInformation(snapshot.information, snapshot.sources);
  const sourceFingerprint = sharedInputFingerprint(snapshot.sources);
  const inputKey = sharedInputFingerprint({ sourceFingerprint,
    basedOnRevision: snapshot.basedOnRevision, analysisConfig: snapshot.analysisConfig });
  return withConversationLock(snapshot.sessionId, async tx => {
    await assertSession(tx, snapshot.sessionId);
    if (snapshot.leaseOwner) {
      const owned = await tx.sharedAnalysisJob.updateMany({
        where: { sessionId: snapshot.sessionId, leaseOwner: snapshot.leaseOwner, leaseExpiresAt: { gt: new Date() } },
        data: { updatedAt: new Date() },
      });
      if (!owned.count) throw new SharedDialogueError("shared_analysis_lease_lost");
    }
    const existing = await tx.sharedDialogueVersion.findUnique({
      where: { sessionId_inputKey: { sessionId: snapshot.sessionId, inputKey } },
    });
    if (existing) return { version: existing, replayed: true };
    const latest = await tx.sharedDialogueVersion.findFirst({ where: { sessionId: snapshot.sessionId }, orderBy: { revision: "desc" } });
    if ((latest?.revision ?? 0) !== snapshot.basedOnRevision) throw new SharedDialogueError("shared_revision_conflict");
    const live = await liveSources(tx, snapshot.sessionId);
    if (snapshot.sources.length > live.length
      || sharedInputFingerprint(live.slice(0, snapshot.sources.length)) !== sourceFingerprint) {
      throw new SharedDialogueError("shared_sources_changed");
    }
    // A normal append may extend the processed prefix, never move it backwards.
    // Reanalysis after an edit/deletion uses the complete captured dialogue instead.
    const previousSources = latest ? archivedSources(latest.sourceSnapshot) : [];
    const previousUnchanged = previousSources.length <= live.length
      && sharedInputFingerprint(previousSources) === sharedInputFingerprint(live.slice(0, previousSources.length));
    const rebuild = sharedRebuild(snapshot.analysisConfig);
    const priorRebuild = sharedRebuild(latest?.analysisConfig);
    if (rebuild && (sharedInputFingerprint(live.slice(0, rebuild.targetSourceCount)) !== rebuild.sourceFingerprint
      || rebuild.complete !== (snapshot.sources.length >= rebuild.targetSourceCount)
      || !(rebuild.rootRevision === snapshot.basedOnRevision + 1 || priorRebuild?.rootRevision === rebuild.rootRevision))) {
      throw new SharedDialogueError("shared_sources_changed");
    }
    if (latest && !rebuild && (previousUnchanged ? snapshot.sources.length < previousSources.length : snapshot.sources.length !== live.length)) {
      throw new SharedDialogueError("shared_incomplete_reanalysis");
    }

    const revisions = [];
    for (const update of snapshot.information) {
      let previous = null;
      if (update.previousRevisionId) {
        previous = await tx.sharedInformationRevision.findFirst({
          where: { id: update.previousRevisionId, sessionId: snapshot.sessionId },
        });
        if (!previous) throw new SharedDialogueError("shared_previous_revision_not_found");
        const current = await tx.sharedInformationRevision.findFirst({
          where: { sessionId: snapshot.sessionId, informationId: previous.informationId }, orderBy: { revision: "desc" },
        });
        if (current?.id !== previous.id) throw new SharedDialogueError("shared_information_revision_conflict");
      }
      revisions.push({ update, previous });
    }

    const version = await tx.sharedDialogueVersion.create({ data: {
      sessionId: snapshot.sessionId, revision: snapshot.basedOnRevision + 1, basedOnRevision: snapshot.basedOnRevision,
      inputKey, sourceFingerprint, sourceSnapshot: toJsonValue(snapshot.sources) as Prisma.InputJsonValue,
      sourceCount: snapshot.sources.length, processedThroughUtteranceId: snapshot.sources.at(-1)?.id ?? null,
      analysisConfig: toJsonValue(snapshot.analysisConfig) as Prisma.InputJsonValue,
    } });
    for (const { update, previous } of revisions) {
      await tx.sharedInformationRevision.create({ data: {
        sessionId: snapshot.sessionId, versionId: version.id,
        informationId: previous?.informationId ?? randomUUID(), revision: (previous?.revision ?? 0) + 1,
        content: update.content.trim(), subjectSpeaker: update.subjectSpeaker, relationType: update.relationType,
        previousRevisionId: previous?.id ?? null,
        evidencePairs: { create: update.evidencePairs.map((pair, ordinal) => ({
          ordinal, startUtteranceId: pair.startUtteranceId, endUtteranceId: pair.endUtteranceId,
          contextUtteranceIds: pair.contextUtteranceIds, evidenceUtteranceIds: pair.evidenceUtteranceIds,
        })) },
        slotAssignments: { create: update.slotAssignments },
      } });
    }
    return { version, replayed: false };
  });
}

// Historical reads resolve against the archived source at that version, even after live edits.
export function readSharedDialogueSnapshot(sessionId: string, revision?: number) {
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) {
    throw new SharedDialogueError("shared_invalid_revision");
  }
  return withConversationLock(sessionId, tx => readSharedDialogueSnapshotInTransaction(tx, sessionId, revision));
}

// Allows a read-only monitor to read live sources, job and snapshot under one lock.
export async function readSharedDialogueSnapshotInTransaction(tx: Prisma.TransactionClient, sessionId: string, revision?: number) {
    await assertSession(tx, sessionId);
    const version = await tx.sharedDialogueVersion.findFirst({
      where: { sessionId, ...(revision === undefined ? {} : { revision }) }, orderBy: { revision: "desc" },
    });
    if (!version) {
      if (revision !== undefined) throw new SharedDialogueError("shared_revision_not_found");
      return null;
    }
    const selectedSources = archivedSources(version.sourceSnapshot);
    const rows = await tx.sharedInformationRevision.findMany({
      where: { sessionId, version: { revision: { lte: version.revision } } },
      orderBy: [{ version: { revision: "asc" } }, { revision: "asc" }, { id: "asc" }],
      include: {
        version: { select: { revision: true, sourceSnapshot: true, sourceFingerprint: true } },
        evidencePairs: { orderBy: { ordinal: "asc" } },
        slotAssignments: { orderBy: [{ mainSlotId: "asc" }, { subSlotId: "asc" }] },
      },
    });
    const rebuild = sharedRebuild(version.analysisConfig);
    const history = rows.map(row => {
      const sources = archivedSources(row.version.sourceSnapshot);
      const evidencePairs = row.evidencePairs.map(pair => expandEvidencePair({
        contextUtteranceIds: pair.contextUtteranceIds as string[], evidenceUtteranceIds: pair.evidenceUtteranceIds as string[],
        startUtteranceId: pair.startUtteranceId, endUtteranceId: pair.endUtteranceId,
      } satisfies EvidencePairInput, sources));
      const sourceStale = Boolean(rebuild && row.version.revision < rebuild.rootRevision) || evidencePairs.some(pair => {
        const start = selectedSources.findIndex(source => source.id === pair.startUtteranceId);
        const end = selectedSources.findIndex(source => source.id === pair.endUtteranceId);
        return start < 0 || end < start
          || sharedInputFingerprint(pair.dialogue) !== sharedInputFingerprint(selectedSources.slice(start, end + 1));
      });
      const { version: sourceVersion, ...information } = row;
      return { ...information, evidencePairs, sourceStale,
        sourceRevision: sourceVersion.revision, sourceFingerprint: sourceVersion.sourceFingerprint };
    });
    const byInformationId = new Map<string, typeof history[number]>();
    history.filter(item => !rebuild || item.sourceRevision >= rebuild.rootRevision).forEach(item => byInformationId.set(item.informationId, item));
    const current = [...byInformationId.values()];
    return { version, sources: selectedSources, history, current,
      usableInformation: rebuild && !rebuild.complete ? [] : current.filter(item => !item.sourceStale) };
}
