// Included in analysis and minutes cache keys so masked results are not reused as raw-text results.
export const AI_INPUT_TEXT_VERSION = "raw-text-v1";

// This branch preserves participant text, names and references in AI inputs.
export function buildAIUserContent(payload: unknown, options: boolean | { compact?: boolean } = false): string {
  const compact = typeof options === "boolean" ? options : options.compact;
  return JSON.stringify(payload, null, compact ? undefined : 2);
}
