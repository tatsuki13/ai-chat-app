// Shared error identity and recovery text; contains no provider configuration.
export const SESSION_LLM_PROFILE_MISMATCH = "session_llm_profile_mismatch";
export const SESSION_LLM_PROFILE_RECOVERY = "このセッションは現在のAIモデル設定と一致しないため、質問生成を続けられません。作成時と同じAI設定で起動し直すか、「新規」で現在の設定のセッションを作成してください。既存の会話は保存されています。";
export class SessionLlmProfileError extends Error {
  readonly code = SESSION_LLM_PROFILE_MISMATCH;
  constructor() {
    super("LLM session profile mismatch. Start a new session for this model configuration.");
    this.name = "SessionLlmProfileError";
  }
}
