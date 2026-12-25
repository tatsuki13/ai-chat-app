const model = "gemma4:26b-a4b-it-q4_K_M";

export function configureLocalLlm(name = "gemma26") {
  if (name !== "gemma26") throw new Error("Only the gemma26 profile is supported on local");
  const concurrency = process.env.ACP_OLLAMA_MAX_CONCURRENCY?.trim() || "1";
  if (!["1", "2"].includes(concurrency)) throw new Error("ACP_OLLAMA_MAX_CONCURRENCY must be 1 or 2");
  delete process.env.ACP_OLLAMA_DIALOGUE_DIGEST;
  delete process.env.ACP_OLLAMA_MINUTES_DIGEST;
  Object.assign(process.env, {
    DB_PROVIDER: "local",
    DB_LOCAL_ONLY: "1",
    LLM_PROVIDER: "ollama",
    LLM_DIALOGUE_PROVIDER: "ollama",
    LLM_MINUTES_PROVIDER: "ollama",
    LLM_LOCAL_ONLY: "1",
    OPENAI_API_KEY: "",
    NEXT_TELEMETRY_DISABLED: "1",
    ACP_OLLAMA_MAX_CONCURRENCY: concurrency,
    OLLAMA_DIALOGUE_MODEL: model,
    OLLAMA_MINUTES_MODEL: model,
    OLLAMA_DIALOGUE_NUM_CTX: process.env.OLLAMA_DIALOGUE_NUM_CTX?.trim() || "8192",
    OLLAMA_MINUTES_NUM_CTX: process.env.OLLAMA_MINUTES_NUM_CTX?.trim() || process.env.OLLAMA_DIALOGUE_NUM_CTX?.trim() || "8192",
    OLLAMA_MINUTES_KEEP_ALIVE: process.env.OLLAMA_MINUTES_KEEP_ALIVE?.trim() || "5m",
    OLLAMA_DIALOGUE_TIMEOUT_MS: process.env.OLLAMA_DIALOGUE_TIMEOUT_MS?.trim() || "150000",
  });
  process.env.OLLAMA_DIALOGUE_THINK = "false";
  process.env.OLLAMA_MINUTES_THINK = "false";
}

export async function pinLocalModels(inspect) {
  const { dialogue, minutes } = await inspect();
  process.env.ACP_OLLAMA_DIALOGUE_DIGEST = dialogue;
  process.env.ACP_OLLAMA_MINUTES_DIGEST = minutes;
}
