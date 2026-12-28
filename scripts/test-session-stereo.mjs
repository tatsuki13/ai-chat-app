import test from 'node:test';
import assert from 'node:assert/strict';
import { tsLoader } from './test-helpers/load-ts.mjs';
// Optional nonverbal hooks use the real in-memory bus; these tests attach no recorder.
const nonverbalSignals = tsLoader()("lib/client/nonverbal/session-signals.ts");
import { componentFunctions } from './test-helpers/component-functions.mjs';
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const baseLoad = tsLoader();
const { StereoTranscriptionQueue } = baseLoad('lib/client/stereo-mic/transcription.ts');
const { DEFAULT_DETECTION_SETTINGS } = baseLoad('lib/client/stereo-mic/segmentation.ts');
const settings = { mapping: { left: 'elder', right: 'caregiver' }, detection: DEFAULT_DETECTION_SETTINGS, enhancement: { noiseSuppression: true, autoGain: true, strength: .7, maxGainDb: 18 } };
function fixture(options = {}) {
  const captures = [], processors = [], saved = [], errors = [], counts = [], requests = [], processedMeters = [], waiting = new Map(), measurements = [];
  let context = { sessionId: 's', topicId: 't1', topicIndex: 0 };
  const load = tsLoader({
    'lib/client/stereo-mic/capture.ts': { connectStereoInput: async opts => {
      const capture = { opts, info: { sampleRate: 48000, trackChannels: 2, workletChannels: 2 }, close() { this.closed = true; } }; captures.push(capture); return capture;
    } },
    'lib/client/stereo-mic/enhancement.ts': { createStereoEnhancement: async opts => {
      await options.ready;
      const processor = { opts, push: frame => opts.onFrame(options.transform ? options.transform(frame) : frame), finish: async () => { await options.tail; }, dispose() { this.disposed = true; } }; processors.push(processor); return processor;
    } },
    'lib/client/stereo-mic/transcription.ts': {
      checkStereoWhisper: async () => options.health ? options.health() : {},
      StereoTranscriptionQueue: class extends StereoTranscriptionQueue { constructor(opts) { super({ ...opts, retryMs: 1, fetch: async (_, request) => {
        requests.push(request); await options.recognize;
        return options.response ? options.response(request) : Response.json({ speaker: request.body.get('speaker'), transcript: '音声の文章', provider: 'local-whisper', model: 'small' });
      } }); } },
    },
  });
  const { SessionStereoInput } = load('lib/client/stereo-mic/session-input.ts');
  const service = new SessionStereoInput({ getContext: () => context,
    save: async item => { saved.push(item); await options.save?.(item); },
    onError: error => errors.push(error), onPending: n => counts.push(n), onMeter() {}, onMeasurement: item => measurements.push(item), onProcessedMeter: meter => processedMeters.push(meter), onTranscriptPending: (id, item) => { if (item) waiting.set(id, item); else waiting.delete(id); },
  });
  let cursor = 0;
  function push(left = .1, right = .1, length = 9600) {
    const frame = { firstFrame: cursor, sampleRate: 48000, left: new Float32Array(length).fill(left), right: new Float32Array(length).fill(right) }; cursor += length; captures.at(-1).opts.onFrame(frame);
  }
  return { service, captures, processors, saved, errors, counts, requests, processedMeters, waiting, measurements, push, setContext: value => { context = value; } };
}

test('both speakers drain DSP, recognition and DB saves before pause resolves; pause excludes AI audio', async () => {
  const recognition = deferred(), saving = deferred(), tail = deferred();
  const f = fixture({ recognize: recognition.promise, tail: tail.promise, save: () => saving.promise });
  await f.service.prepare('usb'); await f.service.resume(settings); f.push();
  let done = false; const stopping = f.service.pause().then(() => { done = true; });
  f.push(); await tick(); assert.equal(done, false); assert.equal(f.requests.length, 0);
  tail.resolve(); await tick(); assert.equal(f.waiting.size, 2); assert.equal(f.requests.length, 1); assert.equal(done, false);
  recognition.resolve(); await tick(); assert.equal(f.saved.length, 2); assert.equal(done, false);
  saving.resolve(); await stopping; assert.equal(f.waiting.size, 0);
  assert.equal(f.measurements.length, 2);
  assert.ok(f.measurements.every(item => item.status === 'saved' && item.recognitionMs >= 0 && item.queueElapsedMs >= item.recognitionMs && item.saveMs >= 0 && item.speechToSavedMs >= 0));
  assert.ok(f.measurements.every(item => !('text' in item) && !('audio' in item)));
  assert.deepEqual(f.saved.map(item => item.segment.speaker), ['elder', 'caregiver']);
  assert.ok(f.saved.every(item => item.segment.wav.byteLength > 44 && item.context.topicId === 't1'));
  assert.equal(f.counts.at(-1), 0); assert.equal(f.service.isListening, false);
  f.setContext({ sessionId: 's', topicId: 't2', topicIndex: 1 });
  await f.service.resume(settings); f.push(.1, 0); await f.service.pause();
  assert.equal(f.saved.at(-1).context.topicId, 't2'); assert.equal(f.processors.length, 2);
  assert.ok(f.processors.every(p => p.disposed)); f.service.dispose();
});

test('pause during model initialization cancels late enablement; disposal closes all resources', async () => {
  const ready = deferred(); const f = fixture({ ready: ready.promise });
  await f.service.prepare('usb'); const starting = f.service.resume(settings); const stopping = f.service.pause();
  ready.resolve(); await Promise.all([starting, stopping]);
  assert.equal(f.service.isListening, false); assert.equal(f.processors[0].disposed, true);
  f.push(); assert.equal(f.requests.length, 0); f.service.dispose(); assert.equal(f.captures[0].closed, true);
});

test('recognition failure blocks transition, keeps WAV, and explicit retry preserves ID', async () => {
  let failed = true;
  const f = fixture({ response: request => failed ? Response.json({ error: 'bad recognition' }, { status: 400 }) : Response.json({ speaker: request.body.get('speaker'), transcript: '再認識', provider: 'local-whisper', model: 'small' }) });
  await f.service.prepare('usb'); await f.service.resume(settings); f.push(.1, 0);
  await assert.rejects(f.service.pause(), /bad recognition/); assert.equal(f.counts.at(-1), 1);
  await assert.rejects(f.service.resume(settings), /bad recognition/);
  failed = false; await f.service.retry(); assert.equal(f.saved.length, 1);
  assert.equal(f.requests[0].body.get('audio').name, f.requests[1].body.get('audio').name);
  await f.service.resume(settings); assert.equal(f.service.isListening, true); f.service.dispose();
});

test('save failure retry reuses recognized text and client ID without recognizing again', async () => {
  let failed = true;
  const f = fixture({ save: async () => { if (failed) throw new Error('save lost'); } });
  await f.service.prepare('usb'); await f.service.resume(settings); f.push(.1, 0);
  await assert.rejects(f.service.pause(), /save lost/);
  failed = false; await f.service.retry(); assert.equal(f.requests.length, 1);
  assert.equal(f.saved[0].segment.id, f.saved[1].segment.id); assert.equal(f.counts.at(-1), 0); f.service.dispose();
});

test('disconnect stops input and does not silently fall back; disposal drops late recognition', async () => {
  const recognition = deferred(); const f = fixture({ recognize: recognition.promise });
  await f.service.prepare('usb'); await f.service.resume(settings); f.push(.1, 0);
  const stopping = f.service.pause(); await tick(); f.service.dispose(); recognition.resolve();
  await assert.rejects(stopping, /終了/); await tick(); assert.equal(f.saved.length, 0);
  const other = fixture(); await other.service.prepare('usb'); await other.service.resume(settings);
  other.captures[0].opts.onError(new Error('USB disconnected')); await tick();
  assert.equal(other.service.isListening, false); assert.equal(other.service.info, undefined);
  await assert.rejects(other.service.resume(settings), /再接続/); other.service.dispose();
});

test('unavailable local Whisper closes the prepared stereo capture', async () => {
  const f = fixture({ health: () => { throw new Error('offline'); } });
  await assert.rejects(f.service.prepare('usb'), /offline/); assert.equal(f.captures[0].closed, true); f.service.dispose();
});

const id = '12345678-1234-4234-9234-123456789abc';
function routeFixture() {
  const rows = new Map(); let writes = 0;
  const tx = { sessionUtterance: {
    findUnique: async ({ where }) => rows.get(where.id),
    create: async ({ data }) => { writes++; const row = { ...data, id: data.id ?? 'generated', createdAt: new Date(0) }; rows.set(row.id, row); return row; },
  } };
  const load = tsLoader({
    'lib/prisma.ts': { prisma: { session: { findUnique: async () => ({ startedAt: new Date(0), dialogueStartedAt: new Date(0) }) } } },
    'lib/server/conversation-write.ts': { ConversationWriteError: class extends Error { constructor(message, status) { super(message); this.status = status; } }, withConversationLock: async (_, run) => run(tx), assertConversationOpen: async () => {} },
  });
  const { POST } = load('app/api/utterance/route.ts');
  const post = (body = {}) => POST(new Request('http://localhost/api/utterance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: 's', speaker: 'elder', text: '希望', source: 'local_voice', clientUtteranceId: id, ...body }) }));
  return { post, writes: () => writes };
}
test('local stereo saves are idempotent; mismatched text/session and invalid IDs are rejected', async () => {
  const f = routeFixture(); const first = await f.post(), second = await f.post();
  assert.equal(first.status, 200); assert.equal(second.status, 200); assert.equal(f.writes(), 1);
  assert.equal((await f.post({ text: 'different' })).status, 409);
  assert.equal((await f.post({ session_id: 'other' })).status, 409);
  assert.equal((await f.post({ clientUtteranceId: 'bad' })).status, 400);
  assert.equal((await f.post({ source: 'manual' })).status, 400);
  assert.equal((await f.post({ clientUtteranceId: undefined, source: 'manual' })).status, 200);
});

test('question drain waits for stereo persistence and aborts actions on stereo failure', async () => {
  const gate = deferred(), calls = [];
  const g = { ...nonverbalSignals, performance: globalThis.performance, stereoInputRef: { current: { service: { pause: () => gate.promise } } }, voiceInputServiceRef: { current: null }, pendingVoiceChunksRef: { current: new Set() },
    waitForUtteranceEdits: async () => {}, commitLocalPendingUtterances: async () => {}, withTranscriptDrain: async ({ run }) => run(), refreshPersistedConversation: async () => calls.push('refresh'), sessionRef: { current: { id: 's' } }, setStatusText() {}, TranscriptDrainError: class extends Error {} };
  componentFunctions('app/session/page.tsx', ['withPersistedConversation'], g);
  const run = g.withPersistedConversation('s', async () => calls.push('question')); await tick(); assert.deepEqual(calls, []);
  gate.resolve(); await run; assert.deepEqual(calls, ['refresh', 'question']);
  g.stereoInputRef.current.service.pause = async () => { throw new Error('unsaved'); };
  await assert.rejects(g.withPersistedConversation('s', () => assert.fail()), /unsaved/);
});

test('stereo preview selection needs no DB operation and never activates smartphones', async () => {
  const calls = [];
  const g = { ...nonverbalSignals, performance: globalThis.performance, sessionRef: { current: { id: 's' } }, busyAction: null, dialogueStarted: false, microphoneModeRef: { current: 'smartphone' }, setBusyAction() {}, stopVoiceAudioInput() {}, deactivateFixedRemoteMics: async () => calls.push('deactivate'), setMicrophoneMode: value => calls.push(value), window: { localStorage: { setItem() {} } }, MICROPHONE_MODE_STORAGE_KEY: 'mode', setAudioInputError() {}, setRemoteMicControlNotice() {}, setRemoteMicStatuses() {}, setRemoteMicSessionMatches() {}, setStatusText() {}, emptyFixedRemoteMicStatus: () => ({ roles: {} }), showTemporaryErrorPrompt: assert.fail };
  componentFunctions('app/session/page.tsx', ['handleMicrophoneModeChange', 'handleConnectRemoteMics'], g);
  await g.handleMicrophoneModeChange('stereo'); assert.deepEqual(calls, ['stereo']);
  assert.equal(await g.handleConnectRemoteMics(), true);
});

test('AI playback drains stereo before playing and keeps its gate through the 800ms echo guard', async () => {
  const gate = deferred(), echo = deferred(), calls = [];
  const g = { ...nonverbalSignals, performance: globalThis.performance, crypto: globalThis.crypto, Date, console: { warn() {} },
    sessionRef: { current: { id: 's' } }, aiSpeechPlaybackRef: { current: null }, activePlaybackControlRef: { current: null }, pendingSpokenContentRef: { current: null },
    microphoneModeRef: { current: 'stereo' }, endPushToTalk() {}, setRetryableSpokenContent() {},
    setPlaybackControlValue(value) { g.activePlaybackControlRef.current = value; }, setPlaybackPhase() {}, setRemoteMicControlNotice() {},
    withPersistedConversation: async (_, run) => { calls.push('drain'); await gate.promise; return run(); },
    updateAiSpeechState: async body => { calls.push(body.action); return { state: { revision: 1 } }; }, getAiSpeechStateRevision: data => data.state.revision,
    getConnectedRemoteMicRoles: () => [], waitForRemoteMicCaptureState: async () => ({ ok: true }),
    getSpeechPlayer: () => ({ play: async ({ onStart }) => { calls.push('play'); onStart(new Date().toISOString()); return { status: 'completed', startedAt: new Date().toISOString(), endedAt: new Date().toISOString() }; } }),
    window: { setTimeout(resolve, ms) { assert.equal(ms, 800); echo.promise.then(resolve); } },
    showTemporaryErrorPrompt: assert.fail, showRemoteMicControlError: assert.fail, schedulePendingSpokenContent() {},
  };
  componentFunctions('app/session/page.tsx', ['playSpokenContent', 'logAiSpeechPlayback'], g);
  const playing = g.playSpokenContent({ contentType: 'topic', text: '音声の確認', topicId: 't', preparedAudioUsed: false });
  await tick(); assert.deepEqual(calls, ['drain']);
  gate.resolve(); await tick(); assert.deepEqual(calls, ['drain', 'start', 'play']); assert.ok(g.activePlaybackControlRef.current);
  echo.resolve(); await playing; assert.deepEqual(calls, ['drain', 'start', 'play', 'end', 'log']); assert.equal(g.activePlaybackControlRef.current, null);
});

test('late stereo save cannot write into a newly selected dialogue', async () => {
  const g = { ...nonverbalSignals, performance: globalThis.performance, sessionRef: { current: { id: 'new' } }, microphoneModeRef: { current: 'stereo' }, addUtterance: assert.fail };
  componentFunctions('app/session/page.tsx', ['saveStereoUtterance'], g);
  await assert.rejects(g.saveStereoUtterance({ context: { sessionId: 'old' } }), /切り替わりました/);
});

test('session panel renders channel mapping, independent controls, and locks changes while listening or unsaved', async () => {
  const React = await import('react'); const { renderToStaticMarkup } = await import('react-dom/server');
  const { StereoMicrophonePanel } = tsLoader()('app/session/stereo-microphone-panel.tsx');
  for (const state of [{ listening: true, pending: 0 }, { listening: false, pending: 1 }]) {
    const html = renderToStaticMarkup(React.createElement(StereoMicrophonePanel, { settings, meter: { left: .01, right: .001 }, deviceId: '', info: { label: '2ch', trackChannels: 2, sampleRate: 48000 }, ...state, busy: false, paused: true, error: '', onSettings() {}, onDevice() {} }));
    assert.match(html, /外部ステレオマイク/); assert.match(html, /left開始閾値/); assert.match(html, /right自動増幅上限/);
    assert.match(html, /aria-label="ステレオ入力デバイス"[^>]*disabled/);
  }
});


test('disconnected reconnect stays available during unrelated busy work or a stale listening flag', async () => {
  const React = await import('react'); const { renderToStaticMarkup } = await import('react-dom/server');
  const { StereoMicrophonePanel } = tsLoader()('app/session/stereo-microphone-panel.tsx');
  const props = { settings, meter: { left: .01, right: .001 }, deviceId: '', info: null, pending: 0, busy: true, paused: false, error: '切断', listening: true, onSettings() {}, onDevice() {} };
  const html = renderToStaticMarkup(React.createElement(StereoMicrophonePanel, props));
  const connect = html.match(/<button[^>]*>入力を確認・再接続<\/button>/)[0]; assert.doesNotMatch(connect, / disabled="/);
  assert.match(html, /left原音の音量/);
  const connecting = renderToStaticMarkup(React.createElement(StereoMicrophonePanel, { ...props, connecting: true }));
  assert.match(connecting.match(/<button[^>]*>入力を確認・再接続<\/button>/)[0], / disabled="/);
});

test('preview captures levels with recognition offline but sends no speech until dialogue starts', async () => {
  const f = fixture({ health: () => { throw new Error('offline'); } });
  await f.service.prepare('usb', { checkRecognition: false }); f.push(); await tick();
  assert.ok(f.service.info); assert.equal(f.service.isListening, false); assert.equal(f.requests.length, 0); assert.equal(f.saved.length, 0); f.service.dispose();
});

test('shared participant meters follow both physical channels and swapped speaker assignments', () => {
  const { speakerMeterLevels } = tsLoader()('lib/client/stereo-mic/diagnostics.ts');
  const input = { left: .04, right: .004 };
  const normal = speakerMeterLevels(input, settings.mapping), swapped = speakerMeterLevels(input, { left: 'caregiver', right: 'elder' });
  assert.ok(normal.elder > normal.caregiver && normal.caregiver > 0);
  assert.equal(swapped.elder, normal.caregiver); assert.equal(swapped.caregiver, normal.elder);
  assert.deepEqual(speakerMeterLevels({ left: 0, right: 0 }, settings.mapping), { elder: 0, caregiver: 0 });
});

test('page preflight needs no session or DB; dialogue preparation still validates recognition and phone deactivation', async () => {
  const calls = [], services = [];
  const info = { label: '2ch', trackChannels: 2, sampleRate: 48000 };
  const g = { ...nonverbalSignals, performance: globalThis.performance, sessionRef: { current: null }, stereoConnectingRef: { current: false }, stereoMountedRef: { current: true },
    stereoInputRef: { current: null }, stereoContextRef: { current: null }, microphoneModeRef: { current: 'stereo' }, stereoDeviceId: 'usb', saveStereoUtterance() {},
    async deactivateFixedRemoteMics() { calls.push('deactivate'); },
    SessionStereoInput: class {
      constructor(options) { this.options = options; services.push(this); }
      async prepare(device, options) { calls.push([device, options.checkRecognition]); return info; }
      async pause() {} dispose() {} pendingCount = 0;
    },
  };
  for (const key of ['setStereoConnecting', 'setStereoBusy', 'setStereoListening', 'setStereoError', 'setStereoInfo', 'setStereoMeter', 'setStereoPending']) g[key] = () => {};
  componentFunctions('app/session/page.tsx', ['prepareSessionStereoInput'], g);
  assert.equal(await g.prepareSessionStereoInput(), true); assert.deepEqual(calls, [['usb', false]]);
  assert.equal(await g.prepareSessionStereoInput(true), false); assert.equal(calls.length, 1);
  g.sessionRef.current = { id: 's' };
  assert.equal(await g.prepareSessionStereoInput(true), true); assert.deepEqual(calls.slice(1), ['deactivate', ['usb', true]]);
  assert.equal(g.stereoConnectingRef.current, false);
});


test('monitor reports processed levels without recognition; dialogue starts a fresh detector after preview', async () => {
  const f = fixture({ transform: frame => ({ ...frame, left: frame.left.map(value => value / 4), right: frame.right.map(value => value / 4) }) });
  await f.service.prepare('usb', { checkRecognition: false }); await f.service.monitor(settings.enhancement);
  f.push(.1, .02); await tick();
  assert.equal(f.service.isListening, false); assert.equal(f.requests.length, 0);
  assert.ok(Math.abs(f.processedMeters.at(-1).left - .025) < .0001);
  assert.ok(Math.abs(f.processedMeters.at(-1).right - .005) < .0001);
  await f.service.resume(settings); f.push(.1, 0); await f.service.pause();
  assert.equal(f.saved.length, 1); assert.equal(f.saved[0].segment.firstFrame, 9600);
  assert.equal(f.processors.length, 2); assert.equal(f.processedMeters.at(-1).left, 0); f.service.dispose();
});

test('stopping during preview model preparation cannot leave monitoring active', async () => {
  const ready = deferred(), f = fixture({ ready: ready.promise });
  await f.service.prepare('usb', { checkRecognition: false });
  const starting = f.service.monitor(settings.enhancement), stopping = f.service.pause();
  ready.resolve(); await Promise.all([starting, stopping]); f.push();
  assert.equal(f.processors[0].disposed, true); assert.equal(f.requests.length, 0); assert.equal(f.saved.length, 0); f.service.dispose();
});


test('stereo recognition uses the shared waiting bubbles for each speaker and clears only its own ID', () => {
  let live = {};
  const g = { ...nonverbalSignals, performance: globalThis.performance, sessionRef: { current: { id: 's' } }, setLiveTranscripts(update) { live = update(live); } };
  componentFunctions('app/session/page.tsx', ['updateStereoPendingTranscript', 'removeVoicePendingTranscript'], g);
  for (const [id, speaker] of [['left', 'elder'], ['right', 'caregiver']]) g.updateStereoPendingTranscript(id, { context: { sessionId: 's' }, segment: { speaker }, startedAt: new Date(0).toISOString() });
  assert.equal(Object.keys(live).length, 2); assert.equal(live['stereo:left'].text, '…'); assert.equal(live['stereo:right'].role, 'caregiver');
  g.updateStereoPendingTranscript('left', null); assert.deepEqual(Object.keys(live), ['stereo:right']);
  g.sessionRef.current = { id: 'other' }; g.updateStereoPendingTranscript('late', { context: { sessionId: 's' }, segment: {} });
  assert.equal(Object.keys(live).length, 1);
});
