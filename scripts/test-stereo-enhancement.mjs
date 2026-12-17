import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { tsLoader } from './test-helpers/load-ts.mjs';
import { StereoEnhancementEngine } from '../public/worklets/stereo-enhancement-core.mjs';
// The npm build targets browsers. Supply the worker feature marker in this isolated Node process.
globalThis.WorkerGlobalScope = class {};
const { Rnnoise } = await import('@shiguredo/rnnoise-wasm');
const model = await Rnnoise.load();
const load = tsLoader();
const { createStereoEnhancement, DEFAULT_ENHANCEMENT_OPTIONS } = load('lib/client/stereo-mic/enhancement.ts');
const { StereoUtteranceSegmenter, DEFAULT_DETECTION_SETTINGS } = load('lib/client/stereo-mic/segmentation.ts');
const rms = samples => Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / Math.max(1, samples.length));
const join = (frames, channel) => Float32Array.from(frames.flatMap(frame => [...frame[channel]]));
const signal = (count, level, hz = 220) => Float32Array.from({ length: count }, (_, i) => level * Math.sin(2 * Math.PI * hz * i / 48000));
function processAudio(left, right, settings = DEFAULT_ENHANCEMENT_OPTIONS, chunk = 2048, start = 0) {
  const frames = [];
  const engine = new StereoEnhancementEngine(model, settings, frame => frames.push(frame));
  for (let i = 0; i < left.length; i += chunk) engine.push({ left: left.slice(i, i + chunk), right: right.slice(i, i + chunk), firstFrame: start + i, sampleRate: 48000 });
  engine.finish(); engine.finish();
  return frames;
}

test('actual RNNoise keeps one-sided input isolated and the other channel bit-silent', () => {
  const left = signal(48000 + 137, .12);
  const silent = processAudio(left, new Float32Array(left.length));
  assert.ok(silent.every(frame => frame.right.every(sample => sample === 0)));
  const overlap = processAudio(left, signal(left.length, .02, 330));
  assert.deepEqual(join(silent, 'left'), join(overlap, 'left'), 'The opposite speaker cannot affect this channel');
  assert.ok(rms(join(overlap, 'right')) > .001);
});
test('delay compensation and flush preserve the exact common clock, raw samples and final partial block', () => {
  const count = 25137, start = 480000;
  const left = signal(count, .1), right = signal(count, .02, 330);
  const frames = processAudio(left, right, DEFAULT_ENHANCEMENT_OPTIONS, 733, start);
  assert.equal(frames[0].firstFrame, start);
  assert.equal(frames.at(-1).firstFrame + frames.at(-1).left.length, start + count);
  assert.equal(join(frames, 'left').length, count); assert.equal(join(frames, 'right').length, count);
  assert.deepEqual(join(frames, 'rawLeft'), left); assert.deepEqual(join(frames, 'rawRight'), right);
  for (let i = 1; i < frames.length; i++) assert.equal(frames[i].firstFrame, frames[i - 1].firstFrame + frames[i - 1].left.length);
});
test('actual noise suppression reduces steady noise without amplifying silence', () => {
  let seed = 17;
  const noise = Float32Array.from({ length: 48000 * 3 }, () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return (seed / 2 ** 32 * 2 - 1) * .025; });
  const frames = processAudio(noise, new Float32Array(noise.length));
  const output = join(frames, 'left');
  assert.ok(rms(output.slice(48000)) < rms(noise.slice(48000)) * .6);
  assert.ok(frames.every(frame => frame.right.every(sample => sample === 0)));
  assert.ok(Math.max(...frames.slice(-10).map(frame => frame.enhancement.left.gainDb)) < 1);
});
test('independent peak limiting prevents loud speech from clipping or reducing the opposite stream', () => {
  const frames = processAudio(signal(48000, .98), signal(48000, .01, 330));
  for (const channel of ['left', 'right']) assert.ok(join(frames, channel).every(value => Number.isFinite(value) && Math.abs(value) <= .921));
});
test('clock gaps retain both tails and do not hide missing audio', () => {
  const frames = [];
  const engine = new StereoEnhancementEngine(model, DEFAULT_ENHANCEMENT_OPTIONS, f => frames.push(f));
  engine.push({ left: signal(5000, .1), right: new Float32Array(5000), firstFrame: 0, sampleRate: 48000 });
  engine.push({ left: signal(5000, .1), right: new Float32Array(5000), firstFrame: 10000, sampleRate: 48000 });
  assert.throws(() => engine.push({ left: signal(480, .1), right: new Float32Array(480), firstFrame: 1, sampleRate: 48000 }), /backwards/);
  engine.finish();
  assert.equal(frames.reduce((n, f) => n + f.left.length, 0), 10000);
  assert.ok(frames.some((f, i) => i > 0 && f.firstFrame > frames[i - 1].firstFrame + frames[i - 1].left.length));
});
const fixturePath = '.local-stt/whisper.cpp-1.9.6/samples/jfk.wav';
test('real speech fixture: quiet voice is strengthened and raw/processed WAVs retain identical intervals', { skip: !existsSync(fixturePath) }, () => {
  const wav = readFileSync(fixturePath);
  // Existing upstream sample (not a user recording), resampled from 16kHz to 48kHz.
  const speech = Float32Array.from({ length: 48000 * 4 + 137 }, (_, i) => {
    const position = i / 3, index = Math.floor(position), fraction = position - index;
    return ((1 - fraction) * wav.readInt16LE(44 + index * 2) + fraction * wav.readInt16LE(44 + (index + 1) * 2)) / 32768 * .03;
  });
  const frames = processAudio(speech, speech.map(value => value * .4));
  const enhanced = join(frames, 'left');
  assert.ok(rms(enhanced) > rms(speech) * 3);
  assert.ok(rms(enhanced) > .012);
  const segments = [];
  const detector = new StereoUtteranceSegmenter({ sampleRate: 48000, mapping: { left: 'elder', right: 'caregiver' }, settings: DEFAULT_DETECTION_SETTINGS, onSegment: item => segments.push(item) });
  for (const frame of frames) detector.push(frame);
  detector.close();
  assert.ok(segments.some(item => item.channel === 'left'));
  assert.ok(segments.some(item => item.channel === 'right'), 'Quieter simultaneous speaker survives');
  for (const item of segments) {
    assert.ok(item.rawWav); assert.equal(item.wav.byteLength, item.rawWav.byteLength);
    assert.ok(item.processedRms > item.inputRms);
    assert.equal(new DataView(item.wav).getUint32(24, true), 16000);
  }
});

function mockWorker({ ready = true, acknowledge = true } = {}) {
  const saved = globalThis.Worker, instances = [];
  class Worker {
    messages = []; terminated = false;
    constructor(url, options) { this.url = url; this.options = options; instances.push(this); }
    postMessage(message, transfer = []) {
      const data = structuredClone(message, { transfer }); this.messages.push(data);
      if (data.type === 'init' && ready) queueMicrotask(() => this.onmessage?.({ data: { type: 'ready' } }));
      if (data.type === 'pcm' && acknowledge) queueMicrotask(() => {
        this.onmessage?.({ data: { type: 'frame', frame: data.frame } });
        this.onmessage?.({ data: { type: 'accepted' } });
      });
      if (data.type === 'finish') queueMicrotask(() => this.onmessage?.({ data: { type: 'finished' } }));
    }
    terminate() { this.terminated = true; }
  }
  globalThis.Worker = Worker;
  return { instances, restore() { if (saved === undefined) delete globalThis.Worker; else globalThis.Worker = saved; } };
}
test('worker bridge uses local assets, preserves raw ownership, and drains FIFO before finish', async () => {
  const mock = mockWorker(), received = [];
  let session;
  try {
    session = await createStereoEnhancement({ sampleRate: 48000, settings: DEFAULT_ENHANCEMENT_OPTIONS, signal: new AbortController().signal, onFrame: f => received.push(f), onError: assert.fail });
    const input = { left: signal(2048, .1), right: signal(2048, .02), firstFrame: 123, sampleRate: 48000 };
    session.push(input); await session.finish();
    assert.equal(mock.instances[0].url, '/worklets/stereo-enhancement-worker.js'); assert.equal(mock.instances[0].options.type, 'module');
    assert.equal(input.left.length, 2048); assert.equal(received.length, 1); assert.equal(received[0].firstFrame, 123);
    session.push(input); assert.equal(mock.instances[0].messages.filter(m => m.type === 'pcm').length, 1);
  } finally { session?.dispose(); assert.equal(mock.instances[0].terminated, true); mock.restore(); }
});
test('worker backlog is bounded and format errors never fall back to mixed/raw audio', async () => {
  const mock = mockWorker({ acknowledge: false }), errors = [];
  let session;
  try {
    await assert.rejects(createStereoEnhancement({ sampleRate: 44100, settings: DEFAULT_ENHANCEMENT_OPTIONS, signal: new AbortController().signal, onFrame: assert.fail, onError: assert.fail }), /48kHz/);
    session = await createStereoEnhancement({ sampleRate: 48000, settings: DEFAULT_ENHANCEMENT_OPTIONS, signal: new AbortController().signal, onFrame: assert.fail, onError: e => errors.push(e) });
    for (let i = 0; i < 13; i++) session.push({ left: new Float32Array(2048), right: new Float32Array(2048), firstFrame: i * 2048, sampleRate: 48000 });
    assert.equal(mock.instances[0].messages.filter(m => m.type === 'pcm').length, 12); assert.equal(errors.length, 1);
    await assert.rejects(session.finish(), /追いつかず/);
  } finally { session?.dispose(); mock.restore(); }
});
test('initialization cancellation terminates the worker; disabled processing remains an exact bypass', async () => {
  const mock = mockWorker({ ready: false });
  try {
    const controller = new AbortController();
    const pending = createStereoEnhancement({ sampleRate: 48000, settings: DEFAULT_ENHANCEMENT_OPTIONS, signal: controller.signal, onFrame: assert.fail, onError: assert.fail });
    controller.abort(); await assert.rejects(pending); assert.equal(mock.instances[0].terminated, true);
    const received = [];
    const bypass = await createStereoEnhancement({ sampleRate: 44100, settings: { ...DEFAULT_ENHANCEMENT_OPTIONS, noiseSuppression: false, autoGain: false }, signal: new AbortController().signal, onFrame: f => received.push(f), onError: assert.fail });
    const frame = { left: signal(441, .1), right: new Float32Array(441), firstFrame: 10, sampleRate: 44100 };
    bypass.push(frame); assert.equal(received[0], frame); bypass.dispose(); bypass.push(frame); assert.equal(received.length, 1);
  } finally { mock.restore(); }
});

test('each microphone can have a different automatic boost limit without changing the other stream', () => {
  const passthroughModel = { frameSize: 480, createDenoiseState() {
    const delayed = [];
    return { processFrame(frame) { delayed.push(frame.slice()); frame.fill(0); if (delayed.length > 2) frame.set(delayed.shift()); return 1; }, destroy() {} };
  } };
  const frames = [], input = signal(48000, .005);
  const engine = new StereoEnhancementEngine(passthroughModel, { ...DEFAULT_ENHANCEMENT_OPTIONS, maxGainDbByChannel: { left: 18, right: 0 } }, frame => frames.push(frame));
  for (let offset = 0; offset < input.length; offset += 2048) engine.push({ left: input.slice(offset, offset + 2048), right: input.slice(offset, offset + 2048), firstFrame: offset, sampleRate: 48000 });
  engine.finish();
  assert.ok(rms(join(frames, 'left')) > rms(join(frames, 'right')) * 3);
  assert.ok(frames.every(frame => frame.enhancement.right.gainDb <= .00001));
  assert.ok(frames.some(frame => frame.enhancement.left.gainDb > 12));
});

test('model input normalization restores each delayed frame level across quiet/loud transitions', () => {
  const modelPeaks = [];
  const identityModel = { frameSize: 480, createDenoiseState() {
    const history = [];
    return { processFrame(frame) {
      modelPeaks.push(Math.max(...frame.map(Math.abs)) / 32768);
      history.push(frame.slice()); frame.fill(0); if (history.length > 2) frame.set(history.shift()); return 1;
    }, destroy() {} };
  } };
  const source = Float32Array.from({ length: 480 * 24 + 137 }, (_, i) => (Math.floor(i / (480 * 3)) % 2 ? .6 : .005) * Math.sin(2 * Math.PI * 220 * i / 48000));
  const frames = [], engine = new StereoEnhancementEngine(identityModel, { ...DEFAULT_ENHANCEMENT_OPTIONS, autoGain: false }, frame => frames.push(frame));
  for (let i = 0; i < source.length; i += 733) engine.push({ left: source.slice(i, i + 733), right: new Float32Array(Math.min(733, source.length - i)), firstFrame: 90000 + i, sampleRate: 48000 });
  engine.finish(); const output = join(frames, 'left'), quietOutput = join(frames, 'quietLeft');
  let previousX = 0, previousY = 0; const pole = Math.exp(-2 * Math.PI * 60 / 48000);
  for (let i = 0; i < source.length; i++) {
    const filtered = source[i] - previousX + pole * previousY; previousX = source[i]; previousY = filtered;
    assert.ok(Math.abs(output[i] - filtered) < .000001, `wrong standard frame at sample ${i}`);
    assert.ok(Math.abs(quietOutput[i] - filtered) < .000001, `wrong quiet gain compensation at sample ${i}`);
  }
  assert.ok(modelPeaks.every(value => value <= .900001));
  assert.ok(modelPeaks.some(value => value > .015 && value < .03), 'Quiet frames are rescaled internally');
  assert.equal(output.length, source.length); assert.equal(frames[0].firstFrame, 90000);
  assert.ok(frames.every(frame => frame.right.every(value => value === 0)));
});


test('partial allocation failure releases every ordinary and quiet denoiser state', () => {
  let created = 0, destroyed = 0;
  const failingModel = { frameSize: 480, createDenoiseState() {
    if (++created === 4) throw new Error('allocation failed');
    return { processFrame() { return 0; }, destroy() { destroyed++; } };
  } };
  assert.throws(() => new StereoEnhancementEngine(failingModel, DEFAULT_ENHANCEMENT_OPTIONS, assert.fail), /allocation failed/);
  assert.equal(destroyed, 3);
});
