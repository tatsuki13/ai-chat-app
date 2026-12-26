// Model-facing projection only. Archived source snapshots and question state remain unchanged.
export function compactSharedPrompt(input: unknown): unknown {
  const payload = structuredClone(input) as Record<string, unknown>;
  const memory = payload.shared_dialogue as Record<string, unknown> | undefined;
  if (!memory) return payload;
  function removeRedundantTimes(value: unknown) {
    if (Array.isArray(value)) { value.forEach(removeRedundantTimes); return; }
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (typeof row.id === "string" && typeof row.text === "string" && typeof row.speaker === "string") {
      for (const key of ["created_at", "createdAt", "updatedAt", "start_ms", "end_ms", "startMs", "endMs", "topic_index", "topicIndex"]) delete row[key];
    }
    Object.values(row).forEach(removeRedundantTimes);
  }
  removeRedundantTimes(payload);
  if (Array.isArray(memory.sourceUtterances)) memory.sourceUtterances = memory.sourceUtterances.map(row => {
    const { id, ordinal, speaker, text, topicId } = row;
    return { id, ordinal, speaker, text, topicId };
  });
  for (const key of ["information", "history"]) if (Array.isArray(memory[key])) {
    memory[key] = (memory[key] as Array<Record<string, unknown>>).map(({ informationId: _logicalId, ...item }) => item);
  }
  if (memory.version && typeof memory.version === "object") {
    const { sourceFingerprint: _fingerprint, ...version } = memory.version as Record<string, unknown>;
    memory.version = version;
  }
  return payload;
}
