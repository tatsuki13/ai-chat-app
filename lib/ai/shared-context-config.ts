export function sharedContextEnabled() {
  const value = process.env.ACP_SHARED_CONTEXT?.trim() || "0";
  if (!["0", "1"].includes(value)) throw new Error("ACP_SHARED_CONTEXT must be 0 or 1");
  return value === "1";
}

export function sharedAnalysisSettings() {
  function positive(name: string, fallback: number, max: number) {
    const value = Number(process.env[name]?.trim() || fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`Invalid ${name}`);
    return value;
  }
  return {
    maxOutputTokens: positive("ACP_SHARED_MAX_OUTPUT_TOKENS", 1536, 32768),
    batchSize: positive("ACP_SHARED_BATCH_SIZE", 2, 64),
    contextCount: positive("ACP_SHARED_CONTEXT_COUNT", 16, 256),
    maxBatches: positive("ACP_SHARED_MAX_BATCHES", 8, 128),
    maxInputChars: positive("ACP_SHARED_MAX_INPUT_CHARS", 24000, 1000000),
    waitMs: positive("ACP_SHARED_WAIT_MS", 300000, 3600000),
  };
}
