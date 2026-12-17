import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { tsLoader } from './test-helpers/load-ts.mjs';
const load = tsLoader();
const { levels, decibels, encodeDiagnosticWav, DiagnosticRecording } = load('lib/client/stereo-mic/diagnostics.ts');
const { connectStereoInput, stereoConstraints } = load('lib/client/stereo-mic/capture.ts');

function processor() {
  const messages = [];
  const scope = vm.createContext({ Float32Array, currentFrame: 0, sampleRate: 48000,
    AudioWorkletProcessor: class { port = { postMessage: message => messages.push(structuredClone(message)) }; },
    registerProcessor(name, Processor) { scope.Processor = Processor; },
  });
  vm.runInContext(readFileSync('public/worklets/stereo-pcm-processor.js', 'utf8'), scope);
  const instance = new scope.Processor();
  function push(channels) {
    const output = new Float32Array(128).fill(1);
    instance.process([channels], [[output]]);
    scope.currentFrame += 128;
    assert.ok(output.every(value => value === 0), 'No microphone monitoring');
  }
  return { messages, push };
}

test('worklet keeps L and R independent and uses the same sample clock', () => {
  const { push, messages } = processor();
  for (let i = 0; i < 32; i++) push([new Float32Array(128).fill(.25), new Float32Array(128).fill(-.5)]);
  const frames = messages.filter(m => m.type === 'pcm');
  assert.equal(frames.length, 2);
  assert.ok(frames.every(f => f.left.every(v => v === .25) && f.right.every(v => v === -.5)));
  assert.equal(frames[0].firstFrame, 0); assert.equal(frames[1].firstFrame, 2048);
  assert.equal(frames[0].sampleRate, 48000);
});
test('TX1 only, TX2 only, mono/absent/extra channels never fabricated as stereo', () => {
  for (const side of [0, 1]) {
    const { push, messages } = processor();
    for (let i = 0; i < 16; i++) push([new Float32Array(128).fill(side === 0 ? .25 : 0), new Float32Array(128).fill(side === 1 ? .5 : 0)]);
    const frame = messages.find(m => m.type === 'pcm');
    assert.ok(frame[side === 0 ? 'right' : 'left'].every(v => v === 0));
  }
  for (const count of [0, 1, 3]) {
    const { push, messages } = processor();
    for (let i = 0; i < 20; i++) push(Array.from({ length: count }, () => new Float32Array(128).fill(.5)));
    assert.equal(messages.filter(m => m.type === 'pcm').length, 0);
    assert.equal(messages[0].count, count);
  }
});
test('WAV headers, native rate, PCM16 clipping and stereo interleaving', () => {
  const wav = encodeDiagnosticWav([Float32Array.of(-1, 0, 2), Float32Array.of(1, .5, -2)], 48000);
  const view = new DataView(wav);
  assert.equal(Buffer.from(wav).toString('ascii', 0, 4), 'RIFF');
  assert.equal(view.getUint32(4, true), wav.byteLength - 8);
  assert.equal(view.getUint16(22, true), 2); assert.equal(view.getUint32(24, true), 48000);
  assert.equal(view.getUint32(28, true), 192000); assert.equal(view.getUint16(32, true), 4);
  assert.equal(view.getUint32(40, true), 12);
  assert.deepEqual(Array.from({ length: 6 }, (_, i) => view.getInt16(44 + i * 2, true)), [-32768, 32767, 0, 16384, 32767, -32768]);
  assert.equal(new DataView(encodeDiagnosticWav([Float32Array.of(.25)], 44100)).getUint16(22, true), 1);
  assert.throws(() => encodeDiagnosticWav([new Float32Array(1), new Float32Array(2)], 48000));
});
test('recording stays bounded and gives matching mono and stereo audio', () => {
  const recording = new DiagnosticRecording(8, 1);
  const frame = { left: new Float32Array(6).fill(.25), right: new Float32Array(6).fill(-.5), sampleRate: 8, firstFrame: 0 };
  assert.equal(recording.push(frame), false); assert.equal(recording.push(frame), true);
  assert.equal(recording.seconds, 1);
  const wav = recording.finish();
  assert.equal(wav.left.byteLength, 60); assert.equal(wav.stereo.byteLength, 76);
  assert.equal(new DataView(wav.right).getInt16(44, true), -16384);
  assert.throws(() => recording.finish());
  assert.equal(levels(Float32Array.of(-.5, .5)).rms, .5); assert.equal(decibels(0), -96);
});

function mockBrowser({ channels = 2, workletChannels = 2, deferred = false } = {}) {
  const saved = Object.fromEntries(['window', 'navigator', 'AudioContext', 'AudioWorkletNode'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  let stopped = 0, closed = 0, constraints, nodeOptions, resolveMedia, track;
  track = { getSettings: () => ({ channelCount: channels, sampleRate: 48000 }), label: 'test stereo', stop() { stopped++; } };
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  class Context {
    sampleRate = 48000; state = 'running'; destination = {}; audioWorklet = { addModule: async () => {} };
    async resume() {} async close() { closed++; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  }
  class Node {
    port = { onmessage: null, close() {} };
    constructor(context, name, options) { nodeOptions = options; }
    connect() { queueMicrotask(() => {
      this.port.onmessage?.({ data: { type: 'channels', count: workletChannels } });
      if (workletChannels === 2) this.port.onmessage?.({ data: { type: 'pcm', left: new Float32Array(2), right: new Float32Array(2), sampleRate: 48000 } });
    }); }
    disconnect() {}
  }
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: { isSecureContext: true, AudioWorkletNode: Node } },
    navigator: { configurable: true, value: { mediaDevices: { getUserMedia: async value => { constraints = value; return deferred ? new Promise(resolve => { resolveMedia = resolve; }) : stream; } } } },
    AudioContext: { configurable: true, value: Context }, AudioWorkletNode: { configurable: true, value: Node },
  });
  return { get stopped() { return stopped; }, get closed() { return closed; }, get constraints() { return constraints; }, get nodeOptions() { return nodeOptions; }, track,
    resolve() { resolveMedia(stream); }, restore() { for (const [key, descriptor] of Object.entries(saved)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; } },
  };
}
test('capture confirms native stereo, disables corrections, releases resources on disconnect', async () => {
  const browser = mockBrowser();
  try {
    const controller = new AbortController();
    const connected = await connectStereoInput({ deviceId: 'usb', signal: controller.signal, onFrame() {}, onError() {} });
    assert.equal(connected.info.workletChannels, 2);
    assert.deepEqual(browser.constraints, stereoConstraints('usb'));
    assert.equal(browser.constraints.audio.echoCancellation, false);
    assert.equal(browser.constraints.audio.noiseSuppression, false); assert.equal(browser.constraints.audio.autoGainControl, false);
    assert.equal(browser.nodeOptions.channelCountMode, 'max'); assert.equal(browser.nodeOptions.channelInterpretation, 'discrete');
    controller.abort(); connected.close();
    assert.equal(browser.stopped, 1); assert.equal(browser.closed, 1);
  } finally { browser.restore(); }
});
test('mono, unknown track count and mono worklet are rejected with cleanup', async () => {
  for (const options of [{ channels: 1 }, { channels: null }, { workletChannels: 1 }]) {
    const browser = mockBrowser(options);
    try {
      await assert.rejects(connectStereoInput({ deviceId: '', signal: new AbortController().signal, onFrame() {}, onError() {} }));
      assert.equal(browser.stopped, 1); assert.equal(browser.closed, 1);
    } finally { browser.restore(); }
  }
});
test('late permission resolution after cancellation stops the returned track', async () => {
  const browser = mockBrowser({ deferred: true });
  try {
    const controller = new AbortController();
    const pending = connectStereoInput({ deviceId: '', signal: controller.signal, onFrame() {}, onError() {} });
    await new Promise(resolve => setImmediate(resolve));
    controller.abort(); browser.resolve();
    await assert.rejects(pending); assert.equal(browser.stopped, 1); assert.equal(browser.closed, 1);
  } finally { browser.restore(); }
});
test('physical disconnection notifies the caller and releases audio resources', async () => {
  const browser = mockBrowser();
  try {
    let error;
    await connectStereoInput({ deviceId: '', signal: new AbortController().signal, onFrame() {}, onError(cause) { error = cause; } });
    browser.track.onended();
    assert.match(error.message, /切断/); assert.equal(browser.stopped, 1); assert.equal(browser.closed, 1);
  } finally { browser.restore(); }
});
