// Opt-in Japanese long-turn/quiet-turn check. Synthetic inputs, local inference only.
import { writeFile } from 'node:fs/promises';
import { tsLoader } from './test-helpers/load-ts.mjs';
import { StereoEnhancementEngine } from '../public/worklets/stereo-enhancement-core.mjs';
globalThis.WorkerGlobalScope = class {};
const { Rnnoise } = await import('@shiguredo/rnnoise-wasm');
const model = await Rnnoise.load();
const load = tsLoader();
const { StereoUtteranceSegmenter, DEFAULT_DETECTION_SETTINGS } = load('lib/client/stereo-mic/segmentation.ts');
const { DEFAULT_ENHANCEMENT_OPTIONS } = load('lib/client/stereo-mic/enhancement.ts');
const references = {
  long: '今日は、普段の暮らしについて少し長く話します。朝は七時ごろに起きて、窓を開けて外の天気を確かめます。晴れていれば朝食の後で近くの公園まで歩きます。公園では季節の花を見ながら、急がずに自分のペースで散歩します。雨の日には家で本を読んだり、写真を整理したりして過ごします。昼食の後は少し休み、午後には買い物に出かけることもあります。夕方になったら家族と一緒に夕食の支度をします。食事をしながら、その日にあった出来事や、明日の予定について話します。これからも、こうした毎日の時間を大切にしていきたいと思っています。',
  quiet: '今日は天気が良いので、近くの公園まで散歩に出かけます。',
};
function decode(buffer) {
  const view = new DataView(buffer); let rate, channels, bits, format, range;
  for (let pos = 12; pos + 8 <= buffer.byteLength;) {
    const tag = String.fromCharCode(...new Uint8Array(buffer, pos, 4)), length = view.getUint32(pos + 4, true);
    if (tag === 'fmt ') { format = view.getUint16(pos + 8, true); channels = view.getUint16(pos + 10, true); rate = view.getUint32(pos + 12, true); bits = view.getUint16(pos + 22, true); }
    if (tag === 'data') range = [pos + 8, length]; pos += 8 + length + length % 2;
  }
  if (format !== 1 || channels !== 1 || rate !== 48000 || bits !== 16 || !range) throw new Error('Expected mono 48kHz PCM16');
  return Float32Array.from({ length: range[1] / 2 }, (_, i) => view.getInt16(range[0] + i * 2, true) / 32768);
}
async function synthesize(text) {
  const url = new URL('http://127.0.0.1:50021/audio_query'); url.searchParams.set('text', text); url.searchParams.set('speaker', '3');
  const response = await fetch(url, { method: 'POST', redirect: 'error' }); if (!response.ok) throw new Error('Local synthesis query failed');
  const query = await response.json(); query.outputSamplingRate = 48000; query.outputStereo = false;
  const audio = await fetch('http://127.0.0.1:50021/synthesis?speaker=3', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query), redirect: 'error' });
  if (!audio.ok) throw new Error('Local synthesis failed'); return decode(await audio.arrayBuffer());
}
const normalize = text => text.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}]/gu, '');
function cer(reference, text) {
  const a = [...normalize(reference)], b = [...normalize(text)]; let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) { const next = [i + 1]; for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (a[i] === b[j] ? 0 : 1))); row = next; }
  return row[b.length] / Math.max(1, a.length);
}
const results = [];
for (const trial of [
  { name: 'long_single', reference: references.long, rms: .04, noise: 0 },
  { name: 'quiet_single_with_noise', reference: references.quiet, rms: .004, noise: .003 },
]) {
  const source = await synthesize(trial.reference);
  const rms = Math.sqrt(source.reduce((sum, sample) => sum + sample * sample, 0) / source.length), scale = trial.rms / rms;
  let seed = 17;
  const length = source.length + 48000 * 2;
  const segments = [];
  const segmenter = new StereoUtteranceSegmenter({ sampleRate: 48000, mapping: { left: 'elder', right: 'caregiver' }, settings: DEFAULT_DETECTION_SETTINGS,
    onSegment: item => segments.push(item), onGap: () => { throw new Error('Unexpected PCM gap'); } });
  const engine = new StereoEnhancementEngine(model, DEFAULT_ENHANCEMENT_OPTIONS, frame => segmenter.push(frame));
  for (let offset = 0; offset < length; offset += 2048) {
    const count = Math.min(2048, length - offset);
    const left = Float32Array.from({ length: count }, (_, i) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return (source[offset + i] ?? 0) * scale + (seed / 2 ** 32 * 2 - 1) * Math.sqrt(3) * trial.noise;
    });
    engine.push({ firstFrame: offset, left, right: new Float32Array(count), sampleRate: 48000 });
  }
  engine.finish(); segmenter.close();
  const recognized = [];
  for (const segment of segments) {
    const form = new FormData(); form.append('speaker', segment.speaker); form.append('audio', new Blob([segment.wav], { type: 'audio/wav' }), `${segment.id}.wav`);
    const started = performance.now();
    const response = await fetch('http://127.0.0.1:3000/api/transcribe-utterance', { method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(65000) });
    const result = await response.json(); if (!response.ok) throw new Error(result.error || 'Local transcription failed');
    recognized.push({ text: result.transcript, provider: result.provider, model: result.model, elapsedMs: performance.now() - started, utteranceId: segment.utteranceId,
      firstFrame: segment.firstFrame, endFrame: segment.endFrame, reason: segment.reason, speaker: segment.speaker });
  }
  const text = recognized.map(item => item.text).join('');
  const gaps = recognized.slice(1).map((item, index) => item.firstFrame - recognized[index].endFrame);
  const item = { trial, sourceSeconds: source.length / 48000, text, cer: cer(trial.reference, text), segments: recognized, gapSamplesBetweenSegments: gaps,
    oneUtteranceIdentity: new Set(recognized.map(item => item.utteranceId)).size === 1, leakedOtherSpeaker: recognized.some(item => item.speaker !== 'elder') };
  results.push(item); console.log(JSON.stringify({ name: trial.name, seconds: item.sourceSeconds, segments: recognized.length, cer: item.cer, gapSamples: gaps, sameUtterance: item.oneUtteranceIdentity, text }));
}
await writeFile('/tmp/stereo-long-quiet-evaluation.json', JSON.stringify({ kind: 'synthetic_long_quiet_not_hardware_quality', credit: 'VOICEVOX:ずんだもん（ノーマル）', settings: DEFAULT_ENHANCEMENT_OPTIONS, detection: DEFAULT_DETECTION_SETTINGS, results }, null, 2) + '\n');
