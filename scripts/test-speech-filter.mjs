import assert from "node:assert/strict";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
const load = tsLoader();
const { removeNonSpeechAnnotations, selectSpeechTranscript, hasAudibleSpeechCandidate } = load("lib/server/transcription/speech-filter.ts");
const { encodePcmWav } = load("lib/remote-mic/local-audio.ts");
const segment = (text, overrides = {}) => ({ text, avg_logprob: -0.2, no_speech_prob: 0.01, ...overrides });

test("noise, cough and sound-effect captions yield no transcript", () => {
  for (const text of ["[BLANK_AUDIO]", "[noise]", "（咳払い）", "【物音】", "(coughing)", "[ドアが閉まる音]", "[ガタン]", "[ゴホゴホ]", "♪♫", "（雑音）", "（咳き込み）"]) {
    assert.equal(removeNonSpeechAnnotations(text), "", text);
  }
});
test("sound annotations are removed from mixed speech without replacing them with onomatopoeia", () => {
  assert.equal(removeNonSpeechAnnotations("私は（咳）自宅で[物音]暮らしたいです。"), "私は自宅で暮らしたいです。");
  assert.equal(removeNonSpeechAnnotations("I [coughing] want to stay home."), "I want to stay home.");
});
test("short human responses and genuinely spoken descriptions remain verbatim", () => {
  for (const text of ["はい。", "うん。", "ええ。", "咳が出ます。", "ドアがバタンと閉まって怖かった。", "毎日ゴホゴホと咳が出てつらいです。", "（自宅で）過ごしたいです。", "ご視聴ありがとうございました。", "音楽", "咳", "雑音"])
    assert.equal(removeNonSpeechAnnotations(text), text);
});
test("likely-noise and low-confidence predictions are excluded even if top-level text looks plausible", () => {
  assert.equal(selectSpeechTranscript({ text: "言っていない文章", segments: [
    segment("言っていない文章", { no_speech_prob: 0.9 }), segment("別の推測", { avg_logprob: -1.5 }),
  ] }), "");
});
test("only reliable speech is concatenated, keeping short responses and rejecting sound captions", () => {
  assert.equal(selectSpeechTranscript({ text: "untrusted", segments: [segment("はい。"), segment("[咳払い]"),
    segment("聞こえていない推測", { no_speech_prob: 0.8 }), segment("自宅にいたいです。") ] }), "はい。自宅にいたいです。");
  assert.equal(selectSpeechTranscript({ text: "hallucination", segments: [] }), "");
});
test("missing or invalid confidence cannot bypass the speech filter", () => {
  for (const response of [{ text: "unverified" }, { segments: [{ text: "unverified" }] },
    { segments: [segment("invalid", { no_speech_prob: NaN })] }, { segments: [segment("invalid", { no_speech_prob: -1 })] }])
    assert.throws(() => selectSpeechTranscript(response), /metadata/);
});
test("silence, DC hum and isolated clicks are discarded before inference", () => {
  for (const level of [0, 0.0001, 0.3]) {
    const wav = encodePcmWav(new Float32Array(32000).fill(level), 16000);
    assert.equal(hasAudibleSpeechCandidate(wav), false);
  }
  const click = new Float32Array(32000); click[1000] = 1;
  assert.equal(hasAudibleSpeechCandidate(encodePcmWav(click, 16000)), false);
});
test("audible short signals are passed to the trained VAD instead of an energy-only final decision", () => {
  const tone = Float32Array.from({ length: 3200 }, (_, i) => 0.1 * Math.sin(2 * Math.PI * 220 * i / 16000));
  assert.equal(hasAudibleSpeechCandidate(encodePcmWav(tone, 16000)), true);
});


test("short acknowledgements tolerate limited language uncertainty only with strong speech evidence", () => {
  assert.equal(selectSpeechTranscript({ segments: [segment("ん", { avg_logprob: -1.06, no_speech_prob: 0.001 })] }), "ん");
  assert.equal(selectSpeechTranscript({ segments: [segment("うん", { avg_logprob: -1.1, no_speech_prob: 0.3 })] }), "");
  assert.equal(selectSpeechTranscript({ segments: [segment("ん", { avg_logprob: -1.7, no_speech_prob: 0.001 })] }), "");
});
