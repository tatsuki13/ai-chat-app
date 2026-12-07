export function assertMicAttemptActive(signal: AbortSignal) {
  if (signal.aborted) throw signal.reason ?? new DOMException("接続を中止しました。", "AbortError");
}

// getUserMedia itself cannot be cancelled. A late permission grant must not
// leave a live microphone behind after the user has pressed Stop.
export function acquireMicStream(
  acquire: () => Promise<MediaStream>,
  signal: AbortSignal,
): Promise<MediaStream> {
  assertMicAttemptActive(signal);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("接続を中止しました。", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve().then(() => {
      assertMicAttemptActive(signal);
      return acquire();
    }).then((stream) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) {
        stream.getTracks().forEach((track) => track.stop());
        abort();
      } else {
        resolve(stream);
      }
    }, (error) => {
      signal.removeEventListener("abort", abort);
      reject(error);
    });
  });
}

export function isRealtimeTransportReady(peer: RTCPeerConnection, channel: RTCDataChannel) {
  return peer.connectionState === "connected" && channel.readyState === "open";
}

export function waitForRealtimeTransportReady(
  peer: RTCPeerConnection,
  channel: RTCDataChannel,
  options: { signal: AbortSignal; timeoutMs: number; isCurrent: () => boolean },
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      peer.removeEventListener("connectionstatechange", check);
      channel.removeEventListener("open", check);
      channel.removeEventListener("close", check);
      channel.removeEventListener("error", fail);
      options.signal.removeEventListener("abort", check);
    };
    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const fail = () => finish(new Error("音声接続を確立できませんでした。接続し直してください。"));
    const check = () => {
      if (options.signal.aborted) return finish(options.signal.reason ?? new DOMException("接続を中止しました。", "AbortError"));
      if (!options.isCurrent()) return finish(new DOMException("接続先が変更されました。", "AbortError"));
      if (["failed", "closed"].includes(peer.connectionState) || ["closing", "closed"].includes(channel.readyState)) return fail();
      if (isRealtimeTransportReady(peer, channel)) finish();
    };
    const timer = setTimeout(() => finish(new Error("音声接続がタイムアウトしました。通信状態を確認してください。")), options.timeoutMs);
    peer.addEventListener("connectionstatechange", check);
    channel.addEventListener("open", check);
    channel.addEventListener("close", check);
    channel.addEventListener("error", fail);
    options.signal.addEventListener("abort", check, { once: true });
    check();
  });
}
