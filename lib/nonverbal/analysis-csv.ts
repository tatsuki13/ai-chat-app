import type { SessionAnalysisResult } from "./session-analysis";
export function csvCell(value: unknown) {
  if (value == null) return '""';
  let text = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/^[=+\-@\t\r]/.test(text) && typeof value !== "number") text = "'" + text;
  return `"${text.replaceAll('"', '""')}"`;
}
export function toAnalysisCsv(input: { sessionId: string; revision: string; sourceHash: string; result: SessionAnalysisResult }, kind: "summary" | "responses") {
  const { result } = input;
  const common = [input.sessionId, input.revision, input.sourceHash, result.version, result.algorithmVersion, result.settings.countUnit, result.settings.runIds, result.provenance];
  const columns = ["session_id", "analysis_revision", "source_hash", "aggregation_version", "algorithm_version", "count_unit", "run_ids", "provenance"];
  let rows: unknown[][];
  if (kind === "summary") {
    columns.push("scope_key", "role", "detected_nod_count", "listener_nod_count", "candidate_listener_ms", "valid_listener_ms", "nods_per_minute", "coverage_percent", "quality_status", "minimum_coverage_percent");
    rows = [...result.listening.session, ...result.listening.byTopic.flatMap(t => t.summaries)].map(s => [...common, s.scopeKey, s.role, s.detectedNodCount, s.nodCount, s.candidateListenerMs, s.validListenerMs, s.nodsPerMinute, s.coveragePercent, s.quality.status, result.settings.minimumCoveragePercent]);
  } else {
    columns.push("presentation_id", "presentation_kind", "mode", "time_method", "reference_ms", "role", "reaction_kind", "status", "latency_ms", "first_observed_latency_ms", "during_latency_ms", "observable_ms", "observation_coverage_percent", "reaction_window_ms", "unresolved_event_ids");
    rows = result.responses.presentations.flatMap(p => p.roles.flatMap(r => r.reactions.map(v => [...common, p.presentationId, p.kind, p.mode, p.timeMethod, p.referenceMs, r.role, v.kind, v.after.status, v.after.latencyMs, v.after.firstObserved?.latencyMs ?? null, v.firstObservedDuring?.latencyMs ?? null, v.after.observableMs, v.after.observationCoveragePercent, result.settings.reactionWindowMs, v.after.unresolvedEventIds])));
  }
  return [columns, ...rows].map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}
