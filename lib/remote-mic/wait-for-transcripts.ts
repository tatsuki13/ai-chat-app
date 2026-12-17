import type { RemoteMicRole } from "./control-events";

export class TranscriptDrainError extends Error {}

const DRAIN_TIMEOUT_MESSAGE = "文字起こしの完了を確認できませんでした。スマートフォンの処理待ちと接続を確認し、もう一度お試しください。";

/** Do not generate a question or change topics while captured speech is still being recognized. */
export async function waitForPendingTranscriptions(options: {
  pendingCount: () => number;
  isCurrent: () => boolean;
  refresh: () => Promise<unknown>;
  timeoutMs?: number;
  pollMs?: number;
}) {
  const deadline = Date.now() + (options.timeoutMs ?? 60000);
  while (true) {
    if (!options.isCurrent()) throw new TranscriptDrainError("対話セッションが切り替わりました。");
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        options.refresh(),
        new Promise<never>((_, reject) => {
          refreshTimer = setTimeout(() => reject(new TranscriptDrainError(DRAIN_TIMEOUT_MESSAGE)), Math.max(1, deadline - Date.now()));
        }),
      ]);
    } finally {
      clearTimeout(refreshTimer);
    }
    if (!options.isCurrent()) throw new TranscriptDrainError("対話セッションが切り替わりました。");
    if (options.pendingCount() === 0) return;
    if (Date.now() >= deadline) throw new TranscriptDrainError(DRAIN_TIMEOUT_MESSAGE);
    await new Promise<void>(resolve => setTimeout(resolve, options.pollMs ?? 500));
  }
}

async function requestDrain<T>(path: string, body?: object): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(`/api/remote-mic/local/drain${path}`, body ? {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    } : { cache: "no-store", signal: controller.signal });
    if (response.status === 409) {
      throw new TranscriptDrainError("別の操作が文字起こしを確認しています。少し待ってからもう一度お試しください。");
    }
    if (!response.ok) throw new Error(`Drain request failed: ${response.status}`);
    return await response.json() as T;
  } catch (error) {
    if (error instanceof TranscriptDrainError) throw error;
    throw new TranscriptDrainError("スマートフォンの文字起こし状態を確認できませんでした。接続を確認してもう一度お試しください。");
  } finally {
    clearTimeout(timeout);
  }
}

export async function readTranscriptDrain(sessionId: string) {
  const data = await requestDrain<{ drain: { requestId: string; pending: boolean; unavailableRoles?: RemoteMicRole[] } | null }>(
    `?sessionId=${encodeURIComponent(sessionId)}`,
  );
  return data.drain;
}

export async function acknowledgeTranscriptDrain(sessionId: string, requestId: string, role: RemoteMicRole) {
  const data = await requestDrain<{ acknowledged: boolean }>("", { action: "ready", sessionId, requestId, role });
  return data.acknowledged;
}

export async function withTranscriptDrain<T>(options: {
  sessionId: string;
  isCurrent: () => boolean;
  onPending: () => void;
  run: () => Promise<T>;
}) {
  const { sessionId, isCurrent } = options;
  const requestId = crypto.randomUUID();
  let release = true;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let renewing = false;
  try {
    const { status } = await requestDrain<{ status: "started" | "inactive" }>("", { action: "start", sessionId, requestId });
    release = status === "started";
    if (status === "started") {
      heartbeat = setInterval(() => {
        if (renewing || !isCurrent()) return;
        renewing = true;
        void requestDrain("", { action: "renew", sessionId, requestId })
          .catch(console.warn).finally(() => { renewing = false; });
      }, 15000);
      let pending = true;
      await waitForPendingTranscriptions({
        isCurrent,
        pendingCount: () => Number(pending),
        refresh: async () => {
          const drain = await readTranscriptDrain(sessionId);
          if (drain?.requestId !== requestId) throw new TranscriptDrainError(DRAIN_TIMEOUT_MESSAGE);
          if (drain.unavailableRoles?.length) {
            const names = drain.unavailableRoles.map(role => role === "elder" ? "本人用" : "介護者用").join("・");
            throw new TranscriptDrainError(`${names}スマートフォンとの接続が途切れています。再接続してから、もう一度お試しください。`);
          }
          pending = drain.pending;
          if (pending) options.onPending();
        },
      });
    }
    if (!isCurrent()) throw new TranscriptDrainError("対話セッションが切り替わりました。");
    return await options.run();
  } finally {
    clearInterval(heartbeat);
    // A lost response must not strand the phones in a pause. The lease also expires
    // after a closed PC tab; only its owner can renew or release it.
    if (release) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await requestDrain("", { action: "finish", sessionId, requestId });
          break;
        } catch (error) {
          if (attempt === 2) console.warn(error);
        }
      }
    }
  }
}
