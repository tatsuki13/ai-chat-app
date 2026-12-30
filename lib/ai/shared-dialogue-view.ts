import {
  buildACPMinutesFromStructuredInput, DISCUSSION_TOPICS, normalizeConversationSpeaker,
  type ACPAspectEvidence, type ACPMinutesLLMInput, type ConversationUtterance, type ThemeMinutesItem,
} from "../acp-mvp";
import { sharedRebuild, sharedInputFingerprint, type DialogueSource, type expandEvidencePair } from "./shared-dialogue";
import type { readSharedDialogueSnapshot } from "../server/shared-dialogue-store";

type StoredSnapshot = NonNullable<Awaited<ReturnType<typeof readSharedDialogueSnapshot>>>;
export type SharedMemoryInformation = {
  id: string; informationId: string; revision: number; content: string; subjectSpeaker: string;
  relationType: string; previousRevisionId: string | null; sourceRevision: number; sourceStale: boolean;
  slotAssignments: Array<{ mainSlotId: string; subSlotId: string }>;
  evidencePairs: Array<ReturnType<typeof expandEvidencePair>>;
};
export type SharedDialogueMemory = {
  version: { id: string; revision: number; sourceFingerprint: string; processedThroughUtteranceId: string | null } | null;
  sourceChanged: boolean;
  information: SharedMemoryInformation[];
  history: SharedMemoryInformation[];
  pendingUtterances: ConversationUtterance[];
};

export function dialogueSourcesFromRows(rows: Array<{
  id: string; speaker: string; text: string; topicId: string | null; topicIndex: number | null;
  startMs: number | null; endMs: number | null; createdAt: Date; updatedAt: Date;
}>): DialogueSource[] {
  return [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((row, ordinal) => ({ id: row.id, ordinal, speaker: row.speaker, text: row.text,
      topicId: row.topicId, topicIndex: row.topicIndex, startMs: row.startMs, endMs: row.endMs,
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() }));
}

export function sharedMemoryFromSnapshot(snapshot: StoredSnapshot | null, sources: DialogueSource[], expectedInputTextVersion?: string): SharedDialogueMemory {
  const config = snapshot?.version.analysisConfig;
  const textVersionChanged = expectedInputTextVersion !== undefined && (!config || typeof config !== "object"
    || Array.isArray(config) || config.inputTextVersion !== expectedInputTextVersion);
  const sourceChanged = Boolean(snapshot && (textVersionChanged || sharedRebuild(snapshot.version.analysisConfig)?.complete === false || snapshot.version.sourceCount > sources.length
    || sharedInputFingerprint(sources.slice(0, snapshot.version.sourceCount)) !== snapshot.version.sourceFingerprint));
  const information = (item: StoredSnapshot["history"][number]): SharedMemoryInformation => ({
    id: item.id, informationId: item.informationId, revision: item.revision,
    content: item.content, subjectSpeaker: item.subjectSpeaker, relationType: item.relationType,
    previousRevisionId: item.previousRevisionId, sourceRevision: item.sourceRevision, sourceStale: item.sourceStale,
    slotAssignments: item.slotAssignments.map(({ mainSlotId, subSlotId }) => ({ mainSlotId, subSlotId })),
    evidencePairs: item.evidencePairs,
  });
  const offset = sourceChanged ? 0 : snapshot?.version.sourceCount ?? 0;
  return {
    version: snapshot ? { id: snapshot.version.id, revision: snapshot.version.revision,
      sourceFingerprint: snapshot.version.sourceFingerprint, processedThroughUtteranceId: snapshot.version.processedThroughUtteranceId } : null,
    sourceChanged,
    information: sourceChanged ? [] : (snapshot?.usableInformation ?? []).map(information),
    history: sourceChanged ? [] : (snapshot?.history ?? []).map(information),
    pendingUtterances: sources.slice(offset).map(source => ({ id: source.id,
      speaker: normalizeConversationSpeaker(source.speaker), original_speaker: source.speaker,
      text: source.text, topic_id: source.topicId, topic_index: source.topicIndex,
      start_ms: source.startMs, end_ms: source.endMs, created_at: source.createdAt })),
  };
}

export function sharedMemorySources(memory?: SharedDialogueMemory) {
  return (memory?.history ?? []).filter(item => !item.sourceStale).flatMap(item => item.evidencePairs
    .flatMap(pair => [...pair.context, ...pair.evidence]));
}

export function sharedMemoryPrompt(memory: SharedDialogueMemory, themeIds?: Set<string>) {
  const relevant = (item: SharedMemoryInformation) => !item.sourceStale
    && (!themeIds || item.slotAssignments.some(slot => themeIds.has(slot.mainSlotId)));
  const current = memory.information.filter(relevant);
  const currentIds = new Set(current.map(item => item.id));
  const historical = memory.history.filter(item => relevant(item) && !currentIds.has(item.id));
  const sources = new Map<string, DialogueSource>();
  const compact = (item: SharedMemoryInformation) => ({ ...item,
    evidencePairs: item.evidencePairs.map(pair => {
      pair.dialogue.forEach(source => sources.set(source.id, source));
      return { contextUtteranceIds: pair.contextUtteranceIds, evidenceUtteranceIds: pair.evidenceUtteranceIds,
        startUtteranceId: pair.startUtteranceId, endUtteranceId: pair.endUtteranceId };
    }),
  });
  const information = current.map(compact), history = historical.map(compact);
  return { version: memory.version, sourceChanged: memory.sourceChanged, information, history,
    sourceUtterances: [...sources.values()].sort((a, b) => a.ordinal - b.ordinal) };
}

export function sharedMinutesInput(memory: SharedDialogueMemory): ACPMinutesLLMInput {
  const currentIds = new Set(memory.information.map(item => item.id));
  const items = memory.history.filter(item => !item.sourceStale);
  return {
    title: "これからの暮らしと大切にしたいこと", recordType: "acp_discussion_record_input",
    themes: DISCUSSION_TOPICS.map(topic => ({
      theme_id: topic.id as keyof ReturnType<typeof buildACPMinutesFromStructuredInput>["themes"], title: topic.title,
      aspects: topic.aspects.flatMap(aspect => {
        const relevant = items.filter(item => item.slotAssignments.some(slot => slot.mainSlotId === topic.id && slot.subSlotId === aspect.id));
        if (!relevant.length) return [];
        const evidence: ACPAspectEvidence[] = relevant.flatMap(item => item.evidencePairs.flatMap(pair => pair.evidence.map(source => ({
          value: item.content, evidence: source.text,
          speaker: normalizeConversationSpeaker(source.speaker) === "elder" ? "本人" as const : "家族" as const,
          sourceUtteranceId: source.id, sourceTopicId: source.topicId ?? undefined,
          isHistorical: !currentIds.has(item.id), informationRevisionId: item.id,
        }))));
        return [{ aspect_id: aspect.id === "timing" && topic.id === "care_support" ? "support_condition" : aspect.id,
          label: aspect.label, priority: aspect.priority, status: "filled" as const, evidence }];
      }),
    })),
  };
}

// Keep the existing minutes screen's evidence-card format backed by the same shared facts.
export function sharedDisplayThemes(memory: SharedDialogueMemory, input: ACPMinutesLLMInput): ThemeMinutesItem[] {
  return DISCUSSION_TOPICS.map(topic => {
    const inputTheme = input.themes.find(theme => theme.theme_id === topic.id);
    const current = memory.information.filter(item => item.slotAssignments.some(slot => slot.mainSlotId === topic.id));
    const aspects = topic.aspects.map(aspect => {
      const id = aspect.id === "timing" && topic.id === "care_support" ? "support_condition" : aspect.id;
      const evidence = inputTheme?.aspects.find(item => item.aspect_id === id)?.evidence ?? [];
      return { aspect_id: id, label: aspect.label, priority: aspect.priority,
        status: evidence.some(item => !item.isHistorical) ? "filled" as const : "empty" as const,
        evidence: evidence.map(item => ({ themeId: topic.id, aspectId: id,
          evidenceUtteranceId: item.sourceUtteranceId, evidenceText: item.evidence ?? item.value,
          speaker: item.speaker === "本人" ? "elder" : "caregiver", sourceTopicId: item.sourceTopicId, inferred: false })),
      };
    });
    return { theme_id: topic.id, title: topic.title, level: topic.level, response_state: null,
      summary: [...new Set(current.map(item => item.content))].join("\n"),
      evidence_utterance: [...new Set(aspects.flatMap(aspect => aspect.evidence.map(item => item.evidenceText)))].join("\n"), aspects };
  });
}

// Repeated raw utterances become ID references; all original fields other than text remain at their original paths.
export function deduplicateDialoguePayload(value: unknown): unknown {
  const sources = new Map<string, { id: string; text: string }>();
  function visit(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(visit);
    if (!item || typeof item !== "object") return item;
    const row = item as Record<string, unknown>;
    const next = Object.fromEntries(Object.entries(row).map(([key, child]) => [key, visit(child)]));
    if (typeof row.id === "string" && typeof row.text === "string") {
      const previous = sources.get(row.id);
      if (previous && previous.text !== row.text) throw new Error("conflicting_prompt_source");
      sources.set(row.id, { id: row.id, text: row.text });
      delete next.text;
      next.sourceRef = row.id;
    }
    return next;
  }
  const payload = visit(value);
  return { ...(payload as Record<string, unknown>), sourceUtterances: [...sources.values()],
    sourceReferenceRule: "sourceRefはsourceUtterancesのidを参照する。原文・話者・文脈と根拠の組を対応させて読む。" };
}
