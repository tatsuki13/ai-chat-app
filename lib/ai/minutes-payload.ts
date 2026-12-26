// Lossless text factoring for repeated aspect evidence. Conflicting renderings remain explicit.
export function compactMinutesPayload(input: unknown): unknown {
  const texts = new Map<string, string>();
  function visit(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    const row = value as Record<string, unknown>;
    const next = Object.fromEntries(Object.entries(row).map(([key, child]) => [key, visit(child)]));
    if (typeof row.id === "string" && typeof row.text === "string" && typeof row.speaker === "string") {
      const previous = texts.get(row.id);
      if (previous === undefined || previous === row.text) {
        texts.set(row.id, row.text); delete next.text; next.evidenceTextRef = row.id;
      }
    }
    if (typeof row.sourceUtteranceId === "string" && typeof row.evidence === "string") {
      const previous = texts.get(row.sourceUtteranceId);
      if (previous === undefined || previous === row.evidence) {
        texts.set(row.sourceUtteranceId, row.evidence);
        delete next.evidence;
        next.evidenceTextRef = row.sourceUtteranceId;
        if (row.value === row.evidence) { delete next.value; next.valueTextRef = row.sourceUtteranceId; }
      }
    }
    return next;
  }
  const payload = visit(input) as Record<string, unknown>;
  if (payload.completed_narratives && typeof payload.completed_narratives === "object") {
    payload.completed_narratives = Object.fromEntries(Object.entries(payload.completed_narratives).map(([theme, sections]) =>
      [theme, Object.fromEntries(Object.entries(sections as Record<string, unknown>).filter(([, value]) => value !== null && (!Array.isArray(value) || value.length > 0)))]));
  }
  return { ...payload, evidenceTexts: [...texts].map(([sourceUtteranceId, text]) => ({ sourceUtteranceId, text })),
    evidenceReferenceRule: "evidenceTextRef/valueTextRefはevidenceTextsのsourceUtteranceIdから同じ原文を参照する。話者・条件・履歴属性と対応させて読む。" };
}
