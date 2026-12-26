import { createHash } from "node:crypto";
import { getSubSlotDefinitions, DISCUSSION_TOPICS } from "../acp-mvp";

export type DialogueSource = {
  id: string;
  ordinal: number;
  speaker: string;
  text: string;
  topicId: string | null;
  topicIndex: number | null;
  startMs: number | null;
  endMs: number | null;
  createdAt: string;
  updatedAt: string;
};

export type EvidencePairInput = {
  contextUtteranceIds: string[];
  evidenceUtteranceIds: string[];
  startUtteranceId: string;
  endUtteranceId: string;
};

export type SharedInformationInput = {
  content: string;
  subjectSpeaker: "elder" | "caregiver" | "unknown";
  relationType: "initial" | "supplements" | "corrects" | "changes" | "unresolved";
  previousRevisionId: string | null;
  slotAssignments: Array<{ mainSlotId: string; subSlotId: string }>;
  evidencePairs: EvidencePairInput[];
};

export class SharedDialogueError extends Error {
  constructor(public readonly code: string, public readonly issues?: Array<{ path: string; rule: string }>) { super(code); this.name = "SharedDialogueError"; }
}

// Lossless factoring of repeated definition text keeps all six themes within a smaller prompt.
export function buildSharedSlotCatalog() {
  const fields = ["description", "completeCriteria", "partialCriteria", "exclusionCriteria"] as const;
  const templates: string[] = [];
  const topics = DISCUSSION_TOPICS.map(topic => ({ id: topic.id, title: topic.title }));
  const slots = getSubSlotDefinitions().map(definition => {
    const title = topics.find(topic => topic.id === definition.mainSlotId)!.title;
    return { id: definition.id, mainSlotId: definition.mainSlotId, label: definition.label,
      completionRule: definition.completionRule,
      templates: fields.map(field => {
        const value = definition[field];
        if (value === undefined) return null;
        const template = value.split(definition.label).join("{項目}").split(title).join("{テーマ}");
        let index = templates.indexOf(template);
        if (index < 0) { index = templates.length; templates.push(template); }
        return index;
      }),
    };
  });
  return { topics, fields, templates, slots };
}

export function sharedInputFingerprint(value: unknown) {
  // Stable key order, including JSON loaded back from PostgreSQL's jsonb representation.
  function canonical(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(canonical);
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item)
      .filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, value]) => [key, canonical(value)]));
    return item;
  }
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

export function validateSourceSnapshot(sources: DialogueSource[]) {
  if (!Array.isArray(sources)) throw new SharedDialogueError("shared_invalid_source_snapshot");
  const ids = new Set<string>();
  sources.forEach((source, index) => {
    if (!source || typeof source !== "object" || typeof source.id !== "string" || !source.id.trim()
      || ids.has(source.id) || source.ordinal !== index || typeof source.speaker !== "string"
      || !source.speaker.trim() || typeof source.text !== "string"
      || ![source.createdAt, source.updatedAt].every(value => typeof value === "string" && !Number.isNaN(Date.parse(value)))) {
      throw new SharedDialogueError("shared_invalid_source_snapshot");
    }
    ids.add(source.id);
  });
}

export function validateSharedInformation(updates: SharedInformationInput[], sources: DialogueSource[]) {
  validateSourceSnapshot(sources);
  if (!Array.isArray(updates)) throw new SharedDialogueError("shared_invalid_information");
  const sourceIndex = new Map(sources.map((source, index) => [source.id, index]));
  const definitions = new Set(getSubSlotDefinitions().map(item => `${item.mainSlotId}/${item.id}`));
  const priorIds = new Set<string>();
  for (const [updateIndex, update] of updates.entries()) {
    if (!update || typeof update.content !== "string" || !update.content.trim()
      || !["elder", "caregiver", "unknown"].includes(update.subjectSpeaker)
      || !["initial", "supplements", "corrects", "changes", "unresolved"].includes(update.relationType)
      || (update.relationType === "initial" ? update.previousRevisionId !== null
        : typeof update.previousRevisionId !== "string" || !update.previousRevisionId.trim())) {
      throw new SharedDialogueError("shared_invalid_information", [{ path: `information[${updateIndex}]`, rule: !update || typeof update.content !== "string" || !update.content.trim() ? "content_required" : "subject_or_relation_reference" }]);
    }
    if (update.previousRevisionId) {
      if (priorIds.has(update.previousRevisionId)) throw new SharedDialogueError("shared_duplicate_revision_update", [{ path: `information[${updateIndex}].previousRevisionId`, rule: "duplicate_revision_update" }]);
      priorIds.add(update.previousRevisionId);
    }
    if (!Array.isArray(update.slotAssignments) || !update.slotAssignments.length
      || update.slotAssignments.some(slot => !slot || !definitions.has(`${slot.mainSlotId}/${slot.subSlotId}`))
      || new Set(update.slotAssignments.map(slot => `${slot.mainSlotId}/${slot.subSlotId}`)).size !== update.slotAssignments.length) {
      throw new SharedDialogueError("shared_invalid_slot_assignment", [{ path: `information[${updateIndex}].slotAssignments`, rule: "slot_pair_or_duplicate" }]);
    }
    if (!Array.isArray(update.evidencePairs) || !update.evidencePairs.length) throw new SharedDialogueError("shared_evidence_required");
    for (const [pairIndex, pair] of update.evidencePairs.entries()) {
      if (!pair) throw new SharedDialogueError("shared_invalid_evidence_pair", [{ path: `information[${updateIndex}].evidencePairs[${pairIndex}]`, rule: "evidence_range_or_reference" }]);
      const start = sourceIndex.get(pair.startUtteranceId), end = sourceIndex.get(pair.endUtteranceId);
      const lists = [pair.contextUtteranceIds, pair.evidenceUtteranceIds];
      if (start === undefined || end === undefined || start > end
        || lists.some(ids => !Array.isArray(ids) || new Set(ids).size !== ids.length)
        || !pair.evidenceUtteranceIds.length
        || lists.flat().some(id => typeof id !== "string" || !sourceIndex.has(id)
          || sourceIndex.get(id)! < start || sourceIndex.get(id)! > end)) {
        throw new SharedDialogueError("shared_invalid_evidence_pair", [{ path: `information[${updateIndex}].evidencePairs[${pairIndex}]`, rule: "evidence_range_or_reference" }]);
      }
    }
  }
}

export function expandEvidencePair(pair: EvidencePairInput, sources: DialogueSource[]) {
  const byId = new Map(sources.map(source => [source.id, source]));
  const start = sources.findIndex(source => source.id === pair.startUtteranceId);
  const end = sources.findIndex(source => source.id === pair.endUtteranceId);
  if (start < 0 || end < start || [...pair.contextUtteranceIds, ...pair.evidenceUtteranceIds].some(id => !byId.has(id))) {
    throw new SharedDialogueError("shared_invalid_saved_evidence");
  }
  return {
    ...pair,
    context: pair.contextUtteranceIds.map(id => byId.get(id)!),
    evidence: pair.evidenceUtteranceIds.map(id => byId.get(id)!),
    dialogue: sources.slice(start, end + 1),
  };
}

export type SharedRebuild = { rootRevision: number; targetSourceCount: number; sourceFingerprint: string; complete: boolean };
export function sharedRebuild(config: unknown): SharedRebuild | null {
  const value = (config as { rebuild?: SharedRebuild } | null)?.rebuild;
  return value && Number.isSafeInteger(value.rootRevision) && value.rootRevision > 0
    && Number.isSafeInteger(value.targetSourceCount) && value.targetSourceCount >= 0
    && typeof value.sourceFingerprint === "string" && typeof value.complete === "boolean" ? value : null;
}
export function sharedBaseConfig(config: unknown) {
  const { rebuild: _rebuild, ...base } = (config ?? {}) as Record<string, unknown>;
  return base;
}

export function compactSharedSlotCatalog() {
  const catalog = buildSharedSlotCatalog();
  const completionRules: Array<(typeof catalog.slots)[number]["completionRule"]> = [];
  const keys: string[] = [];
  const slots = catalog.slots.map(({ mainSlotId, completionRule, ...slot }) => {
    const key = JSON.stringify(completionRule); let index = keys.indexOf(key);
    if (index < 0) { index = keys.length; keys.push(key); completionRules.push(completionRule); }
    return { ...slot, topicRef: catalog.topics.findIndex(topic => topic.id === mainSlotId), completionRuleRef: index };
  });
  return { ...catalog, slots, completionRules };
}
