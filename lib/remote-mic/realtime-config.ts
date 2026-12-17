const TRANSCRIBE_PROMPT = [
  "これは日本語のACP（アドバンス・ケア・プランニング）の対話です。",
  "本人と介護者が、今後の生活、医療、介護、本人の希望、不安、家族、施設、在宅療養、延命治療、救急搬送、意思決定について話しています。",
  "日本語として自然な表記にしてください。",
  "医療・介護・ACPに関する語を優先して認識してください。",
  "聞き取れない箇所は推測しすぎず、無理に別の言葉へ置き換えないでください。",
  "沈黙、環境音、端末操作音、咳払いだけの場合は文字にしないでください。",
].join("\n");


const DEFAULT_REALTIME_TRANSCRIBE_MODEL = "gpt-4o-transcribe";
const DEFAULT_REALTIME_VAD_SILENCE_MS = 700;
const DEFAULT_REALTIME_VAD_THRESHOLD = 0.5;

export function getRealtimeTranscribeModel() {
  return (
    process.env.OPENAI_REALTIME_TRANSCRIBE_MODEL ||
    DEFAULT_REALTIME_TRANSCRIBE_MODEL
  );
}

export function getRealtimeTranscribePrompt() {
  return process.env.OPENAI_REALTIME_TRANSCRIBE_PROMPT || TRANSCRIBE_PROMPT;
}

export function getRealtimeVadSilenceMs() {
  const value = Number(process.env.OPENAI_REALTIME_VAD_SILENCE_MS);

  return Number.isFinite(value) && value >= 300 && value <= 2000
    ? value
    : DEFAULT_REALTIME_VAD_SILENCE_MS;
}

export function getRealtimeVadThreshold() {
  const value = Number(process.env.OPENAI_REALTIME_VAD_THRESHOLD);

  return Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : DEFAULT_REALTIME_VAD_THRESHOLD;
}
