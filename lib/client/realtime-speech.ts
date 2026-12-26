import { NativeEnglishSpeechPlayer } from "./native-speech";
import { type Language } from "../i18n/language";
export type SpeechPlaybackResult = {
  status: "completed" | "failed" | "cancelled";
  startedAt: string | null;
  endedAt: string;
  errorCode: string | null;
  errorMessage?: string;
};
export type SpeechTimingStage = "synthesis_requested" | "synthesis_received" | "playback_requested" | "playing" | "speech_start";

/** Audio output only. `playing`, rather than play() resolution or a scheduling
 * request, is the browser-observed start proxy. It is not a measurement of sound
 * arriving at the listener's ear. */
export class RealtimeSpeechPlayer {
  private english = new NativeEnglishSpeechPlayer();
  private audio: HTMLAudioElement | null = null;
  private controller: AbortController | null = null;
  private primeGeneration = 0;

  private output() {
    if (!this.audio) { this.audio = new Audio(); this.audio.preload = "auto"; }
    return this.audio;
  }

  prime(language: Language = "ja") {
    if (language === "en") { this.english.prepare(); return; }
    if (this.controller) return;
    try {
      const audio = this.output(), generation = ++this.primeGeneration;
      // Reuse this element for speech, so a user gesture can unlock media output.
      // This WAV contains silence only; it carries no spoken or musical content.
      audio.src = "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==";
      void audio.play().then(() => {
        if (this.primeGeneration === generation && !this.controller) audio.pause();
      }).catch(() => undefined);
    } catch { /* play() reports output/autoplay failures with a retry action. */ }
  }

  cancel() { this.primeGeneration++; this.controller?.abort(); this.english.cancel(); }

  async close() {
    this.cancel();
    if (this.audio) { this.audio.pause(); this.audio.removeAttribute("src"); this.audio.load(); this.audio = null; }
  }

  async play(input: {
    sessionId: string; playbackId: string; questionId?: string; language?: Language; text: string;
    onStart: (at: string) => void;
    onTiming?: (stage: SpeechTimingStage, at: string) => void;
  }): Promise<SpeechPlaybackResult> {
    this.cancel();
    if (input.language === "en") return this.english.play(input);
    const controller = new AbortController(); this.controller = controller;
    const audio = this.output(); audio.pause();
    let url: string | null = null, startedAt: string | null = null, timedOut = false;
    let detach = () => {};
    let rejectAbort: (error: Error) => void = () => {};
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
    const abort = () => { detach(); if (this.controller === controller) audio.pause(); rejectAbort(new DOMException("Aborted", "AbortError")); };
    controller.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 90000);
    const assertCurrent = () => { if (controller.signal.aborted || this.controller !== controller) throw new DOMException("Aborted", "AbortError"); };
    const timing = (stage: SpeechTimingStage) => { const at = new Date().toISOString(); input.onTiming?.(stage, at); return at; };
    try {
      const run = async () => {
        timing("synthesis_requested");
        const response = await fetch("/api/ai/read-aloud", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal: controller.signal,
          body: JSON.stringify({ sessionId: input.sessionId, playbackId: input.playbackId, questionId: input.questionId, language: input.language ?? "ja", text: input.text }),
        });
        assertCurrent();
        if (!response.ok) {
          const detail = await response.json().catch(() => null);
          const error = new Error(detail?.error || "読み上げ音声を取得できませんでした。");
          error.name = detail?.error_code || "speech_request_failed"; throw error;
        }
        if (response.headers.get("X-Speech-Engine") !== "voicevox" || !response.headers.get("Content-Type")?.startsWith("audio/wav")) throw new Error("読み上げ音声の内容を確認できませんでした。");
        const bytes = await response.arrayBuffer(); assertCurrent();
        if (!bytes.byteLength || bytes.byteLength > 3000000) throw new Error("読み上げ音声の形式を確認してください。");
        timing("synthesis_received");
        url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
        await new Promise<void>((resolve, reject) => {
          const playing = () => {
            if (controller.signal.aborted || this.controller !== controller || startedAt) return;
            startedAt = timing("playing"); input.onStart(startedAt);
          };
          const ended = () => { if (startedAt) resolve(); else reject(new Error("音声の再生開始を確認できませんでした。")); };
          const error = () => reject(new Error("音声を再生できませんでした。もう一度読み上げてください。"));
          audio.addEventListener("playing", playing); audio.addEventListener("ended", ended); audio.addEventListener("error", error);
          detach = () => { audio.removeEventListener("playing", playing); audio.removeEventListener("ended", ended); audio.removeEventListener("error", error); };
          audio.src = url!;
          timing("playback_requested");
          try { void audio.play().catch(reject); } catch (error) { reject(error); }
        });
      };
      await Promise.race([run(), aborted]);
      return { status: "completed", startedAt, endedAt: new Date().toISOString(), errorCode: null };
    } catch (error) {
      const blocked = error instanceof Error && error.name === "NotAllowedError";
      return { status: controller.signal.aborted && !timedOut ? "cancelled" : "failed", startedAt, endedAt: new Date().toISOString(),
        errorCode: timedOut ? "speech_timeout" : blocked ? "autoplay_blocked" : error instanceof Error ? error.name : "speech_failed",
        errorMessage: blocked ? "ブラウザが自動再生を停止しました。再生ボタンを押してください。" : error instanceof Error ? error.message : "読み上げに失敗しました。" };
    } finally {
      clearTimeout(timer); controller.signal.removeEventListener("abort", abort); detach();
      if (this.controller === controller) { audio.pause(); audio.removeAttribute("src"); audio.load(); this.controller = null; }
      if (url) URL.revokeObjectURL(url);
    }
  }
}
