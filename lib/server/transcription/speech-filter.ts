/** Filter recognition evidence, never ask another LLM to invent/repair a transcript. */
const NON_SPEECH_LABEL = /^(?:blank[_ ]audio|no[_ ]speech|silence|noise|background\s+noise|background\s+music|music|applause|laughter|laughing|cough(?:ing)?|sigh(?:ing)?|breath(?:ing)?|sneez(?:e|ing)|inaudible|unintelligible|無音|沈黙|音声なし|雑音|ノイズ|騒音|環境音|物音|効果音|音楽|BGM|拍手|足音|咳|咳払い|咳き込み|せき|くしゃみ|笑い|笑い声|泣き声|呼吸|呼吸音|息遣い|息づかい|ため息|聞き取り不能|聞き取れない|不明瞭)(?:[\s。.!！…]*)$/iu;
const DESCRIBED_SOUND = /^(?:ドア|扉|風|雨|車|時計|機械|椅子|食器|水|電話|チャイム|アラーム|着信|衣擦れ|紙|布|マイク)(?:[^。！？]{0,30})(?:音|ノイズ)$/u;
const ANNOTATED_SOUND_EFFECT = /^(?:ガタン|バタン|ドン|ゴホ(?:ゴホ)?|ゴホン|コンコン|カンカン|パチパチ|ピーピー|ザー(?:ザー)?)[\s。.!！…]*$/u;

export function removeNonSpeechAnnotations(text: string) {
  // Only remove explicit sound captions. Spoken onomatopoeia in normal sentences stays intact.
  const withoutCaptions = text.replace(/\[([^\[\]]{1,80})\]|\(([^()]{1,80})\)|（([^（）]{1,80})）|【([^【】]{1,80})】/g,
    (whole, ...groups: unknown[]) => {
      const caption = groups.slice(0, 4).find(value => typeof value === "string") as string;
      return NON_SPEECH_LABEL.test(caption.trim()) || DESCRIBED_SOUND.test(caption.trim()) || ANNOTATED_SOUND_EFFECT.test(caption.trim()) ? "" : whole;
    });
  const normalized = withoutCaptions.replace(/[♪♫♬]+/g, "").replace(/\s+/g, " ").trim();
  return normalized;
}

export type RecognitionSegment = { text: string; avg_logprob: number; no_speech_prob: number };

export function selectSpeechTranscript(response: unknown): string {
  if (!response || typeof response !== "object" || !Array.isArray((response as { segments?: unknown }).segments)) {
    throw new Error("Speech confidence metadata is missing");
  }
  const segments = (response as { segments: unknown[] }).segments;
  const accepted: string[] = [];
  for (const item of segments) {
    if (!item || typeof item !== "object") throw new Error("Invalid speech segment");
    const segment = item as RecognitionSegment;
    if (typeof segment.text !== "string" || !Number.isFinite(segment.avg_logprob) ||
        !Number.isFinite(segment.no_speech_prob) || segment.no_speech_prob < 0 || segment.no_speech_prob > 1) {
      throw new Error("Speech confidence metadata is missing");
    }
    // Reject noise-likely or uncertain segments; never fall back to the unfiltered top-level text.
    // Short acknowledgements have little linguistic context. Keep a narrow allowance
    // only when the acoustic model is very sure this is speech; never expand the text.
    const shortResponse = /^(?:はい|うん|ん|ええ|いいえ|ううん|そう|そうです|そうですね|なるほど)[。.!！、…]*$/u.test(segment.text.trim());
    const clearShortResponse = shortResponse && segment.no_speech_prob < 0.05 && segment.avg_logprob >= -1.3;
    if (segment.no_speech_prob >= 0.6 || (segment.avg_logprob < -1.0 && !clearShortResponse)) continue;
    const text = removeNonSpeechAnnotations(segment.text);
    if (text) accepted.push(text);
  }
  return accepted.join("").replace(/\s+/g, " ").trim();
}

/** Cheap preflight: silence, DC offsets and isolated clicks never reach the recognizer. */
export function hasAudibleSpeechCandidate(wav: ArrayBuffer, minimumRms = 0.008): boolean {
  const view = new DataView(wav);
  let activeFrames = 0;
  const samples = (wav.byteLength - 44) / 2;
  for (let start = 0; start < samples; start += 320) {
    const length = Math.min(320, samples - start);
    let sum = 0, squares = 0;
    for (let index = 0; index < length; index++) {
      const value = view.getInt16(44 + (start + index) * 2, true) / 32768;
      sum += value; squares += value * value;
    }
    const variance = Math.max(0, squares / length - (sum / length) ** 2);
    if (variance >= minimumRms ** 2 && ++activeFrames >= 4) return true;
  }
  return false;
}
