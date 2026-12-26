const idKeys = new Set(["blockedEvidence", "utteranceId", "processedThroughUtteranceId", "sourceRef", "evidence_utterance_ids", "support_for_utterance_id", "sourceUtteranceId", "sourceUtteranceIds", "contextUtteranceIds", "evidenceUtteranceIds",
  "evidenceTextRef", "valueTextRef", "startUtteranceId", "endUtteranceId", "previousRevisionId", "targetUtteranceIds", "unmatchedUtteranceIds"]);
// Request-local, lossless aliases reduce repeated long IDs. Free participant/model text is never rewritten.
export function referenceCodec(input: unknown) {
  const ids = new Set<string>();
  function collect(value: unknown, key = "") {
    if (typeof value === "string") { if (idKeys.has(key)) ids.add(value); return; }
    if (Array.isArray(value)) { value.forEach(item => collect(item, key)); return; }
    if (!value || typeof value !== "object") return;
    const row = value as Record<string, unknown>;
    if (typeof row.id === "string" && (typeof row.text === "string" || typeof row.content === "string")) ids.add(row.id);
    Object.entries(row).forEach(([name, child]) => collect(child, name));
  }
  collect(input);
  const encode = new Map<string, string>(), decode = new Map<string, string>(); let n = 0;
  for (const id of ids) if (id.length > 12) {
    let alias; do { alias = `r${++n}`; } while (ids.has(alias));
    encode.set(id, alias); decode.set(alias, id);
  }
  function map(value: unknown, dictionary: Map<string, string>, key = "", schema = false): unknown {
    if (typeof value === "string") return idKeys.has(key) || key === "id" || schema && key === "enum" ? dictionary.get(value) ?? value : value;
    if (Array.isArray(value)) return value.map(child => map(child, dictionary, key, schema));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, map(child, dictionary, name, schema)]));
  }
  return { encode: <T,>(value: T): T => map(value, encode) as T,
    schema: <T,>(value: T): T => map(value, encode, "", true) as T,
    restore: <T,>(value: T): T => map(value, decode) as T,
    referenceMap: Object.fromEntries(decode) };
}
