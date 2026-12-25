// Opt-in: writes only synthetic test text to the existing loopback development DB.
// Optional integration evaluation. Uses ONLY installed services on 127.0.0.1;
// the synthetic sentences below contain no user recordings or conversation data.
import assert from 'node:assert/strict';
import { componentFunctions } from './test-helpers/component-functions.mjs';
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

const model = await Rnnoise.load();
const base = 'http://127.0.0.1:3000';
async function request(path, options = {}) {
  const response = await fetch(new URL(path, base), { ...options, redirect: 'error', signal: AbortSignal.timeout(65000) });
  const data = await response.json(); if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`); return data;
}
const participantCode = `STEREO-SYNTHETIC-${Date.now()}`;
let { session } = await request('/api/session/start', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ participant_code: participantCode, condition: 'synthetic-stereo-integration' }) });
({ session } = await request(`/api/session/${session.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ start_dialogue: true }) }));
let input, displayed = [], total = 0;
const errors = [], saved = [];
const g = { ...tsLoader()("lib/client/nonverbal/display-timing.ts"), sessionRef: { current: session }, microphoneModeRef: { current: 'stereo' },
  postJson: (path, body) => request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  setUtterances(update) { displayed = update(displayed); }, syncUtterancesRef: value => value, limitUtteranceState: value => value,
  compareUtterancesByTime: (a, b) => a.start_ms - b.start_ms, markSessionUsed() {},
  fetchSessionDetail: id => request(`/api/session/${id}`), setUtteranceTotal: n => { total = n; },
};
componentFunctions('app/session/page.tsx', ['addUtterance', 'saveStereoUtterance'], g);
const realTranscription = tsLoader()('lib/client/stereo-mic/transcription.ts');
const load = tsLoader({
  'lib/client/stereo-mic/capture.ts': { connectStereoInput: async options => { input = options.onFrame; return { info: { sampleRate: 48000, trackChannels: 2, workletChannels: 2 }, close() {} }; } },
  'lib/client/stereo-mic/enhancement.ts': { createStereoEnhancement: async options => {
    const engine = new StereoEnhancementEngine(model, options.settings, options.onFrame);
    return { push: frame => engine.push(frame), finish: async () => engine.finish(), dispose: () => engine.finish() };
  } },
  'lib/client/stereo-mic/transcription.ts': { ...realTranscription,
    checkStereoWhisper: signal => realTranscription.checkStereoWhisper(signal, (path, options) => fetch(new URL(path, base), options)),
    StereoTranscriptionQueue: class extends realTranscription.StereoTranscriptionQueue { constructor(options) { super({ ...options, fetch: (path, init) => fetch(new URL(path, base), { ...init, redirect: 'error' }) }); } },
  },
});
const { SessionStereoInput } = load('lib/client/stereo-mic/session-input.ts');
const { DEFAULT_DETECTION_SETTINGS } = load('lib/client/stereo-mic/segmentation.ts');
const service = new SessionStereoInput({
  getContext: () => ({ sessionId: session.id, topicId: session.current_topic_id, topicIndex: 0 }),
  save: async item => { saved.push(item); await g.saveStereoUtterance(item); }, onError: error => errors.push(error.message), onPending() {}, onMeter() {},
});
try {
  await service.prepare('synthetic-only');
  await service.resume({ mapping: { left: 'elder', right: 'caregiver' }, detection: DEFAULT_DETECTION_SETTINGS, enhancement: settings });
  const length = Math.max(...speech.map(samples => samples.length)) + 48000 * 2;
  for (let offset = 0; offset < length; offset += 2048) {
    const take = samples => Float32Array.from({ length: Math.min(2048, length - offset) }, (_, i) => samples[offset + i] ?? 0);
    input({ left: take(speech[0]), right: take(speech[1]), firstFrame: offset, sampleRate: 48000 });
  }
  await service.pause(); assert.deepEqual(errors, []); assert.equal(saved.length, 2); assert.equal(displayed.length, 2);
  const first = await request(`/api/session/${session.id}`); assert.equal(first.utterance_count, 2);
  assert.deepEqual(new Set(first.utterances.map(row => row.speaker)), new Set(['elder', 'caregiver']));
  assert.ok(first.utterances.every(row => row.text.length > 5 && row.topic_index === 0 && row.source === 'local_voice'));
  await g.saveStereoUtterance(saved[0]);
  const second = await request(`/api/session/${session.id}`); assert.equal(second.utterance_count, 2); assert.equal(displayed.length, 2); assert.equal(total, 2);
  const report = { kind: 'synthetic_session_integration_not_hardware_quality', participantCode, sessionId: session.id, credit: selected.map(style => `VOICEVOX:${style.speaker}（${style.name}）`), references,
    assertions: ['real RNNoise on two synthetic channels', 'real local Whisper and HTTP utterance save', 'both speakers/timestamps/topic preserved', 'same client ID retry produces no duplicate'], utterances: second.utterances.map(row => ({ speaker: row.speaker, text: row.text, startMs: row.start_ms, endMs: row.end_ms, topicIndex: row.topic_index })) };
  await writeFile('/tmp/stereo-session-integration.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally { service.dispose(); }
