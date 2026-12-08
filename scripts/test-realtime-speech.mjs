import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { componentFunctions } from "./test-helpers/component-functions.mjs";

const tick = () => new Promise(resolve => setImmediate(resolve));
process.env.OPENAI_API_KEY = "test-no-network";

function readerFixture(mode = "valid") {
  const sockets = [], commands = [];
  class Socket extends EventEmitter {
    constructor(url, options) { super(); this.url = url; this.options = options; sockets.push(this); queueMicrotask(() => this.emit("message", JSON.stringify({ type: "session.created" }))); }
    send(raw) {
      const command = JSON.parse(raw); commands.push(command);
      if (command.type === "session.update") queueMicrotask(() => this.emit("message", JSON.stringify({ type: "session.updated" })));
      if (command.type !== "response.create" || mode === "pending") return;
      const text = command.response.input[0].content[0].text;
      const events = mode === "error" ? [{ type: "error", error: { code: "access_denied" } }]
        : mode === "disconnect" ? [] : [
          { type: "response.output_audio.delta", delta: Buffer.alloc(4800).toString("base64") },
          { type: "response.output_audio_transcript.done", transcript: mode === "mismatch" ? "別の質問をします。" : text },
          { type: "response.done", response: { status: mode === "incomplete" ? "incomplete" : "completed" } },
        ];
      queueMicrotask(() => { for (const event of events) this.emit("message", JSON.stringify(event)); if (mode === "disconnect") this.emit("close"); });
    }
    terminate() { this.terminated = true; this.emit("close"); }
  }
  const module = tsLoader({ ws: { __esModule: true, default: Socket } })("lib/server/speech/realtime-reader.ts");
  return { module, sockets, commands };
}

test("Terra is the default for both question classification and minutes", () => {
  const old = [process.env.OPENAI_DIALOGUE_MODEL, process.env.OPENAI_MINUTES_MODEL];
  delete process.env.OPENAI_DIALOGUE_MODEL; delete process.env.OPENAI_MINUTES_MODEL;
  try { const c = tsLoader()("lib/ai/client.ts"); assert.equal(c.getDialogueOpenAIModel(), "gpt-6.1-terra"); assert.equal(c.getMinutesOpenAIModel(), "gpt-6.1-terra"); }
  finally { for (const [i, key] of ["OPENAI_DIALOGUE_MODEL", "OPENAI_MINUTES_MODEL"].entries()) { if (old[i] === undefined) delete process.env[key]; else process.env[key] = old[i]; } }
});

test("Realtime receives only the final text with no microphone input, tools or conversation history", async () => {
  const f = readerFixture(); const text = "普段はどのように一日を過ごしていますか？";
  const result = await f.module.generateReadAloud(text);
  assert.equal(result.audio.subarray(0, 4).toString(), "RIFF"); assert.equal(result.audio.readUInt32LE(24), 24000);
  const session = f.commands.find(c => c.type === "session.update").session;
  assert.equal(session.audio.output.speed, 1);
  assert.equal(session.audio.input.turn_detection, null); assert.deepEqual(session.tools, []); assert.equal(session.tool_choice, "none");
  const response = f.commands.find(c => c.type === "response.create").response;
  assert.equal(response.conversation, "none"); assert.equal(response.input.length, 1); assert.equal(response.input[0].content[0].text, text);
  assert.equal(f.commands.some(c => c.type.includes("input_audio")), false); assert.equal(f.sockets[0].terminated, true);
});

for (const [mode, code] of [["mismatch", "speech_text_mismatch"], ["incomplete", "incomplete_audio"], ["error", "access_denied"], ["disconnect", "realtime_disconnected"]]) {
  test(`unsafe or failed Realtime output is never returned: ${mode}`, async () => {
    const f = readerFixture(mode); await assert.rejects(f.module.generateReadAloud("元の質問ですか？"), error => error.code === code);
    assert.equal(f.sockets[0].terminated, true);
  });
}

test("cancellation terminates the paid Realtime session while generation is pending", async () => {
  const f = readerFixture("pending"), controller = new AbortController();
  const run = f.module.generateReadAloud("質問です。", controller.signal); await tick(); controller.abort();
  await assert.rejects(run, error => error.code === "cancelled"); assert.equal(f.sockets[0].terminated, true);
});

test("empty/oversized text is rejected before opening a Realtime socket", async () => {
  const f = readerFixture(); for (const text of ["", "あ".repeat(1501)]) await assert.rejects(f.module.generateReadAloud(text), error => error.status === 400);
  assert.equal(f.sockets.length, 0);
});

test("transcript verification ignores punctuation, not additions, omissions or negation", () => {
  const { normalizeReadAloudText: normalize } = readerFixture().module;
  assert.equal(normalize("「こんにちは」。\n"), normalize("こんにちは"));
  assert.notEqual(normalize("希望します"), normalize("希望しません"));
  assert.notEqual(normalize("花を見るのが好きですか？"), normalize("好きですか？"));
});

function routeFixture({ ended = false, active = true, cancelAfter = false } = {}) {
  let calls = 0, reads = 0;
  const module = tsLoader({
    "lib/prisma.ts": { prisma: { session: { findUnique: async () => ({ endedAt: ended ? new Date() : null }) } } },
    "lib/ai/speech-state.ts": { getAiSpeechState: async () => ({ active: active && !(cancelAfter && ++reads > 1), playbackId: "p" }) },
    "lib/server/speech/realtime-reader.ts": { ReadAloudError: class extends Error {}, generateReadAloud: async text => {
      calls++; return { audio: Buffer.alloc(48), model: "gpt-realtime-2.1-mini", generationMs: 5 };
    } },
  })("app/api/ai/read-aloud/route.ts");
  return { module, calls: () => calls };
}
const speechRequest = () => new Request("http://localhost/api/ai/read-aloud", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sessionId: "s", playbackId: "p", text: "固定の質問ですか？" }) });
for (const config of [{ ended: true }, { active: false }]) {
  test(`the speech route rejects ended or unmuted sessions: ${JSON.stringify(config)}`, async () => {
    const f = routeFixture(config); assert.equal((await f.module.POST(speechRequest())).status, 409); assert.equal(f.calls(), 0);
  });
}

test("the speech route serves verified WAV and rejects audio cancelled during generation", async () => {
  const f = routeFixture(); const response = await f.module.POST(speechRequest());
  assert.equal(response.status, 200); assert.equal(response.headers.get("X-Speech-Text-Verified"), "true");
  assert.equal(response.headers.get("Content-Type"), "audio/wav"); assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal((await routeFixture({ cancelAfter: true }).module.POST(speechRequest())).status, 409);
});

async function withPlayer(run, { autoEnd = true, response = "valid" } = {}) {
  const previousWindow = globalThis.window, previousFetch = globalThis.fetch;
  const stats = { audibleStarts: 0, stops: 0, posted: null, closed: 0 };
  class Context {
    state = "running"; sampleRate = 24000; destination = {};
    async resume() {} async close() { this.state = "closed"; stats.closed++; }
    createBuffer() { return { silent: true }; }
    async decodeAudioData() { return { duration: 0.1 }; }
    createBufferSource() {
      return { buffer: null, connect() {}, disconnect() {}, onended: null,
        start() { if (!this.buffer?.silent) stats.audibleStarts++; if (autoEnd || this.buffer?.silent) queueMicrotask(() => this.onended?.()); },
        stop() { stats.stops++; },
      };
    }
  }
  globalThis.window = { AudioContext: Context };
  globalThis.fetch = async (url, init) => {
    stats.posted = JSON.parse(init.body);
    if (response === "pending") return new Promise(() => {});
    if (response === "error") return Response.json({ error: "生成に失敗しました。", error_code: "speech_failed" }, { status: 502 });
    return new Response(new Uint8Array(48), { headers: { "Content-Type": "audio/wav", ...(response === "valid" ? { "X-Speech-Text-Verified": "true" } : {}) } });
  };
  const { RealtimeSpeechPlayer } = tsLoader()("lib/client/realtime-speech.ts");
  const player = new RealtimeSpeechPlayer();
  try { await run(player, stats); }
  finally { await player.close(); globalThis.fetch = previousFetch; if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; }
}
const input = { sessionId: "s", playbackId: "p", text: "確定済みの質問ですか？", onStart() {} };
test("the player plays only verified audio for the exact displayed text", async () => {
  await withPlayer(async (player, stats) => {
    player.prime(); const result = await player.play(input);
    assert.equal(result.status, "completed"); assert.equal(stats.audibleStarts, 1); assert.equal(stats.posted.text, input.text);
  });
});
for (const response of ["unverified", "error"]) {
  test(`the player rejects ${response} audio and never starts playback`, async () => {
    await withPlayer(async (player, stats) => { const result = await player.play(input); assert.equal(result.status, "failed"); assert.equal(stats.audibleStarts, 0); }, { response });
  });
}

test("cancel during network wait returns immediately without late audio playback", async () => {
  await withPlayer(async (player, stats) => {
    const run = player.play(input); player.cancel(); const result = await run;
    assert.equal(result.status, "cancelled"); assert.equal(stats.audibleStarts, 0);
  }, { response: "pending" });
});

test("cancel during playback stops and disconnects the source", async () => {
  await withPlayer(async (player, stats) => {
    const run = player.play(input); await tick(); assert.equal(stats.audibleStarts, 1);
    player.cancel(); assert.equal((await run).status, "cancelled"); assert.equal(stats.stops, 1);
  }, { autoEnd: false });
});

for (const fail of [false, true]) {
  test(`main playback ${fail ? "failure" : "success"} releases the smartphone gate`, async () => {
    const actions = [], phases = [], readTexts = [];
    const g = { crypto: globalThis.crypto, Date, console: { warn() {} },
      sessionRef: { current: { id: "s" } }, aiSpeechPlaybackRef: { current: null }, activePlaybackControlRef: { current: null }, pendingSpokenContentRef: { current: null },
      setRetryableSpokenContent() {}, setPlaybackControlValue(value) { g.activePlaybackControlRef.current = value; }, setPlaybackPhase() {},
      withPersistedConversation: async (id, run) => run(), setRemoteMicControlNotice() {},
      updateAiSpeechState: async body => { actions.push(body.action); return { state: { revision: 1 } }; },
      getAiSpeechStateRevision: data => data.state.revision, getConnectedRemoteMicRoles: () => ["elder", "caregiver"],
      waitForRemoteMicCaptureState: async ({ captureState }) => { phases.push(captureState); return { ok: true }; },
      getSpeechPlayer: () => ({ async play({ text, onStart }) { assert.deepEqual(phases, ["suppressed"]); readTexts.push(text); onStart(new Date().toISOString()); return { status: fail ? "failed" : "completed", startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), errorCode: fail ? "speech_failed" : null }; } }),
      showTemporaryErrorPrompt() {}, showRemoteMicControlError() {}, TranscriptDrainError: class extends Error {}, schedulePendingSpokenContent() {},
    };
    componentFunctions("app/session/page.tsx", ["playSpokenContent", "logAiSpeechPlayback"], g);
    await g.playSpokenContent({ contentType: "question", topicId: "current_life_values", text: input.text, preparedAudioUsed: false });
    assert.deepEqual(actions, ["start", fail ? "cancel" : "end", "log"]);
    assert.deepEqual(phases, ["suppressed", "listening"]); assert.deepEqual(readTexts, [input.text]); assert.equal(g.activePlaybackControlRef.current, null);
  });
}

test("cancellation while the start request is pending also releases its late microphone pause", async () => {
  const actions = [];
  const g = { crypto: globalThis.crypto, Date, console: { warn() {} },
    sessionRef: { current: { id: "s" } }, aiSpeechPlaybackRef: { current: null }, activePlaybackControlRef: { current: null }, pendingSpokenContentRef: { current: null },
    setRetryableSpokenContent() {}, setPlaybackControlValue() {}, setPlaybackPhase() {},
    withPersistedConversation: async (id, run) => run(), setRemoteMicControlNotice() {},
    updateAiSpeechState: async body => {
      actions.push(body.action);
      if (body.action === "start") { await tick(); g.aiSpeechPlaybackRef.current = { playbackId: "newer" }; }
      return { state: { revision: 1 } };
    },
    getAiSpeechStateRevision: data => data.state.revision, getConnectedRemoteMicRoles: () => ["elder", "caregiver"],
    waitForRemoteMicCaptureState: async () => ({ ok: true }),
    getSpeechPlayer: () => { assert.fail("a cancelled request must not play audio"); },
    showTemporaryErrorPrompt() {}, showRemoteMicControlError() {}, TranscriptDrainError: class extends Error {},
  };
  componentFunctions("app/session/page.tsx", ["playSpokenContent"], g);
  await g.playSpokenContent({ contentType: "question", text: input.text });
  assert.deepEqual(actions, ["start", "cancel"]);
  assert.equal(g.aiSpeechPlaybackRef.current.playbackId, "newer");
});

test("practice accepts suppressed microphones even though their listening-ready flag is false", async () => {
  const g = { Date, REMOTE_MIC_CONTROL_STATE_TIMEOUT_MS: 100, REMOTE_MIC_CONTROL_STATE_POLL_MS: 1,
    fetchFixedRemoteMicStatus: async () => ({ roles: { elder: { status: "connected", realtimeConnected: true, captureState: "suppressed", muted: true, ready: false } } }),
    emptyRemoteMicStatuses: () => ({}), sleep: async () => {} };
  componentFunctions("app/session/practice/page.tsx", ["waitForRemoteMicCaptureState"], g);
  assert.equal((await g.waitForRemoteMicCaptureState({ sessionId: "s", targetRoles: ["elder"], captureState: "suppressed" })).ok, true);
});

function speechStateFixture() {
  let row = { sessionId: "s", playbackId: "new", active: true, revision: 2, contentType: "question", startedAt: new Date(), expectedEndAt: new Date(Date.now() + 100000), endedAt: null, releaseAfter: null };
  const events = [];
  const module = tsLoader({
    "lib/prisma.ts": { prisma: { aISpeechState: {
      findUnique: async () => row,
      updateMany: async ({ where, data }) => { if (row.playbackId !== where.playbackId || row.revision !== where.revision) return { count: 0 }; row = { ...row, ...data, revision: row.revision + 1 }; return { count: 1 }; },
    } } },
    "lib/remote-mic/runtime-store.ts": { getRemoteMicRuntimeStore: () => ({ aiSpeechSubscribers: new Set([event => events.push(event)]) }) },
  })("lib/ai/speech-state.ts");
  return { module, events, get: () => row, expire() { row.expectedEndAt = new Date(Date.now() - 1); } };
}

test("an old playback's cancel cannot unmute the microphones for a newer playback", async () => {
  const f = speechStateFixture(); await f.module.endAiSpeech({ sessionId: "s", playbackId: "old", cancelled: true });
  assert.equal(f.get().active, true); assert.equal(f.events.length, 0);
});

test("expired playback automatically releases a stranded microphone pause", async () => {
  const f = speechStateFixture(); f.expire(); const state = await f.module.getAiSpeechState("s");
  assert.equal(state.active, false); assert.equal(f.events[0].type, "ai_speech_ended");
});
