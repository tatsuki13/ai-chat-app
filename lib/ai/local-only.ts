export function isLocalLlmOnly(env = process.env) {
  const value = env.LLM_LOCAL_ONLY?.trim();
  if (!value || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error("LLM_LOCAL_ONLY must be 0 or 1");
}
