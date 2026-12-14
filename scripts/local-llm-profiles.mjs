const models = {
  gemma: "gemma4:e4b-it-qat",
  swallow: "hf.co/mmnga/Llama-3.1-Swallow-8B-Instruct-v0.5-gguf:Q4_K_M",
  elyza: "hf.co/elyza/Llama-3-ELYZA-JP-8B-GGUF:Q4_K_M",
};

export function configureLocalLlm(name) {
  if (name !== "custom" && !Object.hasOwn(models, name)) {
    throw new Error("Choose gemma, swallow, elyza, or custom");
  }
  const dialogue = models[name] ?? process.env.OLLAMA_DIALOGUE_MODEL?.trim();
  if (!dialogue) throw new Error("Set OLLAMA_DIALOGUE_MODEL for the custom profile");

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
    OLLAMA_DIALOGUE_MODEL: dialogue,
    OLLAMA_MINUTES_MODEL: models[name] ?? (process.env.OLLAMA_MINUTES_MODEL?.trim() || dialogue),
    OLLAMA_DIALOGUE_NUM_CTX: process.env.OLLAMA_DIALOGUE_NUM_CTX?.trim() || "8192",
    OLLAMA_DIALOGUE_TIMEOUT_MS: process.env.OLLAMA_DIALOGUE_TIMEOUT_MS?.trim() || "150000",
  });
}

export async function pinLocalModels(inspect) {
  const { dialogue, minutes } = await inspect();
  process.env.ACP_OLLAMA_DIALOGUE_DIGEST = dialogue;
  process.env.ACP_OLLAMA_MINUTES_DIGEST = minutes;
}
