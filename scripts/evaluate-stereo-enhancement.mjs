// Optional integration evaluation. Uses ONLY installed services on 127.0.0.1;
// the synthetic sentences below contain no user recordings or conversation data.
import { writeFile } from 'node:fs/promises';
import { tsLoader } from './test-helpers/load-ts.mjs';
import { StereoEnhancementEngine } from '../public/worklets/stereo-enhancement-core.mjs';
globalThis.WorkerGlobalScope = class {};
const { Rnnoise } = await import('@shiguredo/rnnoise-wasm');
const { encodePcmWav } = tsLoader()('lib/remote-mic/local-audio.ts');
const { DEFAULT_ENHANCEMENT_OPTIONS } = tsLoader()('lib/client/stereo-mic/enhancement.ts');
const strengthArg = process.argv.find(value => value.startsWith('--strength='));
const settings = { ...DEFAULT_ENHANCEMENT_OPTIONS, ...(strengthArg ? { strength: Number(strengthArg.split('=')[1]) } : {}) };
const references = ['今日は天気が良いので、近くの公園まで散歩に出かけます。', '午後は家に戻って、家族とお茶を飲みながら明日の予定を相談します。'];
const voices = await (await fetch('http://127.0.0.1:50021/speakers', { redirect: 'error' })).json();
const styles = voices.flatMap(voice => voice.styles.map(style => ({ ...style, speaker: voice.name })));
const selected = [styles.find(style => style.id === 3) ?? styles[0], styles.find(style => style.id === 2) ?? styles[1]];
function decode(buffer) {
  const view = new DataView(buffer);
  let channels, rate, bits, format, data;
  for (let pos = 12; pos + 8 <= buffer.byteLength;) {
    const tag = String.fromCharCode(...new Uint8Array(buffer, pos, 4)), length = view.getUint32(pos + 4, true);
    if (tag === 'fmt ') { format = view.getUint16(pos + 8, true); channels = view.getUint16(pos + 10, true); rate = view.getUint32(pos + 12, true); bits = view.getUint16(pos + 22, true); }
    if (tag === 'data') data = [pos + 8, length];
    pos += 8 + length + length % 2;
  }
  if (format !== 1 || channels !== 1 || rate !== 48000 || bits !== 16 || !data) throw new Error('Expected synthetic mono 48kHz PCM16 WAV');
  return Float32Array.from({ length: data[1] / 2 }, (_, i) => view.getInt16(data[0] + i * 2, true) / 32768);
}
const speech = [];
for (let i = 0; i < references.length; i++) {
  const url = new URL('http://127.0.0.1:50021/audio_query'); url.searchParams.set('text', references[i]); url.searchParams.set('speaker', selected[i].id);
  const query = await (await fetch(url, { method: 'POST', redirect: 'error' })).json(); query.outputSamplingRate = 48000; query.outputStereo = false;
  const response = await fetch(`http://127.0.0.1:50021/synthesis?speaker=${selected[i].id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(query), redirect: 'error' });
  if (!response.ok) throw new Error('Local synthesis failed');
  speech.push(decode(await response.arrayBuffer()));
}
const rms = a => Math.sqrt(a.reduce((sum, value) => sum + value * value, 0) / Math.max(1, a.length));
function noisy(input, targetRms, noiseRms, length, initialSeed) {
  const scale = targetRms / rms(input); let seed = initialSeed;
  return Float32Array.from({ length }, (_, i) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (input[i] ?? 0) * scale + (seed / 2 ** 32 * 2 - 1) * Math.sqrt(3) * noiseRms;
  });
}
const normalize = text => text.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}]/gu, '');
function cer(reference, result) {
  const a = [...normalize(reference)], b = [...normalize(result)]; let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 0; i < a.length; i++) { const next = [i + 1]; for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (a[i] === b[j] ? 0 : 1))); row = next; }
  return row[b.length] / Math.max(1, a.length);
}
async function recognize(samples, speaker) {
  const form = new FormData(); form.append('speaker', speaker); form.append('recognitionProfile', 'default');
  form.append('audio', new Blob([encodePcmWav(samples, 48000)], { type: 'audio/wav' }), 'synthetic.wav');
  const started = performance.now();
  const response = await fetch('http://127.0.0.1:3000/api/transcribe-utterance', { method: 'POST', body: form, redirect: 'error', signal: AbortSignal.timeout(65000) });
  const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Local recognition failed');
  return { text: data.transcript, skipped: data.skipped, provider: data.provider, model: data.model, elapsedMs: Math.round(performance.now() - started), rms: rms(samples) };
}
const model = await Rnnoise.load(), results = [];
for (const trial of [
  { name: 'quiet_single', leftRms: .004, rightRms: 0, noiseRms: .003 },
  { name: 'unequal_simultaneous', leftRms: .04, rightRms: .0045, noiseRms: .002 },
]) {
  const length = Math.max(...speech.map(s => s.length));
  const left = noisy(speech[0], trial.leftRms, trial.noiseRms, length, 17), right = noisy(speech[1], trial.rightRms, trial.noiseRms, length, 31);
  const frames = [], engine = new StereoEnhancementEngine(model, settings, frame => frames.push(frame));
  for (let offset = 0; offset < length; offset += 2048) engine.push({ left: left.slice(offset, offset + 2048), right: right.slice(offset, offset + 2048), firstFrame: offset, sampleRate: 48000 });
  engine.finish();
  for (const [i, channel, raw] of [[0, 'left', left], [1, 'right', right]]) {
    if (trial[channel === 'left' ? 'leftRms' : 'rightRms'] === 0) continue;
    const processed = Float32Array.from(frames.flatMap(frame => [...frame[channel]]));
    const before = await recognize(raw, i === 0 ? 'elder' : 'caregiver'), after = await recognize(processed, i === 0 ? 'elder' : 'caregiver');
    results.push({ trial, channel, reference: references[i], before: { ...before, cer: cer(references[i], before.text) }, after: { ...after, cer: cer(references[i], after.text) } });
  }
}
const report = { kind: 'synthetic_Japanese_evaluation_not_hardware_validation', credit: selected.map(style => `VOICEVOX:${style.speaker}（${style.name}）`), settings, results };
const target = process.argv[2] || '/tmp/stereo-enhancement-evaluation.json';
await writeFile(target, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ report: target, results: results.map(item => ({ trial: item.trial.name, channel: item.channel, beforeCer: item.before.cer, afterCer: item.after.cer, beforeText: item.before.text, afterText: item.after.text })) }, null, 2));
