const profiles = {
  gemma: { model: "gemma4:e4b-it-qat" },
  swallow: { model: "hf.co/mmnga/Llama-3.1-Swallow-8B-Instruct-v0.5-gguf:Q4_K_M" },
  elyza: { model: "hf.co/elyza/Llama-3-ELYZA-JP-8B-GGUF:Q4_K_M" },
  gemma26: { model: "gemma4:26b-a4b-it-q4_K_M", think: "false" },
  qwen9: { model: "qwen3.5:9b-q4_K_M", think: "false" },
  qwen27: { model: "qwen3.5:27b-q4_K_M", think: "false" },
  "gpt-oss-swallow": {
    model: "hf.co/sashisuseso/GPT-OSS-Swallow-20B-RL-v0.1-GGUF:Q4_K_M",
    think: "medium",
  },
};

export function configureLocalLlm(name) {
  if (name !== "custom" && !Object.hasOwn(profiles, name)) {
    throw new Error(`Choose one of: ${Object.keys(profiles).join(", ")}, custom`);
  }
  const profile = profiles[name];
  const dialogue = profile?.model ?? process.env.OLLAMA_DIALOGUE_MODEL?.trim();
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
    OLLAMA_MINUTES_MODEL: profile?.model ?? (process.env.OLLAMA_MINUTES_MODEL?.trim() || dialogue),
    OLLAMA_DIALOGUE_NUM_CTX: process.env.OLLAMA_DIALOGUE_NUM_CTX?.trim() || "8192",
    OLLAMA_DIALOGUE_TIMEOUT_MS: process.env.OLLAMA_DIALOGUE_TIMEOUT_MS?.trim() || "150000",
  });
  if (profile?.think !== undefined) {
    process.env.OLLAMA_DIALOGUE_THINK = profile.think;
    process.env.OLLAMA_MINUTES_THINK = profile.think;
  }
}

export async function pinLocalModels(inspect) {
  const { dialogue, minutes } = await inspect();
  process.env.ACP_OLLAMA_DIALOGUE_DIGEST = dialogue;
  process.env.ACP_OLLAMA_MINUTES_DIGEST = minutes;
}
