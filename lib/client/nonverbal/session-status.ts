import type { SaveState } from "./session-recorder";
export type NonverbalOperationalState = { sessionId: string; capture?: "starting" | "running" | "stopped"; save?: SaveState["status"]; error?: boolean };
export function cameraStatusLabel(state: NonverbalOperationalState | null, sessionId?: string | null) {
  if (!state || !sessionId || state.sessionId !== sessionId) return "カメラ待機中";
  if (state.error || state.save === "failed") return "カメラ要確認";
  if (state.save === "saving") return "カメラ保存中";
  if (state.capture === "starting") return "カメラ準備中";
  if (state.capture === "running") return "カメラ計測中";
  if (state.save === "saved") return "カメラ保存完了";
  return "カメラ待機中";
}
