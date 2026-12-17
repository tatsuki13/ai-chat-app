import test from 'node:test';
import assert from 'node:assert/strict';
import { tsLoader } from './test-helpers/load-ts.mjs';
const load = tsLoader({ 'node:fs': { existsSync: () => true } });
const { StereoTranscriptionQueue, checkStereoWhisper } = load('lib/client/stereo-mic/transcription.ts');
const { applyUtteranceGain } = load('lib/client/stereo-mic/gain.ts');
const { StereoUtteranceSegmenter, DEFAULT_DETECTION_SETTINGS } = load('lib/client/stereo-mic/segmentation.ts');
const { encodePcmWav } = load('lib/remote-mic/local-audio.ts');
const { GET } = load('app/api/stereo-mic/health/route.ts');
const { POST } = load('app/api/transcribe-utterance/route.ts');
const until = async condition => {
  const deadline = performance.now() + 2000;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error('Timed out');
    await new Promise(resolve => setImmediate(resolve));
  }
};
const audio = () => new Blob([encodePcmWav(Float32Array.from({ length: 4800 }, (_, i) => .1 * Math.sin(2 * Math.PI * 220 * i / 16000)), 16000)], { type: 'audio/wav' });
const job = (id, speaker = 'elder') => ({ id, speaker, audio: audio() });
const success = (speaker = 'elder', transcript = '希望を話します。') => Response.json({ speaker, transcript, provider: 'local-whisper', model: 'small' });
function queueFixture(request) {
  const updates = [], pending = [], overflow = [];
  const queue = new StereoTranscriptionQueue({ fetch: request, retryMs: 1, onUpdate: (id, result) => updates.push({ id, ...result }), onPending: n => pending.push(n), onOverflow: () => overflow.push(true) });
  return { queue, updates, pending, overflow };
}

test('shared stereo queue serializes both speakers and reuses only the existing PC endpoint', async () => {
  let inFlight = 0, maxInFlight = 0;
  const calls = [];
  const f = queueFixture(async (url, options) => {
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight); calls.push([url, options]);
    await new Promise(resolve => setImmediate(resolve)); inFlight--;
    return success(options.body.get('speaker'));
  });
  try {
    f.queue.enqueue(job('left')); f.queue.enqueue(job('right', 'caregiver'));
    await until(() => f.pending.at(-1) === 0);
    assert.equal(maxInFlight, 1); assert.equal(calls.length, 2);
    assert.ok(calls.every(([url]) => url === '/api/transcribe-utterance'));
    assert.deepEqual(calls.map(([, options]) => options.body.get('speaker')), ['elder', 'caregiver']);
    const done = f.updates.filter(item => item.status === 'done');
    assert.deepEqual(done.map(item => item.id), ['left', 'right']);
    assert.ok(done.every(item => item.processingMs >= 0 && item.elapsedMs >= item.processingMs));
  } finally { f.queue.dispose(); }
});
test('transient failures retry at most twice, preserve WAV and ID, then allow the next speaker through', async () => {
  const calls = [];
  const f = queueFixture(async (_, options) => {
    calls.push(options.body.get('audio').name);
    return calls.length <= 3 ? Response.json({ error: 'offline' }, { status: 503 }) : success('caregiver');
  });
  try {
    f.queue.enqueue(job('failed')); f.queue.enqueue(job('next', 'caregiver'));
    await until(() => f.pending.at(-1) === 0);
    assert.deepEqual(calls, ['failed.wav', 'failed.wav', 'failed.wav', 'next.wav']);
    assert.equal(f.updates.find(item => item.status === 'error').attempts, 3);
    assert.equal(f.updates.at(-1).status, 'done');
  } finally { f.queue.dispose(); }
});
test('client errors never retry; empty results are skipped; invalid speaker/provider responses fail closed', async () => {
  for (const [response, status] of [
    [() => Response.json({ error: 'invalid' }, { status: 400 }), 'error'],
    [() => success('elder', ''), 'skipped'],
    [() => success('caregiver'), 'error'],
    [() => Response.json({ speaker: 'elder', transcript: 'bad', model: 'cloud', provider: 'openai' }), 'error'],
  ]) {
    let requests = 0;
    const f = queueFixture(async () => { requests++; return response(); });
    try {
      f.queue.enqueue(job('test')); await until(() => f.pending.at(-1) === 0);
      assert.equal(requests, 1); assert.equal(f.updates.at(-1).status, status);
    } finally { f.queue.dispose(); }
  }
});
test('queue bounds include active work, deduplicates IDs, and aborts without stale results after disposal', async () => {
  let resolve, signal;
  const f = queueFixture(async (_, options) => { signal = options.signal; return new Promise(done => { resolve = done; }); });
  f.queue.enqueue(job('first')); assert.equal(f.queue.enqueue(job('first')), false);
  for (let i = 1; i < 8; i++) assert.equal(f.queue.enqueue(job(String(i))), true);
  assert.equal(f.pending.at(-1), 8);
  assert.equal(f.queue.enqueue(job('overflow')), false); assert.equal(f.overflow.length, 1);
  assert.equal(f.updates.at(-1).id, 'overflow'); assert.equal(f.updates.at(-1).status, 'error');
  const count = f.updates.length;
  f.queue.dispose(); assert.equal(signal.aborted, true);
  resolve(success()); await new Promise(done => setImmediate(done));
  assert.equal(f.updates.length, count);
});
test('timed-out requests abort and fail after bounded retries', async () => {
  const updates = [], pending = [];
  let requests = 0;
  const queue = new StereoTranscriptionQueue({ timeoutMs: 5, retryMs: 1, onUpdate: (_, result) => updates.push(result), onPending: n => pending.push(n), onOverflow: assert.fail,
    fetch: async (_, { signal }) => new Promise((_, reject) => { requests++; signal.addEventListener('abort', () => reject(new Error('timeout'))); }) });
  try {
    queue.enqueue(job('timeout')); await until(() => pending.at(-1) === 0);
    assert.equal(requests, 3); assert.equal(updates.at(-1).status, 'error');
  } finally { queue.dispose(); }
});
test('gain keeps polarity, reports clipping and validates bounds', () => {
  const original = Float32Array.of(-.1, .1, 0);
  const adjusted = applyUtteranceGain(original, 6.020599913279624);
  assert.ok(Math.abs(adjusted.samples[0] + .2) < .00001); assert.ok(Math.abs(adjusted.samples[1] - .2) < .00001);
  assert.equal(adjusted.clippedRatio, 0); assert.ok(Math.abs(original[0] + .1) < .00001);
  const clipped = applyUtteranceGain(Float32Array.of(-.8, .8), 12);
  assert.deepEqual([...clipped.samples], [-1, 1]); assert.equal(clipped.clippedRatio, 1);
  assert.throws(() => applyUtteranceGain(original, NaN)); assert.throws(() => applyUtteranceGain(original, 25));
});
test('gain changes affect the next utterance, never the current utterance or its long continuations', () => {
  let gain = 0;
  const segments = [];
  const detector = new StereoUtteranceSegmenter({ sampleRate: 16000, mapping: { left: 'elder', right: 'caregiver' }, settings: { ...DEFAULT_DETECTION_SETTINGS, maxDurationMs: 2000 },
    getGainDb: channel => channel === 'left' ? gain : 0, onSegment: item => segments.push(item) });
  let frame = 0;
  const push = (sample, ms) => { const length = ms * 16; detector.push({ left: new Float32Array(length).fill(sample), right: new Float32Array(length), firstFrame: frame, sampleRate: 16000 }); frame += length; };
  push(.05, 200); gain = 12; push(.05, 4000); push(0, 1600); push(.05, 200); detector.close();
  assert.deepEqual(segments.map(item => item.gainDb), [0, 0, 0, 12]);
  assert.ok(new DataView(segments.at(-1).wav).getInt16(segments.at(-1).wav.byteLength - 2, true) > 6000);
});
test('health check reuses loopback verification without session DB; remote configuration is rejected', async () => {
  const savedFetch = globalThis.fetch, savedUrl = process.env.LOCAL_WHISPER_URL;
  const calls = [];
  try {
    process.env.LOCAL_WHISPER_URL = 'http://127.0.0.1:8178';
    globalThis.fetch = async (url, options) => { calls.push([url, options]); return Response.json({ status: 'ok' }); };
    const response = await GET(new Request('http://localhost/api/stereo-mic/health'));
    assert.equal(response.status, 200); assert.equal((await response.json()).ready, true);
    assert.equal(calls[0][0], 'http://127.0.0.1:8178/health'); assert.equal(calls[0][1].redirect, 'error');
    process.env.LOCAL_WHISPER_URL = 'https://example.com';
    const rejected = await GET(new Request('http://localhost/api/stereo-mic/health'));
    assert.equal(rejected.status, 503); assert.equal(calls.length, 1);
    const result = await checkStereoWhisper(new AbortController().signal, async url => { assert.equal(url, '/api/stereo-mic/health'); return Response.json({ ready: true, model: 'small', provider: 'local-whisper' }); });
    assert.equal(result.model, 'small');
    await assert.rejects(checkStereoWhisper(new AbortController().signal, async () => Response.json({ ready: true, model: 'cloud', provider: 'other' })));
  } finally { globalThis.fetch = savedFetch; if (savedUrl === undefined) delete process.env.LOCAL_WHISPER_URL; else process.env.LOCAL_WHISPER_URL = savedUrl; }
});
test('stereo queue through existing route reaches only local inference and returns speaker text without DB', async () => {
  const savedFetch = globalThis.fetch, savedUrl = process.env.LOCAL_WHISPER_URL;
  const calls = [];
  const f = queueFixture(async (url, options) => { assert.equal(url, '/api/transcribe-utterance'); return POST(new Request(`http://localhost${url}`, options)); });
  try {
    process.env.LOCAL_WHISPER_URL = 'http://127.0.0.1:8178';
    globalThis.fetch = async (url, options) => {
      calls.push([url, options]);
      return Response.json({ segments: [{ text: ' 本人の希望です。', avg_logprob: -.2, no_speech_prob: .01 }] });
    };
    f.queue.enqueue(job('id', 'caregiver')); await until(() => f.pending.at(-1) === 0);
    assert.equal(calls.length, 1); assert.equal(calls[0][0], 'http://127.0.0.1:8178/inference');
    assert.equal(calls[0][1].redirect, 'error'); assert.equal(calls[0][1].body.get('vad'), 'true');
    assert.equal(f.updates.at(-1).text, '本人の希望です。'); assert.equal(f.updates.at(-1).id, 'id');
  } finally { f.queue.dispose(); globalThis.fetch = savedFetch; if (savedUrl === undefined) delete process.env.LOCAL_WHISPER_URL; else process.env.LOCAL_WHISPER_URL = savedUrl; }
});

test('stereo context profile keeps whole-utterance decoding and accepts quiet speech without changing default filtering', async () => {
  const savedFetch = globalThis.fetch, savedUrl = process.env.LOCAL_WHISPER_URL;
  const calls = [];
  const quiet = new Blob([encodePcmWav(Float32Array.from({ length: 8000 }, (_, i) => .004 * Math.sin(2 * Math.PI * 220 * i / 16000)), 16000)], { type: 'audio/wav' });
  const request = (profile, wav = quiet) => {
    const form = new FormData(); form.append('speaker', 'elder'); form.append('audio', wav, 'test.wav');
    if (profile) form.append('recognitionProfile', profile);
    return new Request('http://localhost/api/transcribe-utterance', { method: 'POST', body: form });
  };
  try {
    process.env.LOCAL_WHISPER_URL = 'http://127.0.0.1:8178';
    globalThis.fetch = async (url, options) => { calls.push([url, options.body]); return Response.json({ segments: [{ text: '小さな声です。', avg_logprob: -.2, no_speech_prob: .01 }] }); };
    assert.equal((await (await POST(request(undefined))).json()).skipped, true); assert.equal(calls.length, 0);
    assert.equal((await (await POST(request('stereo-context'))).json()).transcript, '小さな声です。');
    assert.equal(calls[0][1].get('vad'), 'false'); assert.equal(calls[0][1].get('beam_size'), '5'); assert.equal(calls[0][1].get('best_of'), '5');
    assert.equal(calls[0][1].get('language'), 'ja'); assert.equal(calls[0][1].get('prompt'), null);
    await POST(request('default', audio()));
    assert.equal(calls[1][1].get('vad'), 'true'); assert.equal(calls[1][1].get('beam_size'), null);
    assert.equal((await POST(request('cloud'))).status, 400); assert.equal(calls.length, 2);
    const dc = new Blob([encodePcmWav(new Float32Array(8000).fill(.01), 16000)]);
    assert.equal((await (await POST(request('stereo-context', dc))).json()).skipped, true); assert.equal(calls.length, 2);
    globalThis.fetch = async () => Response.json({ text: 'unfiltered text must not leak' });
    assert.equal((await POST(request('stereo-context', audio()))).status, 502);
  } finally { globalThis.fetch = savedFetch; if (savedUrl === undefined) delete process.env.LOCAL_WHISPER_URL; else process.env.LOCAL_WHISPER_URL = savedUrl; }
});

test('the same WAV reaches smartphone and standard stereo recognition with identical inference parameters', async () => {
  const compareLoad = tsLoader({ 'node:fs': { existsSync: () => true },
    'lib/remote-mic/active-session-db.ts': { getFixedRemoteMicActiveSession: async () => ({ sessionId: 'compare', endedAt: null }) } });
  const phone = compareLoad('app/api/remote-mic/local/transcribe/route.ts');
  const pc = compareLoad('app/api/transcribe-utterance/route.ts');
  const savedFetch = globalThis.fetch, savedUrl = process.env.LOCAL_WHISPER_URL;
  const calls = [];
  try {
    process.env.LOCAL_WHISPER_URL = 'http://127.0.0.1:8178';
    globalThis.fetch = async (url, options) => {
      calls.push([url, options.body]);
      return Response.json({ segments: [{ text: '共通の音声です。', avg_logprob: -.1, no_speech_prob: .01 }] });
    };
    const wav = audio();
    const phoneForm = new FormData();
    for (const [key, value] of Object.entries({ sessionId: 'compare', role: 'elder', streamId: 'phone', transcriptId: 'phone-turn' })) phoneForm.append(key, value);
    phoneForm.append('audio', wav, 'phone.wav');
    const stereoForm = new FormData(); stereoForm.append('speaker', 'elder'); stereoForm.append('audio', wav, 'stereo.wav'); stereoForm.append('recognitionProfile', 'default');
    const phoneResponse = await phone.POST(new Request('http://localhost/api/remote-mic/local/transcribe', { method: 'POST', body: phoneForm }));
    const stereoResponse = await pc.POST(new Request('http://localhost/api/transcribe-utterance', { method: 'POST', body: stereoForm }));
    assert.equal((await phoneResponse.json()).text, (await stereoResponse.json()).transcript);
    assert.equal(calls.length, 2); assert.equal(calls[0][0], calls[1][0]);
    for (const [key, value] of calls[0][1]) {
      if (key === 'file') assert.deepEqual(await value.arrayBuffer(), await calls[1][1].get(key).arrayBuffer());
      else assert.equal(value, calls[1][1].get(key), key);
    }
  } finally { globalThis.fetch = savedFetch; if (savedUrl === undefined) delete process.env.LOCAL_WHISPER_URL; else process.env.LOCAL_WHISPER_URL = savedUrl; }
});
