import { ENGLISH_SPEECH_UNAVAILABLE } from "../i18n/language";
import type { SpeechPlaybackResult } from "./realtime-speech";

type NativeInput = { text: string; onStart: (at: string) => void; onTiming?: (stage: "playback_requested" | "speech_start", at: string) => void };
/** Uses only English voices explicitly reported as local by the browser.
 * No TTS endpoint, default remote voice, model installation or download. */
export class NativeEnglishSpeechPlayer {
  private cancelCurrent: (() => void) | null = null;
  prepare() { try { window.speechSynthesis?.getVoices(); } catch {} }
  cancel() { this.cancelCurrent?.(); }
  async play(input: NativeInput): Promise<SpeechPlaybackResult> {
    this.cancel();
    const synthesis = typeof window !== "undefined" ? window.speechSynthesis : undefined;
    if (!synthesis || typeof SpeechSynthesisUtterance === "undefined") return { status: "failed", startedAt: null, endedAt: new Date().toISOString(), errorCode: "unsupported_speech_language", errorMessage: ENGLISH_SPEECH_UNAVAILABLE };
    return new Promise(resolve => {
      let done = false, startedAt: string | null = null, utterance: SpeechSynthesisUtterance | null = null;
      let discovery: ReturnType<typeof setTimeout> | undefined;
      const finish = (status: SpeechPlaybackResult["status"], errorCode: string | null, errorMessage?: string) => {
        if (done) return; done = true;
        clearTimeout(deadline); clearTimeout(discovery);
        synthesis.removeEventListener("voiceschanged", findVoice);
        if (utterance) { utterance.onstart = null; utterance.onend = null; utterance.onerror = null; }
        this.cancelCurrent = null;
        // Cancel only an utterance owned by this player, not OS accessibility speech.
        if (utterance && status !== "completed") { try { synthesis.cancel(); } catch {} }
        resolve({ status, startedAt, endedAt: new Date().toISOString(), errorCode, ...(errorMessage ? { errorMessage } : {}) });
      };
      const deadline = setTimeout(() => finish("failed", "speech_timeout", "Speech did not finish. Use the play button to try again."), 90000);
      this.cancelCurrent = () => finish("cancelled", "AbortError");
      const findVoice = () => {
        if (done || utterance) return;
        try {
          const voices = synthesis.getVoices().filter(voice => voice.localService === true && /^en(?:[-_]|$)/i.test(voice.lang));
          const voice = voices.find(voice => voice.default) ?? voices.find(voice => /^en-US$/i.test(voice.lang)) ?? voices[0];
          if (!voice) return;
          clearTimeout(discovery); synthesis.removeEventListener("voiceschanged", findVoice);
          const next = new SpeechSynthesisUtterance(input.text); utterance = next;
          next.voice = voice; next.lang = voice.lang; next.rate = 1; next.pitch = 1; next.volume = 1;
          next.onstart = () => {
            if (done || startedAt) return;
            startedAt = new Date().toISOString(); input.onTiming?.("speech_start", startedAt); input.onStart(startedAt);
          };
          next.onend = () => startedAt ? finish("completed", null) : finish("failed", "speech_not_started", "Speech did not start. Use the play button to try again.");
          next.onerror = event => finish("failed", event.error === "not-allowed" ? "autoplay_blocked" : "native_speech_failed", event.error === "not-allowed" ? "Your browser blocked speech playback. Press the play button to try again." : "Speech could not be played. Use the play button to try again.");
          input.onTiming?.("playback_requested", new Date().toISOString());
          synthesis.speak(next);
        } catch { finish("failed", "native_speech_failed", "Speech could not be played. Use the play button to try again."); }
      };
      synthesis.addEventListener("voiceschanged", findVoice);
      // Some browsers populate the voice list asynchronously. This is a voice
      // discovery deadline, never a delay used to synchronize text and speech.
      discovery = setTimeout(() => finish("failed", "unsupported_speech_language", ENGLISH_SPEECH_UNAVAILABLE), 2000);
      findVoice();
    });
  }
}
