import { SessionLlmProfileError, SESSION_LLM_PROFILE_RECOVERY } from "../session-llm-compatibility";
import { randomUUID } from "node:crypto";
import { getLocalLlmSessionProfile } from "./provider";

export const LLM_PROFILE_ACTION = "LLM_SESSION_PROFILE";

export function localLlmSessionData() {
  const profile = getLocalLlmSessionProfile();
  if (!profile) return {};

  return {
    aiActionEvents: {
      create: {
        id: randomUUID(),
        actionType: LLM_PROFILE_ACTION,
        model: profile.dialogue.model,
        metadata: profile,
      },
    },
  };
}

export function assertSessionLlmProfile(metadata: unknown) {
  const profile = getLocalLlmSessionProfile();
  if (metadata == null && !profile) return;
  const saved = metadata as { fingerprint?: unknown } | null | undefined;
  if (!profile || saved?.fingerprint !== profile.fingerprint) {
    throw new SessionLlmProfileError();
  }
}

export function sessionLlmCompatibility(metadata: unknown) {
  try {
    assertSessionLlmProfile(metadata);
    return { compatible: true, message: null };
  } catch (error) {
    if (!(error instanceof SessionLlmProfileError)) throw error;
    return { compatible: false, message: SESSION_LLM_PROFILE_RECOVERY };
  }
}
