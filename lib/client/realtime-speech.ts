export type SpeechPlaybackResult = {
  status: "completed" | "failed" | "cancelled";
  startedAt: string | null;
  endedAt: string;
  errorCode: string | null;
  errorMessage?: string;
};

/** Audio output only. This class never captures or uploads microphone audio. */
export class RealtimeSpeechPlayer {
  private context: AudioContext | null = null;
  private controller: AbortController | null = null;

  prime() {
    try {
      const Context = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Context) return;
      if (!this.context || this.context.state === "closed") this.context = new Context();
      void this.context.resume().catch(() => undefined);
      const silence = this.context.createBufferSource();
      silence.buffer = this.context.createBuffer(1, 1, this.context.sampleRate);
      silence.connect(this.context.destination);
      silence.onended = () => silence.disconnect();
      silence.start();
    } catch { /* play() reports a user-facing error if output is unavailable. */ }
  }

  cancel() { this.controller?.abort(); }

  async close() {
    this.cancel();
    const context = this.context; this.context = null;
    await context?.close().catch(() => undefined);
  }

  async play(input: { sessionId: string; playbackId: string; text: string; onStart: (at: string) => void }): Promise<SpeechPlaybackResult> {
    this.cancel();
    const controller = new AbortController(); this.controller = controller;
    let source: AudioBufferSourceNode | null = null;
    let startedAt: string | null = null;
    let timedOut = false;
    let rejectAbort: (error: Error) => void = () => {};
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abort = () => rejectAbort(new DOMException("Aborted", "AbortError"));
    controller.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 90000);
    try {
      const run = async () => {
        const response = await fetch("/api/ai/read-aloud", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
          body: JSON.stringify({ sessionId: input.sessionId, playbackId: input.playbackId, text: input.text }),
        });
        if (!response.ok) {
          const detail = await response.json().catch(() => null);
          const error = new Error(detail?.error || "読み上げ音声を取得できませんでした。");
          error.name = detail?.error_code || "speech_request_failed"; throw error;
        }
        if (response.headers.get("X-Speech-Text-Verified") !== "true" || !response.headers.get("Content-Type")?.startsWith("audio/wav")) {
          throw new Error("読み上げ音声の内容を確認できませんでした。");
        }
        const bytes = await response.arrayBuffer();
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError");
        if (!bytes.byteLength || bytes.byteLength > 3000000) throw new Error("読み上げ音声の形式を確認してください。");
        if (!this.context || this.context.state === "closed") this.prime();
        const context = this.context;
        if (!context) throw new Error("このブラウザでは音声を再生できません。");
        await context.resume();
        if (context.state !== "running") throw new Error("音声を再生できません。「もう一度読み上げる」を押してください。");
        const buffer = await context.decodeAudioData(bytes);
        if (controller.signal.aborted || this.controller !== controller) throw new DOMException("Aborted", "AbortError");
        source = context.createBufferSource(); source.buffer = buffer; source.connect(context.destination);
        await new Promise<void>((resolve) => {
          source!.onended = () => resolve();
          source!.start();
          startedAt = new Date().toISOString(); input.onStart(startedAt);
        });
      };
      await Promise.race([run(), aborted]);
      return { status: "completed", startedAt, endedAt: new Date().toISOString(), errorCode: null };
    } catch (error) {
      return {
        status: controller.signal.aborted && !timedOut ? "cancelled" : "failed", startedAt, endedAt: new Date().toISOString(),
        errorCode: timedOut ? "speech_timeout" : error instanceof Error ? error.name : "speech_failed",
        errorMessage: error instanceof Error ? error.message : "読み上げに失敗しました。",
      };
    } finally {
      clearTimeout(timer); controller.signal.removeEventListener("abort", abort);
      if (source) { source.onended = null; try { source.stop(); } catch {} source.disconnect(); }
      if (this.controller === controller) this.controller = null;
    }
  }
}
