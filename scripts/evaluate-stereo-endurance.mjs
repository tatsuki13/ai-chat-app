// Real-time endurance benchmark. No browser/device validation. Fixed synthetic speech only.
// Optional integration evaluation. Uses ONLY installed services on 127.0.0.1;
// the synthetic sentences below contain no user recordings or conversation data.
import assert from 'node:assert/strict';
import { componentFunctions } from './test-helpers/component-functions.mjs';
import { writeFile, readFile, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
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


const seconds = Number(process.argv.find(value => value.startsWith('--seconds='))?.split('=')[1] ?? 1800);
if (!Number.isFinite(seconds) || seconds < 10 || seconds > 1800) throw new Error('seconds must be 10..1800');
const output = process.argv.find(value => value.startsWith('--output='))?.slice(9) ?? '/tmp/stereo-endurance.json';
const base = 'http://127.0.0.1:3000', model = await Rnnoise.load();
async function request(path, options = {}) {
  const response = await fetch(new URL(path, base), { ...options, redirect: 'error', signal: AbortSignal.timeout(65000) });
  const data = await response.json(); if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`); return data;
}
const post = (path, body, method = 'POST') => request(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const participantCode = `STEREO-ENDURANCE-${Date.now()}`;
let { session } = await post('/api/session/start', { participant_code: participantCode, condition: 'synthetic-stereo-endurance' });
({ session } = await post(`/api/session/${session.id}`, { start_dialogue: true }, 'PATCH'));
let input, displayed = [], total = 0, pending = 0, maximumPending = 0, benchStart = 0;
const errors = [], saved = [], recognition = [], itemById = new Map(), memory = [];
const g = { ...tsLoader()("lib/client/nonverbal/display-timing.ts"), sessionRef: { current: session }, microphoneModeRef: { current: 'stereo' }, postJson: post,
  setUtterances(update) { displayed = update(displayed); }, syncUtterancesRef: value => value, limitUtteranceState: value => value.slice(-30), compareUtterancesByTime: (a, b) => a.start_ms - b.start_ms,
  markSessionUsed() {}, fetchSessionDetail: id => request(`/api/session/${id}`), setUtteranceTotal: n => { total = n; },
};
componentFunctions('app/session/page.tsx', ['addUtterance', 'saveStereoUtterance'], g);
const real = tsLoader()('lib/client/stereo-mic/transcription.ts');
const load = tsLoader({
  'lib/client/stereo-mic/capture.ts': { connectStereoInput: async options => { input = options.onFrame; return { info: { sampleRate: 48000, trackChannels: 2, workletChannels: 2 }, close() {} }; } },
  'lib/client/stereo-mic/enhancement.ts': { createStereoEnhancement: async options => {
    const engine = new StereoEnhancementEngine(model, options.settings, options.onFrame);
    return { push: frame => engine.push(frame), finish: async () => engine.finish(), dispose: () => engine.finish() };
  } },
  'lib/client/stereo-mic/transcription.ts': { ...real,
    checkStereoWhisper: signal => real.checkStereoWhisper(signal, (path, options) => fetch(new URL(path, base), options)),
    StereoTranscriptionQueue: class extends real.StereoTranscriptionQueue { constructor(options) { super({ ...options,
      fetch: (path, init) => fetch(new URL(path, base), { ...init, redirect: 'error' }),
      onUpdate(id, result) {
        if (['done', 'skipped', 'error'].includes(result.status)) recognition.push({ id, ...result, atSeconds: (performance.now() - benchStart) / 1000 });
        options.onUpdate(id, result);
      },
    }); } },
  },
});
const { SessionStereoInput } = load('lib/client/stereo-mic/session-input.ts');
const { DEFAULT_DETECTION_SETTINGS } = load('lib/client/stereo-mic/segmentation.ts');
const config = { mapping: { left: 'elder', right: 'caregiver' }, detection: DEFAULT_DETECTION_SETTINGS, enhancement: settings };
const service = new SessionStereoInput({
  getContext: () => ({ sessionId: session.id, topicId: session.current_topic_id, topicIndex: 0 }),
  save: async item => {
    await g.saveStereoUtterance(item);
    const speechEnded = Date.parse(item.startedAt) + item.segment.speechEndedAtMs - item.segment.startedAtMs;
    saved.push({ id: item.segment.id, speaker: item.segment.speaker, text: item.text, firstFrame: item.segment.firstFrame,
      endFrame: item.segment.endFrame, speechFrame: item.segment.firstFrame + (item.segment.speechStartedAtMs - item.segment.startedAtMs) * 48,
      speechToSavedMs: Date.now() - speechEnded, savedAtSeconds: (performance.now() - benchStart) / 1000 });
    itemById.delete(item.segment.id);
  },
  onTranscriptPending(id, item) { if (item) itemById.set(id, item); else itemById.delete(id); },
  onError: error => errors.push({ message: error.message, atSeconds: (performance.now() - benchStart) / 1000 }),
  onPending(n) { pending = n; maximumPending = Math.max(maximumPending, n); }, onMeter() {},
});
const normalizedSpeech = speech.map(samples => {
  const rms = Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
  return samples.map(value => value * .04 / rms);
});
const expected = [], schedule = [
  { offset: 0, channels: [0], scale: 1, label: 'left_only' }, { offset: 8, channels: [1], scale: 1, label: 'right_only' },
  { offset: 16, channels: [0, 1], scale: 1, label: 'simultaneous' }, { offset: 24, channels: [0, 1], scale: .1125, label: 'unequal_simultaneous' },
];
for (let cycle = 0; cycle * 32 < seconds; cycle++) for (const slot of schedule) for (const channel of slot.channels) {
  const start = cycle * 32 + slot.offset;
  if (start + speech[channel].length / 48000 <= seconds) expected.push({ cycle, condition: slot.label, channel, speaker: channel ? 'caregiver' : 'elder', startFrame: start * 48000, endFrame: start * 48000 + speech[channel].length, reference: references[channel], matches: [] });
}
const processTargets = new Map();
async function sampleResources() {
  const own = process.memoryUsage(); const items = [];
  for (const pid of await readdir('/proc').catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      let category = processTargets.get(pid);
      if (!category) {
        const command = await readFile(`/proc/${pid}/cmdline`, 'utf8');
        category = Number(pid) === process.pid ? 'evaluator' : /whisper-server/.test(command) ? 'whisper' : /next-server|next\/dist\/bin\/next/.test(command) ? 'nextjs' : null;
        if (!category) continue;
        processTargets.set(pid, category);
      }
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8'), end = stat.lastIndexOf(')');
      const fields = stat.slice(end + 2).split(' ');
      items.push({ pid: Number(pid), category, cpuTicks: Number(fields[11]) + Number(fields[12]), rssBytes: Number(fields[21]) * 4096 });
    } catch { /* Process exited while sampling. */ }
  }
  memory.push({ seconds: (performance.now() - benchStart) / 1000, ownRssBytes: own.rss, heapUsedBytes: own.heapUsed, pending, processes: items });
}
const normalize = text => text.normalize('NFKC').replace(/[\p{P}\p{Z}\p{S}]/gu, '');
function cer(reference, text) {
  const a = [...normalize(reference)], b = [...normalize(text)]; let row = b.map((_, index) => index + 1); row.unshift(0);
  for (let i = 0; i < a.length; i++) { const next = [i + 1]; for (let j = 0; j < b.length; j++) next.push(Math.min(next[j] + 1, row[j + 1] + 1, row[j] + (a[i] === b[j] ? 0 : 1))); row = next; }
  return row[b.length] / Math.max(1, a.length);
}
function summary(values) { const sorted = [...values].sort((a, b) => a - b); return { count: sorted.length, min: sorted[0] ?? null, median: sorted[Math.floor(sorted.length * .5)] ?? null, p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * .95))] ?? null, max: sorted.at(-1) ?? null }; }
let stopping = false, fedFrames = 0;
process.once('SIGINT', () => { stopping = true; });
try {
  await service.prepare('synthetic-real-time'); await service.resume(config); benchStart = performance.now();
  let nextSample = 0, nextProgress = 0;
  const length = Math.floor(seconds * 48000);
  for (let offset = 0; offset < length && !stopping; offset += 2048) {
    const deadline = benchStart + offset / 48;
    if (performance.now() < deadline) await delay(deadline - performance.now());
    const count = Math.min(2048, length - offset), left = new Float32Array(count), right = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const absolute = offset + i, cyclePos = absolute % (32 * 48000);
      for (const slot of schedule) {
        const index = cyclePos - slot.offset * 48000;
        if (index < 0) continue;
        if (slot.channels.includes(0) && index < normalizedSpeech[0].length) left[i] = normalizedSpeech[0][index];
        if (slot.channels.includes(1) && index < normalizedSpeech[1].length) right[i] = normalizedSpeech[1][index] * slot.scale;
      }
    }
    input({ left, right, firstFrame: offset, sampleRate: 48000 }); fedFrames = offset + count;
    const elapsed = (performance.now() - benchStart) / 1000;
    if (elapsed >= nextSample) { await sampleResources(); nextSample += 5; }
    if (elapsed >= nextProgress) { console.log(JSON.stringify({ event: 'progress', elapsedSeconds: Math.round(elapsed), targetSeconds: seconds, saved: saved.length, pending, maximumPending, errors: errors.length })); nextProgress += 60; }
    if (errors.length) break;
  }
  try { await service.pause(); } catch (error) { if (!errors.some(item => item.message === error.message)) errors.push({ message: error.message, atSeconds: (performance.now() - benchStart) / 1000 }); }
  await sampleResources();
  const falsePositives = [];
  for (const item of saved) {
    const match = expected.filter(candidate => candidate.speaker === item.speaker && Math.abs(candidate.startFrame - item.speechFrame) < 48000 * 2).sort((a, b) => Math.abs(a.startFrame - item.speechFrame) - Math.abs(b.startFrame - item.speechFrame))[0];
    if (match) match.matches.push(item); else falsePositives.push(item);
  }
  const completeExpected = expected.filter(item => item.endFrame <= fedFrames);
  const incompleteExpected = expected.filter(item => item.startFrame < fedFrames && item.endFrame > fedFrames);
  const outcomes = completeExpected.map(item => ({ cycle: item.cycle, condition: item.condition, speaker: item.speaker, reference: item.reference, text: item.matches.map(row => row.text).join(''), segments: item.matches.length, cer: cer(item.reference, item.matches.map(row => row.text).join('')) }));
  const report = { kind: 'real_time_synthetic_endurance_not_hardware_or_smartphone_comparison', participantCode, sessionId: session.id,
    requestedSeconds: seconds, actualSeconds: (performance.now() - benchStart) / 1000, fedFrames, fedSeconds: fedFrames / 48000, stoppedEarly: stopping || errors.length > 0, settings: config,
    credit: selected.map(style => `VOICEVOX:${style.speaker}（${style.name}）`), errors, plannedTurns: expected.length, unsentTurns: expected.filter(item => item.startFrame >= fedFrames).length, incompleteTurns: incompleteExpected.length, expectedTurns: completeExpected.length, savedTurns: saved.length,
    missingTurns: outcomes.filter(item => !item.text).length, splitTurns: outcomes.filter(item => item.segments > 1).length, falsePositives: falsePositives.length,
    maximumPending, queueElapsedMs: summary(recognition.filter(item => item.status === 'done').map(item => item.elapsedMs)), speechToSavedMs: summary(saved.map(item => item.speechToSavedMs)),
    outcomes, recognition, memory, limits: ['Node capture/worker wrapper replaces browser hardware path', 'No acoustic crosstalk or smartphone browser processing', 'CPU ticks are raw Linux counters; UI/browser CPU is not measured', 'Fixed neutral synthetic sentences; not natural ACP dialogue quality'] };
  await writeFile(output, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ event: 'complete', output, seconds: report.actualSeconds, expected: report.expectedTurns, saved: report.savedTurns, missing: report.missingTurns, errors: report.errors.length, maximumPending, latency: report.speechToSavedMs }));
} finally { service.dispose(); }
