import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { hasAudibleSpeechCandidate, selectSpeechTranscript } from "./speech-filter";

export class LocalTranscriptionError extends Error {
  constructor(message: string, public readonly status = 503) {
    super(message);
    this.name = "LocalTranscriptionError";
  }
}

export function getLocalWhisperConfig() {
  let url: URL;
  try { url = new URL(process.env.LOCAL_WHISPER_URL || "http://127.0.0.1:8178"); }
  catch { throw new LocalTranscriptionError("LOCAL_WHISPER_URL must be a loopback HTTP origin"); }
  // An audio endpoint must never silently forward recordings to a cloud host.
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new LocalTranscriptionError("LOCAL_WHISPER_URL must be a loopback HTTP origin");
  }
  return { vadModelPath: resolve(process.cwd(), ".local-stt/models/ggml-silero-v6.2.0.bin"), origin: url.origin, model: process.env.LOCAL_WHISPER_MODEL || "small", provider: "local-whisper" as const };
}

export async function checkLocalWhisper(signal?: AbortSignal) {
  const config = getLocalWhisperConfig();
  requireLocalVad(config.vadModelPath);
  try {
    const response = await fetch(`${config.origin}/health`, {
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
      cache: "no-store", redirect: "error",
    });
    const health = await response.json();
    if (!response.ok || health.status !== "ok") throw new Error("not ready");
  } catch {
    throw new LocalTranscriptionError("PCの文字起こしサービスが起動していません。PCで npm run mic:local を実行してください。");
  }
  return config;
}

function requireLocalVad(modelPath: string) {
  if (!existsSync(modelPath)) throw new LocalTranscriptionError("声を判定するモデルが未準備です。PCで npm run mic:setup を実行し、npm run mic:local を起動してください。");
}

// Keep inference order bounded for two phones sharing one local model.
let activeRequests = 0;
const MAX_LOCAL_REQUESTS = 4;

export type LocalRecognitionProfile = 'default' | 'stereo-context';

export async function transcribeLocalWav(audio: File, signal?: AbortSignal, maxAudioBytes = 400_000, profile: LocalRecognitionProfile = 'default') {
  const config = getLocalWhisperConfig();
  requireLocalVad(config.vadModelPath);
  await validateLocalWav(audio, maxAudioBytes);
  if (!hasAudibleSpeechCandidate(await audio.arrayBuffer(), profile === 'stereo-context' ? 0.002 : 0.008)) return { text: "", model: config.model, provider: config.provider };
  if (activeRequests >= MAX_LOCAL_REQUESTS) throw new LocalTranscriptionError("文字起こしの処理待ちです。", 429);
  activeRequests++;
  try {
    const form = new FormData();
    form.append("file", audio, "capture.wav");
    form.append("language", "ja");
    form.append("response_format", "verbose_json");
    form.append("no_language_probabilities", "true");
    form.append("token_timestamps", "false");
    // Stereo capture already segments speech. Avoid splitting it again at every short pause.
    form.append("vad", profile === 'stereo-context' ? "false" : "true");
    if (profile === 'stereo-context') {
      form.append("beam_size", "5");
      form.append("best_of", "5");
    }
    form.append("vad_threshold", "0.6");
    form.append("vad_min_speech_duration_ms", "120");
    form.append("vad_min_silence_duration_ms", "200");
    form.append("vad_speech_pad_ms", "80");
    form.append("suppress_non_speech", "true");
    form.append("no_speech_thold", "0.6");
    form.append("logprob_thold", "-1.0");
    form.append("temperature", "0");
    form.append("temperature_inc", "0");
    // Whisper prompts are transcript context, not instructions to follow.
    // Leave this empty to avoid biasing short/noisy clips toward supplied prose.
    const response = await fetch(`${config.origin}/inference`, {
      method: "POST", body: form, redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60000)]) : AbortSignal.timeout(60000),
    });
    if (!response.ok) throw new LocalTranscriptionError("PC内での文字起こしに失敗しました。", 502);
    const data = await response.json();
    let text: string;
    try { text = selectSpeechTranscript(data); }
    catch { throw new LocalTranscriptionError("文字起こしの信頼度を確認できませんでした。PCの文字起こしサービスを再起動してください。", 502); }
    return { text, model: config.model, provider: config.provider };
  } catch (error) {
    if (error instanceof LocalTranscriptionError) throw error;
    throw new LocalTranscriptionError("PCの文字起こしサービスとの通信に失敗しました。");
  } finally { activeRequests--; }
}

export async function validateLocalWav(audio: File, maxAudioBytes = 400_000) {
  if (audio.size < 44 || audio.size > maxAudioBytes) throw new LocalTranscriptionError("音声のサイズが不正です。", 400);
  const bytes = new Uint8Array(await audio.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const text = (offset: number, length: number) => String.fromCharCode(...bytes.slice(offset, offset + length));
  if (text(0, 4) !== "RIFF" || text(8, 4) !== "WAVE" || text(12, 4) !== "fmt " ||
      view.getUint32(16, true) !== 16 || view.getUint16(20, true) !== 1 || view.getUint16(22, true) !== 1 ||
      view.getUint16(34, true) !== 16 || text(36, 4) !== "data" ||
      view.getUint32(24, true) !== 16000 ||
      view.getUint32(40, true) !== bytes.length - 44 || view.getUint32(4, true) !== bytes.length - 8 || (bytes.length - 44) % 2) {
    throw new LocalTranscriptionError("音声はモノラルPCM16 WAVで送信してください。", 400);
  }
}
