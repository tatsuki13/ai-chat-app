import assert from "node:assert/strict";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { componentFunctions } from "./test-helpers/component-functions.mjs";

const load = tsLoader({ "node:fs": { existsSync: () => true } });
const { encodePcmWav } = load("lib/remote-mic/local-audio.ts");
const { validateLocalWav } = load("lib/server/transcription/local-whisper.ts");
const route = load("app/api/transcribe-utterance/route.ts");
const speech = (seconds = 0.2) => new File([encodePcmWav(Float32Array.from({ length: 16000 * seconds }, (_, i) => 0.1 * Math.sin(2 * Math.PI * 220 * i / 16000)), 16000)], "pc.wav", { type: "audio/wav" });
const request = (audio, speaker = "elder") => {
  const form = new FormData(); form.append("speaker", speaker); form.append("audio", audio);
  return new Request("http://localhost/api/transcribe-utterance", { method: "POST", body: form });
};

async function withLocalRecognizer(run, { offline = false } = {}) {
  const previous = globalThis.fetch, key = process.env.OPENAI_API_KEY, origin = process.env.LOCAL_WHISPER_URL;
  delete process.env.OPENAI_API_KEY; const localOnly = process.env.LLM_LOCAL_ONLY; process.env.LLM_LOCAL_ONLY = "1"; process.env.LOCAL_WHISPER_URL = "http://127.0.0.1:8178";
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (offline) throw new Error("connection refused");
    return Response.json({ segments: [{ text: "家族と散歩に行きたいです。", avg_logprob: -0.2, no_speech_prob: 0.01 }] });
  };
  try { await run(calls); }
  finally {
    globalThis.fetch = previous;
    if (localOnly === undefined) delete process.env.LLM_LOCAL_ONLY; else process.env.LLM_LOCAL_ONLY = localOnly;
    if (key === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = key;
    if (origin === undefined) delete process.env.LOCAL_WHISPER_URL; else process.env.LOCAL_WHISPER_URL = origin;
  }
}

for (const speaker of ["elder", "caregiver"]) {
  test(`PC ${speaker} audio is recognized only on loopback without an OpenAI API key`, async () => {
    await withLocalRecognizer(async calls => {
      const response = await route.POST(request(speech(), speaker));
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.speaker, speaker); assert.equal(data.transcript, "家族と散歩に行きたいです。");
      assert.equal(data.provider, "local-whisper"); assert.equal(data.skipped, false);
      assert.equal(calls.length, 1); assert.equal(calls[0].url, "http://127.0.0.1:8178/inference");
      assert.equal(calls[0].init.redirect, "error"); assert.equal(calls[0].init.body.get("language"), "ja");
      assert.equal(calls[0].init.body.get("vad"), "true");
    });
  });
}

test("long PC turns are accepted without increasing the smartphone segment limit", async () => {
  const long = speech(18);
  await assert.rejects(validateLocalWav(long), error => error.status === 400);
  await withLocalRecognizer(async calls => {
    assert.equal((await route.POST(request(long))).status, 200); assert.equal(calls.length, 1);
  });
});

test("silence is skipped locally and malformed audio or speakers cannot reach Whisper", async () => {
  await withLocalRecognizer(async calls => {
    const silence = new File([encodePcmWav(new Float32Array(16000), 16000)], "silence.wav");
    const response = await route.POST(request(silence));
    assert.equal(response.status, 200); assert.equal((await response.json()).skipped, true);
    assert.equal((await route.POST(request(new File([new Uint8Array(1024)], "wrong.webm")))).status, 400);
    assert.equal((await route.POST(request(speech(), "unknown"))).status, 400);
    assert.equal(calls.length, 0);
  });
});

test("local Whisper failure returns an error with no cloud fallback", async () => {
  await withLocalRecognizer(async calls => {
    assert.equal((await route.POST(request(speech()))).status, 503);
    assert.equal(calls.length, 1); assert.equal(calls[0].url, "http://127.0.0.1:8178/inference");
  }, { offline: true });
});

for (const fails of [false, true]) {
  test(`PC recording conversion ${fails ? "closes the decoder after failure" : "downmixes and resamples to mono PCM16 WAV"}`, async () => {
    const previous = globalThis.window; let closed = false;
    class Context {
      async decodeAudioData() {
        if (fails) throw new Error("invalid codec");
        return { length: 48000, numberOfChannels: 2, sampleRate: 48000,
          getChannelData: channel => new Float32Array(48000).fill(channel ? 0 : 0.5) };
      }
      async close() { closed = true; }
    }
    globalThis.window = { AudioContext: Context };
    try {
      const { preparePcAudioForWhisper } = tsLoader()("lib/client/pc-transcription.ts");
      const convert = preparePcAudioForWhisper(new Blob([new Uint8Array(1024)], { type: "audio/webm" }));
      if (fails) await assert.rejects(convert, /変換できません/);
      else {
        const wav = await convert; assert.equal(wav.type, "audio/wav"); assert.equal(wav.size, 32044);
        const view = new DataView(await wav.arrayBuffer());
        assert.equal(view.getUint32(24, true), 16000); assert.equal(view.getUint16(22, true), 1);
        assert.equal(view.getInt16(44, true), 8192);
        await validateLocalWav(new File([wav], "converted.wav"));
      }
      assert.equal(closed, true);
    } finally { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; }
  });
}

test("the PC client uploads converted WAV to the existing same-origin route", async () => {
  const calls = [], wav = new Blob([new Uint8Array(1024)], { type: "audio/wav" });
  const g = { Blob, FormData, Date, console: { info() {} }, normalizeSpeaker: () => "elder",
    async preparePcAudioForWhisper(blob) { assert.equal(blob.type, "audio/webm"); return wav; },
    async fetch(url, init) { calls.push({ url, init }); return Response.json({ speaker: "elder", transcript: "認識結果" }); },
  };
  componentFunctions("app/session/page.tsx", ["sendAudioChunkToStt"], g);
  const result = await g.sendAudioChunkToStt("A", new Blob([new Uint8Array(1024)], { type: "audio/webm" }), "audio/webm", 1);
  assert.equal(result.transcript, "認識結果"); assert.equal(calls[0].url, "/api/transcribe-utterance");
  assert.equal(calls[0].init.body.get("audio").type, "audio/wav");
  assert.match(calls[0].init.body.get("audio").name, /\.wav$/);
});
