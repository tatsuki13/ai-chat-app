import assert from "node:assert/strict";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
// Optional nonverbal hooks use the real in-memory bus; these tests attach no recorder.
const nonverbalSignals = tsLoader()("lib/client/nonverbal/session-signals.ts");
import { componentFunctions } from "./test-helpers/component-functions.mjs";

const tick = () => new Promise(resolve => setImmediate(resolve));

function wav() {
  const audio = Buffer.alloc(48);
  audio.write("RIFF"); audio.write("WAVE", 8);
  return audio;
}

async function withReader(run, mode = "valid") {
  const previousFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: new URL(url), ...init });
    if (mode === "pending") return new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    if (mode === "offline") throw new TypeError("fetch failed");
    const query = new URL(url).pathname === "/audio_query";
    if ((mode === "query-error" && query) || (mode === "synthesis-error" && !query)) return new Response(null, { status: 500 });
    if (query) return Response.json(mode === "invalid-query" ? {} : { accent_phrases: [], speedScale: 0.8 });
    return new Response(mode === "invalid-audio" ? "not audio" : wav());
  };
  try { await run(tsLoader()("lib/server/speech/realtime-reader.ts"), calls); }
  finally { globalThis.fetch = previousFetch; }
}

test("Terra is the default for both question classification and minutes", () => {
  const old = [process.env.OPENAI_DIALOGUE_MODEL, process.env.OPENAI_MINUTES_MODEL];
  delete process.env.OPENAI_DIALOGUE_MODEL; delete process.env.OPENAI_MINUTES_MODEL;
  try { const c = tsLoader()("lib/ai/client.ts"); assert.equal(c.getDialogueOpenAIModel(), "gpt-6.1-terra"); assert.equal(c.getMinutesOpenAIModel(), "gpt-6.1-terra"); }
  finally { for (const [i, key] of ["OPENAI_DIALOGUE_MODEL", "OPENAI_MINUTES_MODEL"].entries()) { if (old[i] === undefined) delete process.env[key]; else process.env[key] = old[i]; } }
});

test("VOICEVOX receives the exact final text locally and returns WAV at fixed voice and speed", async () => {
  await withReader(async (reader, calls) => {
    const text = "普段はどのように一日を過ごしていますか？ & # +";
    const result = await reader.generateReadAloud(text);
    assert.equal(result.audio.subarray(0, 4).toString(), "RIFF");
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url.origin, "http://127.0.0.1:50021");
    assert.equal(calls[0].url.pathname, "/audio_query");
    assert.equal(calls[0].url.searchParams.get("text"), text);
    for (const call of calls) { assert.equal(call.method, "POST"); assert.equal(call.url.searchParams.get("speaker"), "2"); }
    assert.equal(calls[1].url.pathname, "/synthesis");
    assert.deepEqual(JSON.parse(calls[1].body), { accent_phrases: [], speedScale: 1, outputSamplingRate: 24000, outputStereo: false });
  });
});

for (const [mode, code] of [["query-error", "voicevox_query_failed"], ["synthesis-error", "voicevox_synthesis_failed"], ["offline", "voicevox_unavailable"], ["invalid-query", "invalid_voicevox_query"], ["invalid-audio", "invalid_audio"]]) {
  test(`failed VOICEVOX output is never returned: ${mode}`, async () => {
    await withReader(async reader => {
      await assert.rejects(reader.generateReadAloud("元の質問ですか？"), error => error.code === code);
    }, mode);
  });
}

test("cancellation aborts the pending local request", async () => {
  await withReader(async (reader, calls) => {
    const controller = new AbortController();
    const run = reader.generateReadAloud("質問です。", controller.signal); await tick(); controller.abort();
    await assert.rejects(run, error => error.code === "cancelled");
    assert.equal(calls.length, 1); assert.equal(calls[0].signal.aborted, true);
  }, "pending");
});

test("generation timeout aborts the local request", async () => {
  await withReader(async (reader, calls) => {
    const previous = globalThis.setTimeout;
    let timeout;
    globalThis.setTimeout = (callback, ms) => { assert.equal(ms, 35000); timeout = callback; return previous(() => {}, 35000); };
    try {
      const run = reader.generateReadAloud("質問です。"); timeout();
      await assert.rejects(run, error => error.code === "speech_timeout");
      assert.equal(calls[0].signal.aborted, true);
    } finally { globalThis.setTimeout = previous; }
  }, "pending");
});

test("empty/oversized text and pre-cancelled requests never reach VOICEVOX", async () => {
  await withReader(async (reader, calls) => {
    for (const text of ["", "あ".repeat(1501)]) await assert.rejects(reader.generateReadAloud(text), error => error.status === 400);
    await assert.rejects(reader.generateReadAloud("質問", AbortSignal.abort()), error => error.code === "cancelled");
    assert.equal(calls.length, 0);
  });
});

function routeFixture({ ended = false, active = true, cancelAfter = false } = {}) {
  let calls = 0, reads = 0;
  const module = tsLoader({
    "lib/prisma.ts": { prisma: { session: { findUnique: async () => ({ endedAt: ended ? new Date() : null }) } } },
    "lib/ai/speech-state.ts": { getAiSpeechState: async () => ({ active: active && !(cancelAfter && ++reads > 1), playbackId: "p" }) },
    "lib/server/speech/realtime-reader.ts": { ReadAloudError: class extends Error {}, generateReadAloud: async text => {
      calls++; return { audio: Buffer.alloc(48), generationMs: 5 };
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

test("local-only model profiles can use local VOICEVOX without a cloud audio exception", async () => {
  const previous = process.env.LLM_LOCAL_ONLY;
  process.env.LLM_LOCAL_ONLY = "1";
  try {
    const response = await routeFixture().module.POST(speechRequest());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Speech-Engine"), "voicevox");
  } finally {
    if (previous === undefined) delete process.env.LLM_LOCAL_ONLY; else process.env.LLM_LOCAL_ONLY = previous;
  }
});

test("the speech route serves VOICEVOX WAV and rejects audio cancelled during generation", async () => {
  const f = routeFixture(); const response = await f.module.POST(speechRequest());
  assert.equal(response.status, 200); assert.equal(response.headers.get("X-Speech-Engine"), "voicevox");
  assert.equal(response.headers.get("X-Speech-Text-Verified"), null);
  assert.equal(response.headers.get("Content-Type"), "audio/wav"); assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal((await routeFixture({ cancelAfter: true }).module.POST(speechRequest())).status, 409);
});

async function withPlayer(run, { autoEnd = true, response = "valid", autoPlaying = true, playError = null } = {}) {
  const previousAudio = globalThis.Audio, previousFetch = globalThis.fetch;
  const stats = { audibleStarts: 0, stops: 0, posted: null, audio: null, stages: [] };
  class Media extends EventTarget {
    src = ""; preload = ""; active = false;
    constructor() { super(); stats.audio = this; }
    async play() {
      if (this.src.startsWith('data:')) return;
      if (playError) throw new DOMException('Playback rejected', playError);
      this.active = true;
      if (autoPlaying) queueMicrotask(() => {
        if (!this.active) return;
        stats.audibleStarts++; this.dispatchEvent(new Event('playing'));
        if (autoEnd) { this.active = false; this.dispatchEvent(new Event('ended')); }
      });
    }
    pause() { if (this.active) stats.stops++; this.active = false; }
    load() {} removeAttribute() { this.src = ''; }
  }
  globalThis.Audio = Media;
  globalThis.fetch = async (url, init) => {
    stats.posted = JSON.parse(init.body);
    if (response === "pending") return new Promise(resolve => { stats.resolveFetch = resolve; });
    if (response === "error") return Response.json({ error: "生成に失敗しました。", error_code: "speech_failed" }, { status: 502 });
    return new Response(new Uint8Array(48), { headers: { "Content-Type": "audio/wav", ...(response === "valid" ? { "X-Speech-Engine": "voicevox" } : {}) } });
  };
  const { RealtimeSpeechPlayer } = tsLoader()("lib/client/realtime-speech.ts");
  const player = new RealtimeSpeechPlayer();
  try { await run(player, stats); }
  finally { await player.close(); globalThis.fetch = previousFetch; if (previousAudio === undefined) delete globalThis.Audio; else globalThis.Audio = previousAudio; }
}
const input = { sessionId: "s", playbackId: "p", text: "確定済みの質問ですか？", onStart() {} };
test("the player plays VOICEVOX audio for the displayed text", async () => {
  await withPlayer(async (player, stats) => {
    player.prime(); const result = await player.play(input);
    assert.equal(result.status, "completed"); assert.equal(stats.audibleStarts, 1); assert.equal(stats.posted.text, input.text);
  });
});
for (const response of ["unknown-engine", "error"]) {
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
    const g = { ...nonverbalSignals, performance: globalThis.performance, crypto: globalThis.crypto, Date, console: { warn() {} },
      sessionRef: { current: { id: "s" } }, aiSpeechPlaybackRef: { current: null }, activePlaybackControlRef: { current: null }, pendingSpokenContentRef: { current: null },
      setRetryableSpokenContent() {}, setPlaybackControlValue(value) { g.activePlaybackControlRef.current = value; }, setPlaybackPhase() {},
      microphoneModeRef: { current: "smartphone" }, endPushToTalk() {}, withPersistedConversation: async (id, run) => run(), setRemoteMicControlNotice() {},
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
  const g = { ...nonverbalSignals, performance: globalThis.performance, crypto: globalThis.crypto, Date, console: { warn() {} },
    sessionRef: { current: { id: "s" } }, aiSpeechPlaybackRef: { current: null }, activePlaybackControlRef: { current: null }, pendingSpokenContentRef: { current: null },
    setRetryableSpokenContent() {}, setPlaybackControlValue() {}, setPlaybackPhase() {},
    microphoneModeRef: { current: "smartphone" }, endPushToTalk() {}, withPersistedConversation: async (id, run) => run(), setRemoteMicControlNotice() {},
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
  const g = { ...nonverbalSignals, performance: globalThis.performance, Date, REMOTE_MIC_CONTROL_STATE_TIMEOUT_MS: 100, REMOTE_MIC_CONTROL_STATE_POLL_MS: 1,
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

test('play() resolution is not start: only playing reveals and notifies, once across buffering', async()=>{
 await withPlayer(async(player,stats)=>{
  const starts=[],stages=[];
  const run=player.play({...input,onStart:at=>starts.push(at),onTiming:stage=>stages.push(stage)});
  await tick();assert.equal(starts.length,0);assert.deepEqual(stages,['synthesis_requested','synthesis_received','playback_requested']);
  stats.audio.dispatchEvent(new Event('playing'));stats.audio.dispatchEvent(new Event('playing'));
  assert.equal(starts.length,1);assert.equal(stages.at(-1),'playing');stats.audio.dispatchEvent(new Event('ended'));
  assert.equal((await run).status,'completed');
 },{autoPlaying:false});
});
for(const playError of ['NotAllowedError','NotSupportedError'])test(`play rejection reports recoverable ${playError}`,async()=>{
 await withPlayer(async(player)=>{
  const result=await player.play({...input,onStart:()=>assert.fail('failed playback cannot be observed as started')});
  assert.equal(result.status,'failed');assert.equal(result.startedAt,null);
  assert.equal(result.errorCode,playError==='NotAllowedError'?'autoplay_blocked':playError);
 },{playError});
});
test('media error releases the player and does not report a false start',async()=>{
 await withPlayer(async(player,stats)=>{
  const run=player.play({...input,onStart:()=>assert.fail()});await tick();stats.audio.dispatchEvent(new Event('error'));
  assert.equal((await run).status,'failed');assert.equal(stats.audio.src,'');
 },{autoPlaying:false});
});
test('a response arriving after cancellation cannot play or publish start',async()=>{
 await withPlayer(async(player,stats)=>{
  const run=player.play({...input,onStart:()=>assert.fail()});player.cancel();assert.equal((await run).status,'cancelled');
  stats.resolveFetch(new Response(new Uint8Array(48),{headers:{'Content-Type':'audio/wav','X-Speech-Engine':'voicevox'}}));
  await tick();assert.equal(stats.audibleStarts,0);
 },{response:'pending'});
});
