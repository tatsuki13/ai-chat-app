// Optional local llama.cpp tokenizer using the same GGUF. Template equivalence is verified separately.
// No network fetches or heuristic token counts are presented as exact counts.
export type TokenBudget = { status: "counted" | "unavailable"; inputTokens?: number;
  outputReservation: number; safetyTokens: number; contextTokens: number; modelDigest?: string; templateVerified: boolean };
export class TokenBudgetError extends Error {
  readonly code = "input_budget_exceeded";
  constructor(public readonly tokenBudget: TokenBudget) { super("input_budget_exceeded"); }
}
export async function countTokenBudget(input: {
  messages: Array<{ role: string; content: string }>; modelDigest?: string;
  outputReservation: number; contextTokens: number; signal?: AbortSignal;
}): Promise<TokenBudget> {
  const safetyTokens = Number(process.env.ACP_OLLAMA_TOKEN_SAFETY ?? "128");
  if (!Number.isSafeInteger(safetyTokens) || safetyTokens < 0) throw new Error("invalid_token_safety");
  const base: TokenBudget = { status: "unavailable", outputReservation: input.outputReservation,
    contextTokens: input.contextTokens, safetyTokens, modelDigest: input.modelDigest,
    templateVerified: process.env.ACP_OLLAMA_TOKENIZER_TEMPLATE_VERIFIED === "1" };
  if (process.env.ACP_OLLAMA_REQUIRE_EXACT_TEMPLATE === "1" && !base.templateVerified) throw new Error("tokenizer_template_unverified");
  const address = process.env.ACP_OLLAMA_TOKENIZER_URL;
  if (!address) {
    if (process.env.ACP_OLLAMA_REQUIRE_TOKENIZER === "1") throw new Error("tokenizer_unavailable");
    return base;
  }
  const url = new URL(address);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new Error("invalid_tokenizer_target");
  }
  if (!input.modelDigest || process.env.ACP_OLLAMA_TOKENIZER_DIGEST !== input.modelDigest) throw new Error("tokenizer_model_mismatch");
  const request = async (path: string, body: unknown) => {
    const response = await fetch(new URL(path, url), { method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: input.signal ?? AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error("tokenizer_request_failed");
    return response.json();
  };
  const template = await request("/apply-template", { messages: input.messages, add_generation_prompt: true, enable_thinking: false });
  if (typeof template.prompt !== "string") throw new Error("tokenizer_template_invalid");
  const tokenized = await request("/tokenize", { content: template.prompt, add_special: true, parse_special: true });
  if (!Array.isArray(tokenized.tokens) || !tokenized.tokens.every((id: unknown) => Number.isInteger(id))) throw new Error("tokenizer_response_invalid");
  const budget: TokenBudget = { ...base, status: "counted", inputTokens: tokenized.tokens.length };
  if (budget.inputTokens! + budget.outputReservation + safetyTokens > budget.contextTokens) throw new TokenBudgetError(budget);
  return budget;
}
