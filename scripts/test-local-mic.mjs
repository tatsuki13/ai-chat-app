import assert from "node:assert/strict";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";

const load = tsLoader({ "node:fs": { existsSync: () => true } });
const { encodePcmWav, PcmUtteranceSegmenter, LocalAudioCapture } = load("lib/remote-mic/local-audio.ts");
const { LocalTranscriptionQueue } = load("lib/remote-mic/local-transcription-queue.ts");
const { getLocalWhisperConfig, checkLocalWhisper, transcribeLocalWav, validateLocalWav } = load("lib/server/transcription/local-whisper.ts");
const audio = () => new File([encodePcmWav(Float32Array.from({ length: 3200 }, (_, i) => 0.1 * Math.sin(2 * Math.PI * 220 * i / 16000)), 16000)], "test.wav", { type: "audio/wav" });
const until = async (condition) => {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for queue");
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

test("Android PCM is resampled to valid mono 16kHz PCM16 without a codec dependency", async () => {
  const wav = encodePcmWav(new Float32Array(48000).fill(0.5), 48000);
  const view = new DataView(wav);
  assert.equal(wav.byteLength, 32044);
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(22, true), 1);
  assert.equal(view.getInt16(44, true), 16384);
  for (const rate of [8000, 16000, 44100]) {
    const converted = new DataView(encodePcmWav(new Float32Array(rate).fill(0.5), rate));
    assert.equal(converted.byteLength, 32044);
    assert.equal(converted.getUint32(24, true), 16000);
    assert.equal(converted.getInt16(44, true), 16384);
    assert.equal(converted.getInt16(converted.byteLength - 2, true), 16384);
  }
  await validateLocalWav(new File([wav], "valid.wav"));
  const malformed = wav.slice(0); new DataView(malformed).setUint16(22, 2, true);
  await assert.rejects(validateLocalWav(new File([malformed], "invalid.wav")), error => error.status === 400);
  await assert.rejects(validateLocalWav(new File([new Uint8Array(400001)], "large.wav")), error => error.status === 400);
});

function segmenter(options = {}) {
  const starts = [], segments = [], discarded = [];
  let sequence = 0;
  const detector = new PcmUtteranceSegmenter({ sampleRate: 16000,
    onStart: (...args) => starts.push(args), onSegment: item => segments.push(item),
    onDiscard: id => discarded.push(id), createId: () => String(++sequence), ...options });
  let timestamp = 10000;
  const frame = (level, count = 1) => {
    for (let i = 0; i < count; i++) { timestamp += 100; detector.push(new Float32Array(1600).fill(level), timestamp); }
  };
  return { detector, starts, segments, discarded, frame };
}

test("silence sends no audio; speech is finalized once with capture timestamps after a pause", () => {
  const t = segmenter();
  t.frame(0, 10); assert.equal(t.starts.length, 0);
  t.frame(0.1, 3); t.frame(0, 7);
  assert.equal(t.segments.length, 1);
  assert.equal(t.segments[0].endedAt, 12000);
  assert.ok(t.segments[0].startedAt < 11100);
  t.detector.flush(); assert.equal(t.segments.length, 1);
});

test("short acknowledgements are retained; a click is discarded; long speech is bounded", () => {
  const t = segmenter({ maxSegmentMs: 800 });
  t.frame(0.1, 1); t.detector.flush(); assert.deepEqual(t.discarded, ["1"]);
  t.frame(0.1, 2); t.detector.flush(); assert.equal(t.segments.length, 1);
  t.frame(0.1, 16); assert.equal(t.segments.length, 3);
  assert.ok(t.segments.every(segment => segment.samples.length <= 12800));
});

test("AI suppression and stop flush once and prevent later audio from being captured", () => {
  const nodes = [];
  const node = () => { const n = { gain: { value: 1 }, connect() {}, disconnect() { this.disconnected = true; } }; nodes.push(n); return n; };
  const processor = node();
  const segments = [];
  const context = { sampleRate: 16000, destination: {}, createMediaStreamSource: node, createScriptProcessor: () => processor, createGain: node };
  const capture = new LocalAudioCapture(context, {}, { onStart() {}, onDiscard() {}, onSegment: value => segments.push(value) });
  const event = { inputBuffer: { getChannelData: () => new Float32Array(4096).fill(0.1) } };
  processor.onaudioprocess(event); assert.equal(segments.length, 0);
  capture.setPaused(false); processor.onaudioprocess(event);
  capture.setPaused(true); assert.equal(segments.length, 1);
  processor.onaudioprocess(event); capture.close(); assert.equal(segments.length, 1);
  assert.equal(capture.ready, false); assert.equal(processor.onaudioprocess, null);
});

test("local endpoint configuration rejects remote servers and redirect credentials", () => {
  const saved = process.env.LOCAL_WHISPER_URL;
  try {
    for (const url of ["https://api.openai.com", "http://192.168.1.2:8178", "http://localhost@evil.test", "http://127.0.0.1:8178/cloud"]) {
      process.env.LOCAL_WHISPER_URL = url;
      assert.throws(getLocalWhisperConfig, /loopback/);
    }
    process.env.LOCAL_WHISPER_URL = "http://127.0.0.1:8178";
    assert.equal(getLocalWhisperConfig().origin, "http://127.0.0.1:8178");
  } finally { saved === undefined ? delete process.env.LOCAL_WHISPER_URL : process.env.LOCAL_WHISPER_URL = saved; }
});

test("inference sends audio only to loopback, in Japanese, without an OpenAI API key", async () => {
  const original = globalThis.fetch, saved = process.env.OPENAI_API_KEY;
  const calls = [];
  delete process.env.OPENAI_API_KEY;
  globalThis.fetch = async (url, options) => {
    calls.push([url, options]);
    return Response.json(url.endsWith("/health") ? { status: "ok" } : { text: "unfiltered", segments: [{ text: " 本人の希望です。\n ", avg_logprob: -0.2, no_speech_prob: 0.02 }] });
  };
  try {
    await checkLocalWhisper();
    const result = await transcribeLocalWav(audio());
    assert.equal(result.text, "本人の希望です。");
    assert.equal(result.provider, "local-whisper");
    assert.ok(calls.every(([url, options]) => url.startsWith("http://127.0.0.1:8178/") && options.redirect === "error"));
    assert.equal(calls[1][1].body.get("language"), "ja");
    assert.equal(calls[1][1].body.get("vad"), "true");
    assert.equal(calls[1][1].body.get("response_format"), "verbose_json");
    assert.equal(calls[1][1].body.get("suppress_non_speech"), "true");
    assert.equal(calls[1][1].body.has("prompt"), false, "recognition must not be primed with unspoken instruction text");
    assert.ok(calls[1][1].body.get("file") instanceof File);
  } finally { globalThis.fetch = original; if (saved !== undefined) process.env.OPENAI_API_KEY = saved; }
});

const job = (role, sessionId = "session-1") => ({ sessionId, role, streamId: `${role}-stream`, transcriptId: `${role}-utterance`, captureEpoch: 1,
  startedAt: "2026-12-08T00:00:00.000Z", endedAt: "2026-12-08T00:00:01.000Z", audio: audio() });
const success = form => Response.json({ text: "認識結果", model: "small", provider: "local-whisper",
  ...Object.fromEntries(["sessionId", "role", "streamId", "transcriptId"].map(key => [key, form.get(key)])) });

test("two speakers keep their role and original session when queued across reconnects", async () => {
  const results = [], pending = [], calls = [];
  const queue = new LocalTranscriptionQueue({ onResult: (item, data) => results.push([item, data]),
    onError: assert.fail, onDiscard: assert.fail, onPending: n => pending.push(n),
    fetch: async (_, options) => { calls.push(options.body); return success(options.body); } });
  queue.enqueue(job("elder", "old-session")); queue.enqueue(job("caregiver", "new-session"));
  await until(() => results.length === 2);
  assert.deepEqual(results.map(([item]) => [item.sessionId, item.role]), [["old-session", "elder"], ["new-session", "caregiver"]]);
  assert.deepEqual(calls.map(form => form.get("role")), ["elder", "caregiver"]);
  assert.equal(pending.at(-1), 0); queue.dispose();
});

test("transient upload failure retains the same audio and transcript identity for retry", async () => {
  let requests = 0; const results = [], errors = [];
  const queue = new LocalTranscriptionQueue({ onResult: item => results.push(item), onError: message => errors.push(message),
    onDiscard: assert.fail, onPending() {}, retryMs: 5,
    fetch: async (_, options) => { if (++requests === 1) throw new Error("offline"); return success(options.body); } });
  const input = job("elder"); queue.enqueue(input);
  await until(() => results.length === 1);
  assert.equal(results[0], input); assert.equal(requests, 2); assert.equal(errors.length, 1); queue.dispose();
});

test("ended sessions are discarded instead of being relabelled as the next session", async () => {
  const discarded = [];
  const queue = new LocalTranscriptionQueue({ onResult: assert.fail, onError: assert.fail,
    onDiscard: item => discarded.push(item), onPending() {}, fetch: async () => Response.json({ error: "active session mismatch" }, { status: 409 }) });
  queue.enqueue(job("caregiver", "ended")); await until(() => discarded.length === 1);
  assert.equal(discarded[0].sessionId, "ended"); queue.dispose();
});

function localRoute(activeSession = { sessionId: "session-1", endedAt: null }) {
  const transcriptions = [];
  const routeLoad = tsLoader({
    "lib/remote-mic/active-session-db.ts": { getFixedRemoteMicActiveSession: async () => activeSession },
    "lib/server/transcription/local-whisper.ts": {
      LocalTranscriptionError: load("lib/server/transcription/local-whisper.ts").LocalTranscriptionError,
      validateLocalWav,
      transcribeLocalWav: async file => { transcriptions.push(file); return { text: "文字です", model: "small", provider: "local-whisper" }; },
    },
  });
  return { POST: routeLoad("app/api/remote-mic/local/transcribe/route.ts").POST, transcriptions };
}
function audioRequest(role, sessionId = "session-1") {
  const form = new FormData(); form.append("audio", audio());
  for (const [key, value] of Object.entries({ sessionId, role, streamId: `${role}-stream`, transcriptId: `${role}-utterance` })) form.append(key, value);
  return new Request("http://localhost/api/remote-mic/local/transcribe", { method: "POST", body: form });
}

test("local transcription API preserves speaker identity and rejects inactive sessions before inference", async () => {
  const route = localRoute();
  for (const role of ["elder", "caregiver"]) {
    const response = await route.POST(audioRequest(role));
    assert.equal(response.status, 200);
    const data = await response.json(); assert.equal(data.role, role); assert.equal(data.streamId, `${role}-stream`);
  }
  assert.equal((await route.POST(audioRequest("invalid"))).status, 400);
  assert.equal((await route.POST(audioRequest("elder", "old-session"))).status, 409);
  assert.equal(route.transcriptions.length, 2);
});

test("saved local finals retain provider, role and capture timing, and duplicate IDs are idempotent", async () => {
  const rows = [];
  const routeLoad = tsLoader({
    "lib/prisma.ts": { prisma: {
      async $transaction(run) { return run(this); },
      async $queryRaw() { return []; },
      session: { findUnique: async () => ({ condition: "dialogue", startedAt: new Date("2026-12-08T00:00:00Z"), dialogueStartedAt: new Date("2026-12-08T00:00:00Z"), currentTopicId: "topic", currentTopicIndex: 0 }) },
      sessionUtterance: {
        findFirst: async ({ where }) => rows.find(row => Object.entries(where).every(([key, value]) => row[key] === value)) ?? null,
        findMany: async () => [],
        create: async ({ data }) => { const row = { ...data, id: `id-${rows.length}`, createdAt: new Date(), updatedAt: new Date() }; rows.push(row); return row; },
      },
    } },
    "lib/remote-mic/active-session-db.ts": { getFixedRemoteMicActiveSession: async () => ({ sessionId: "session-1", mode: "dialogue", participantCode: "P001", endedAt: null }) },
    "lib/ai/speech-state.ts": { getAiSpeechState: async () => null },
  });
  const { POST } = routeLoad("app/api/remote-mic/realtime/transcript/route.ts");
  for (const role of ["elder", "caregiver", "elder"]) {
    const input = { ...job(role), audio: undefined, text: `${role}の発話です`, model: "small", provider: "local-whisper", blockedAtCapture: false, finalizedAt: "2026-12-08T00:00:10Z" };
    const response = await POST(new Request("http://localhost/transcript", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }));
    assert.equal(response.status, 200);
  }
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.speaker), ["elder", "caregiver"]);
  assert.ok(rows.every(row => row.asrProvider === "local-whisper" && row.asrModel === "small" && row.startMs === 0 && row.endMs === 1000));
});

const { waitForPendingTranscriptions, withTranscriptDrain, acknowledgeTranscriptDrain } = load("lib/remote-mic/wait-for-transcripts.ts");
test("question/topic/minutes boundary waits for both speakers' finals and refreshes persisted text", async () => {
  let pending = 2, refreshed = 0;
  await waitForPendingTranscriptions({ pendingCount: () => pending, isCurrent: () => true,
    refresh: async () => { refreshed++; if (refreshed > 1) pending--; }, pollMs: 1 });
  assert.equal(pending, 0); assert.equal(refreshed, 3);
});
test("unresolved speech and session changes block downstream AI processing", async () => {
  await assert.rejects(waitForPendingTranscriptions({ pendingCount: () => 1, isCurrent: () => true,
    refresh: async () => {}, timeoutMs: 0 }), /文字起こし/);
  await assert.rejects(waitForPendingTranscriptions({ pendingCount: () => 0, isCurrent: () => false,
    refresh: async () => assert.fail("must not refresh the next session") }), /切り替わり/);
});

test("a discarded or finalized event closes the waiting bubble even when a partial arrives later", () => {
  const { trackLiveTranscriptEvent } = load("lib/remote-mic/control-events.ts");
  const settled = new Set();
  const clip = { sessionId: "session-1", role: "elder", streamId: "stream", transcriptId: "clip" };
  assert.ok(trackLiveTranscriptEvent(settled, { ...clip, type: "transcript.discarded" }));
  assert.equal(trackLiveTranscriptEvent(settled, { ...clip, type: "transcript.partial" }), null);
  assert.ok(trackLiveTranscriptEvent(settled, { ...clip, type: "transcript.final" }));
  assert.equal(trackLiveTranscriptEvent(settled, { ...clip, type: "transcript.partial" }), null);
  assert.ok(trackLiveTranscriptEvent(settled, { ...clip, type: "transcript.partial", sessionId: "session-2" }));
});

test("PC waits for both phones without live events and releases the pause only after the operation", async () => {
  let row = null;
  let polled = false;
  let failOperation = false;
  const store = {
    async findUnique() { polled = true; return row; },
    async createMany({ data }) { if (row) return { count: 0 }; row = { ...data }; return { count: 1 }; },
    async updateMany({ where, data }) {
      if (!row || row.sessionId !== where.sessionId || (where.requestId && row.requestId !== where.requestId) ||
          (where.expiresAt?.lte && row.expiresAt > where.expiresAt.lte)) return { count: 0 };
      row = { ...row, ...data };
      return { count: 1 };
    },
    async deleteMany({ where }) {
      if (row?.sessionId === where.sessionId && row.requestId === where.requestId) row = null;
    },
  };
  const routeLoad = tsLoader({
    "lib/prisma.ts": { prisma: { remoteMicTranscriptDrain: store } },
    "lib/remote-mic/active-session-db.ts": { getFixedRemoteMicActiveSession: async () => ({ sessionId: "session-1" }) },
    "lib/remote-mic/fixed-role-state-db.ts": { getFixedRemoteMicRoleStates: async () => ({
      elder: { captureState: "listening", realtimeConnected: true },
      caregiver: { captureState: "error", realtimeConnected: false },
    }) },
  });
  const { GET, POST } = routeLoad("app/api/remote-mic/local/drain/route.ts");
  const original = globalThis.fetch;
  globalThis.fetch = (url, init) => (init?.method === "POST" ? POST : GET)(new Request(`http://localhost${url}`, init));
  let entered = false;
  try {
    const start = () => withTranscriptDrain({ sessionId: "session-1", isCurrent: () => true, onPending() {}, async run() {
      assert.ok(row);
      assert.equal(row.elderPending || row.caregiverPending, false);
      entered = true;
      if (failOperation) throw new Error("operation failed");
      return "done";
    } });
    const operation = start();
    await until(() => polled && row);
    const { requestId } = row;
    await assert.rejects(start(), /別の操作/);
    assert.equal(row.requestId, requestId);
    assert.equal(await acknowledgeTranscriptDrain("session-1", requestId, "elder"), true);
    assert.equal(await acknowledgeTranscriptDrain("session-1", "stale", "caregiver"), false);
    assert.equal(entered, false);
    assert.equal(await acknowledgeTranscriptDrain("session-1", requestId, "caregiver"), true);
    assert.equal(await operation, "done");
    assert.equal(row, null);

    failOperation = true;
    const failing = start();
    const rejected = assert.rejects(failing, /operation failed/);
    await until(() => row);
    await acknowledgeTranscriptDrain("session-1", row.requestId, "elder");
    await acknowledgeTranscriptDrain("session-1", row.requestId, "caregiver");
    await rejected;
    assert.equal(row, null);
  } finally { globalThis.fetch = original; }
});


test("silent recordings return no text without contacting any inference server", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => assert.fail("silence must not reach inference");
  try {
    const quiet = new File([encodePcmWav(new Float32Array(32000), 16000)], "quiet.wav");
    const result = await transcribeLocalWav(quiet);
    assert.equal(result.text, "");
  } finally { globalThis.fetch = original; }
});

test("a missing speech detector cannot fall back to unfiltered or cloud transcription", async () => {
  const withoutModel = tsLoader({ "node:fs": { existsSync: () => false } })("lib/server/transcription/local-whisper.ts");
  await assert.rejects(withoutModel.checkLocalWhisper(), error => error.status === 503 && /モデル/.test(error.message));
  await assert.rejects(withoutModel.transcribeLocalWav(audio()), error => error.status === 503 && /モデル/.test(error.message));
});
