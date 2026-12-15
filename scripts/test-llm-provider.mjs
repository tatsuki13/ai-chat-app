import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { configureLocalLlm } from "./local-llm-profiles.mjs";

const originalEnv = { ...process.env };
const queueKey = Symbol.for("acp.ollama.inference");
afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  delete globalThis[queueKey];
});

const messages = [{ role: "user", content: "private-participant-marker" }];
const text = { type: "text" };
const json = { type: "json_object" };
const schema = { type: "object", additionalProperties: false, required: ["value"], properties: { value: { type: "string" } } };
const structured = { type: "json_schema", json_schema: { name: "sample", strict: true, schema } };
const complete = (content = '{"value":"ok"}') => ({ done: true, message: { content }, prompt_eval_count: 2,
  eval_count: 3, load_duration: 4e6, prompt_eval_duration: 5e6, eval_duration: 6e6, total_duration: 15e6 });

function fixture(t, env = {}, respond = () => complete()) {
  for (const key of Object.keys(process.env)) {
    if (/^(ACP_OLLAMA_|LLM_|OLLAMA_|OPENAI_|FINAL_MINUTES_OPENAI_)/.test(key)) delete process.env[key];
  }
  Object.assign(process.env, { OPENAI_API_KEY: "secret-key", ...env });
  const openai = [];
  const local = [];
  const logs = [];
  for (const level of ["info", "warn"]) t.mock.method(console, level, (...args) => logs.push(args));
  const load = tsLoader({
    "lib/ai/client.ts": {
      getDialogueOpenAIModel: () => process.env.OPENAI_DIALOGUE_MODEL || "dialogue-api",
      getMinutesOpenAIModel: () => process.env.OPENAI_MINUTES_MODEL || "minutes-api",
      getDefaultOpenAITimeoutMs: () => Number(process.env.OPENAI_TIMEOUT_MS || 60000),
      createOpenAIClient: options => ({
        responses: { create: async body => {
          openai.push({ api: "responses", body, options });
          return { output_text: "plain response", usage: { input_tokens: 2, output_tokens: 3 } };
        } },
        chat: { completions: { create: async body => {
          openai.push({ api: "chat", body, options });
          if (process.env.OPENAI_API_KEY === "mock-error") {
            throw Object.assign(new Error(messages[0].content), { status: 503 });
          }
          return { choices: [{ message: { content: '{"value":"ok"}' } }] };
        } } },
      }),
    },
    "node:http": {
      Agent: class {},
      request(url, options, receive) {
        assert.equal(url.origin, "http://127.0.0.1:11434");
        assert.equal(options.method, ["/api/tags", "/api/ps"].includes(url.pathname) ? "GET" : "POST");
        assert.equal(options.headers?.Authorization, undefined);
        const req = new EventEmitter();
        options.signal.addEventListener("abort", () => req.emit("error", new Error("aborted")), { once: true });
        req.end = async body => {
          const path = url.pathname;
          const payload = body ? JSON.parse(body) : undefined;
          local.push({ path, payload });
          try {
            const result = await respond(path, payload);
            if (options.signal.aborted) return;
            const data = result ?? (path === "/api/show" ? { model_info: { "general.architecture": "qwen35" } }
              : path === "/api/generate" ? { done: true, done_reason: "unload" } : complete());
            receive({ statusCode: data.status ?? 200, async *[Symbol.asyncIterator]() {
              yield Buffer.from(data.raw ?? JSON.stringify(data));
            } });
          } catch (error) {
            req.emit("error", error);
          }
        };
        return req;
      },
    },
  });
  const llm = load("lib/ai/provider.ts");
  const generate = (operation, format, extra = {}) => llm.generateLlm({ operation, format, messages, ...extra });
  return { load, llm, generate, local, openai, logs };
}

test("OpenAI is the default and preserves API selection, models, timeouts and output formats", async t => {
  const f = fixture(t, { OPENAI_DIALOGUE_MODEL: "old-dialogue", OPENAI_MINUTES_MODEL: "old-minutes",
    OPENAI_TIMEOUT_MS: "456", FINAL_MINUTES_OPENAI_TIMEOUT_MS: "789" });
  assert.equal((await f.generate("moderator", text, { maxOutputTokens: 160 })).content, "plain response");
  await f.generate("question", json, { disableRetries: true });
  await f.generate("minutes", structured);
  assert.deepEqual(f.openai.map(({ api, body, options }) => [api, body.model, options.timeout, options.maxRetries, options.logLevel]), [
    ["responses", "old-dialogue", undefined, undefined, "off"],
    ["chat", "old-dialogue", 456, 0, "off"],
    ["chat", "old-minutes", 789, undefined, "off"],
  ]);
  assert.equal(f.openai[0].body.max_output_tokens, 160);
  assert.deepEqual(f.openai[1].body.response_format, json);
  assert.deepEqual(f.openai[2].body.response_format, structured);
  assert.deepEqual(f.local, []);
});

test("per-purpose overrides apply over the default for questions, classification, moderator and minutes", async t => {
  const f = fixture(t, { LLM_PROVIDER: "ollama", LLM_DIALOGUE_PROVIDER: "openai" }, () => undefined);
  assert.equal((await f.generate("question", json)).provider, "openai");
  assert.equal((await f.generate("slot_classification", json)).provider, "openai");
  assert.equal((await f.generate("moderator", text)).provider, "openai");
  assert.equal((await f.generate("minutes", structured)).provider, "ollama");
  process.env.LLM_PROVIDER = "openai";
  process.env.LLM_MINUTES_PROVIDER = "ollama";
  assert.equal((await f.generate("minutes", structured)).provider, "ollama");
});

test("Swallow uses its own prompt on the question path while other Ollama models use the common prompt", async t => {
  const model = "hf.co/mmnga/Llama-3.1-Swallow-8B-Instruct-v0.5-gguf:Q4_K_M";
  const question = "花を見るとき、具体的にどのようなことが楽しいですか？";
  const conversationalQuestion = "花を見るとき、どんなことが楽しいですか？";
  const action = {
    type: "ask_question", current_topic_id: "current_life_values", selected_slot_id: null,
    question_type: "values", source_type: "utterance", evidence_utterance_ids: ["u1"],
    support_for_utterance_id: null, transition_phrase: "", question,
    decision_reason: "question_generated", model_reported_reason: "楽しみにしていることの理由を聞く",
  };
  const f = fixture(t, { LLM_PROVIDER: "ollama", OLLAMA_DIALOGUE_MODEL: model }, (path, body) => {
    if (path !== "/api/chat") return undefined;
    return complete(JSON.stringify({
      next_action: action,
      ...(body.format.properties.slot_updates ? { slot_updates: [], unmatchedUtteranceIds: ["u1"] } : {}),
    }));
  });
  const acp = f.load("lib/acp-mvp.ts");
  const llm = f.load("lib/llm.ts");
  const utterances = [{ id: "u1", speaker: "elder", text: "毎朝、庭の花を見るのが楽しみです。", topic_id: "current_life_values" }];
  const context = { currentTopic: "current_life_values", utterances, utterancesToClassify: utterances,
    slotStates: acp.createEmptySlotStates() };
  assert.equal((await llm.generateNextQuestionAction(context)).nextQuestion.question, conversationalQuestion);
  assert.equal((await llm.updateSlotsAndGenerateNextQuestionAction(context)).nextQuestion.question, conversationalQuestion);
  process.env.OLLAMA_DIALOGUE_MODEL = "gemma4:e4b-it-qat";
  assert.equal((await llm.generateNextQuestionAction(context)).nextQuestion.question, question);
  configureLocalLlm("gpt-oss-swallow");
  assert.equal((await llm.generateNextQuestionAction(context)).nextQuestion.question, question);

  const requests = f.local.filter(call => call.path === "/api/chat").map(call => call.payload);
  const prompts = requests.map(body => body.messages[0].content);
  assert.match(prompts[0], /本人が一つの答えを返せる/);
  assert.match(prompts[0], /発話分類は別の処理が行います/);
  assert.match(prompts[1], /本人が一つの答えを返せる/);
  assert.match(prompts[1], /分類の根拠はunprocessed_utterancesだけです/);
  assert.match(prompts[2], /保存済みのスロット充足状態/);
  assert.doesNotMatch(prompts[2], /本人が一つの答えを返せる/);
  assert.equal(prompts[3], prompts[2]);
  assert.equal(requests[3].think, "medium");
  assert.equal(requests[0].model, model);
});

test("Ollama maps all formats and settings and logs metrics without private content", async t => {
  const f = fixture(t, {
    LLM_PROVIDER: "ollama", LLM_LOCAL_ONLY: "1", OLLAMA_DIALOGUE_MODEL: "qwen3.5:4b",
    OLLAMA_MINUTES_MODEL: "qwen3.5:9b", OLLAMA_MINUTES_TEMPERATURE: "0.1",
    OLLAMA_MINUTES_NUM_CTX: "12288", OLLAMA_MINUTES_THINK: "true", OLLAMA_MINUTES_KEEP_ALIVE: "2m",
  }, (path, body) => path === "/api/chat" ? complete(body.format ? undefined : "local plain") : undefined);
  assert.equal((await f.generate("moderator", text, { maxOutputTokens: 160 })).content, "local plain");
  await f.generate("question", json, { regenerationCount: 1 });
  await f.generate("minutes", structured);
  const chats = f.local.filter(call => call.path === "/api/chat").map(call => call.payload);
  assert.equal(chats[0].format, undefined);
  assert.equal(chats[0].options.num_predict, 160);
  assert.deepEqual(chats[1], { model: "qwen3.5:4b:local", messages, stream: false, format: "json",
    options: { temperature: 0.2, num_ctx: 4096, num_predict: 512 }, think: false, keep_alive: "5m" });
  assert.deepEqual(chats[2], { model: "qwen3.5:9b:local", messages, stream: false, format: schema,
    options: { temperature: 0.1, num_ctx: 12288, num_predict: 3072 }, think: true, keep_alive: "2m" });
  assert.deepEqual(f.openai, []);
  const metrics = f.logs.find(([label, fields]) => label === "[llm inference]" && fields.regenerationCount === 1)[1];
  assert.deepEqual([metrics.inputTokens, metrics.outputTokens, metrics.modelLoadMs, metrics.inputProcessingMs,
    metrics.outputGenerationMs, metrics.ollamaTotalMs], [2, 3, 4, 5, 6, 15]);
  assert.doesNotMatch(JSON.stringify(f.logs), /private-participant-marker|local plain|secret-key/);
});

test("classification completes before unload; another dialogue generation waits through minutes", async t => {
  let release;
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const generation = new Promise(resolve => { release = resolve; });
  const chatOrder = [];
  const f = fixture(t, { LLM_PROVIDER: "ollama", OLLAMA_DIALOGUE_MODEL: "qwen3.5:4b",
    OLLAMA_MINUTES_MODEL: "qwen3.5:9b" }, async (path, { model }) => {
    if (path === "/api/chat" || path === "/api/generate") chatOrder.push([path, model]);
    if (path === "/api/chat" && chatOrder.length === 1) {
      started();
      await generation;
    }
  });
  const classification = f.generate("slot_classification", json);
  await running;
  const minute = f.generate("minutes", structured);
  const question = f.generate("question", json);
  assert.deepEqual(chatOrder, [["/api/chat", "qwen3.5:4b"]]);
  release();
  await Promise.all([classification, minute, question]);
  assert.deepEqual(chatOrder, [
    ["/api/chat", "qwen3.5:4b"], ["/api/generate", "qwen3.5:4b"], ["/api/chat", "qwen3.5:9b"],
    ["/api/generate", "qwen3.5:9b"], ["/api/chat", "qwen3.5:4b"],
  ]);
  assert.ok(f.local.filter(call => call.path === "/api/generate").every(call => call.payload.keep_alive === 0));
});

test("local-only rejects an OpenAI override and leaves room for an Ollama minutes override", async t => {
  const f = fixture(t, { LLM_PROVIDER: "ollama", LLM_DIALOGUE_PROVIDER: "openai", LLM_LOCAL_ONLY: "1" }, () => undefined);
  await assert.rejects(f.generate("question", json), { code: "cloud_disabled" });
  assert.equal((await f.generate("minutes", structured)).provider, "ollama");
  assert.deepEqual(f.openai, []);
  process.env.LLM_LOCAL_ONLY = "typo";
  await assert.rejects(f.generate("minutes", structured), { code: "invalid_config" });
});

test("remote alias, cloud tag, HTTP errors, redirects, broken bodies and incomplete responses never invoke OpenAI", async t => {
  let fault;
  const f = fixture(t, { LLM_PROVIDER: "ollama" }, path => {
    if (fault === "remote" && path === "/api/show") return { remote_host: "https://example.test", model_info: { family: "qwen" } };
    if (path === "/api/chat") {
      if (fault === "connection") throw new Error(messages[0].content);
      if (fault === "broken") return { raw: "not JSON" };
      if (fault === "incomplete") return { ...complete('{"value":'), done_reason: "length" };
      return { status: fault, error: messages[0].content };
    }
  });
  fault = "remote";
  await assert.rejects(f.generate("question", json), { code: "nonlocal_model" });
  assert.deepEqual(f.local.map(call => call.path), ["/api/show"]);
  process.env.OLLAMA_DIALOGUE_MODEL = "qwen3.5:cloud";
  await assert.rejects(f.generate("question", json), { code: "nonlocal_model" });
  assert.equal(f.local.length, 1);
  delete process.env.OLLAMA_DIALOGUE_MODEL;
  for (const status of [302, 500]) {
    fault = status;
    await assert.rejects(f.generate("question", json), { code: "http_error", status });
  }
  for (const [value, code] of [["broken", "invalid_response"], ["incomplete", "incomplete_response"], ["connection", "connection_failed"]]) {
    fault = value;
    await assert.rejects(f.generate("question", json), { code });
  }
  assert.deepEqual(f.openai, []);
  assert.doesNotMatch(JSON.stringify(f.logs), /private-participant-marker|example.test/);
});

test("OpenAI error bodies are omitted from logs and errors", async t => {
  const f = fixture(t, { OPENAI_API_KEY: "mock-error" });
  await assert.rejects(f.generate("question", json), { code: "http_error", status: 503 });
  assert.deepEqual(f.local, []);
  assert.doesNotMatch(JSON.stringify(f.logs), /private-participant-marker/);
});

test("timeout covers HTTP and the queue; expired queued work never reaches the daemon", async t => {
  let started;
  const running = new Promise(resolve => { started = resolve; });
  const f = fixture(t, { LLM_PROVIDER: "ollama", OLLAMA_DIALOGUE_TIMEOUT_MS: "60",
    OLLAMA_MINUTES_TIMEOUT_MS: "10" }, async path => {
    if (path === "/api/chat") {
      started();
      await delay(90);
    }
  });
  const question = assert.rejects(f.generate("question", json), { code: "timeout" });
  await running;
  await assert.rejects(f.generate("minutes", structured), { code: "timeout" });
  await question;
  assert.deepEqual(f.local.map(call => call.path), ["/api/show", "/api/chat"]);
  assert.deepEqual(f.openai, []);
});

test("a failed unload prevents the next model from being loaded", async t => {
  const f = fixture(t, { LLM_PROVIDER: "ollama", OLLAMA_DIALOGUE_MODEL: "qwen3.5:4b",
    OLLAMA_MINUTES_MODEL: "qwen3.5:9b" }, path => path === "/api/generate" ? { done: true } : undefined);
  await f.generate("question", json);
  await assert.rejects(f.generate("minutes", structured), { code: "unload_failed" });
  assert.equal(f.local.filter(call => call.path === "/api/chat").length, 1);
});

test("the minutes JSON Schema check enforces nested fields, enums and additionalProperties", t => {
  const { llm } = fixture(t);
  assert.equal(llm.matchesLlmSchema({ value: "ok" }, schema), true);
  for (const value of [{}, { value: 1 }, { value: "ok", extra: 1 }, ["ok"]]) {
    assert.equal(llm.matchesLlmSchema(value, schema), false);
  }
  const nested = { type: "array", items: { anyOf: [{ type: "null" }, { type: "string", enum: ["known"] }] } };
  assert.equal(llm.matchesLlmSchema([null, "known"], nested), true);
  assert.equal(llm.matchesLlmSchema(["unknown"], nested), false);
});

test("minutes accept a valid Ollama narrative and retain the local fallback on malformed or unsafe output", async t => {
  let mode = "valid";
  const f = fixture(t, { LLM_PROVIDER: "ollama", LLM_LOCAL_ONLY: "1" }, (path, body) => {
    if (path !== "/api/chat") return;
    if (mode === "bad_json") return complete("malformed model output");
    if (mode === "bad_schema") return complete(JSON.stringify({ overall_summary: {}, narratives: {} }));
    const themes = body.format.properties.narratives.required;
    const narratives = Object.fromEntries(themes.map(id => [id, {
      currentThought: null, background: null, conditions: [], uncertainties: [], tensions: [], confirmationNeeded: [],
    }]));
    const text = mode === "new_end_of_life" ? "終末期を意識している。"
      : mode === "medical_advice" ? "服薬の量を減らしてください。" : "散歩を続けたい。";
    narratives[themes[0]].currentThought = { text, sourceUtteranceIds: ["u1"], sourceAspectIds: [] };
    return complete(JSON.stringify({
      overall_summary: { core_values: [], cross_theme_connections: [], undecided_things: [] }, narratives,
    }));
  });
  const acp = f.load("lib/acp-mvp.ts");
  const { generateFinalMinutes } = f.load("lib/llm.ts");
  const topic = acp.DISCUSSION_TOPICS[0];
  const context = {
    sessionId: "test-session", currentTopic: topic.id,
    utterances: [{ id: "u1", speaker: "elder", text: "散歩を続けたい。", topic_id: topic.id }],
    slotStates: acp.createEmptySlotStates(), subSlotStates: acp.createEmptySubSlotStates(),
  };
  const valid = await generateFinalMinutes(context);
  assert.equal(valid.json.acp_minutes_llm_meta.source, "ollama");
  assert.equal(valid.json.acp_minutes_llm_meta.narrativeGenerationStatus, "success");
  assert.equal("callId" in valid.json.acp_minutes_llm_meta, false);
  for (mode of ["bad_json", "bad_schema", "new_end_of_life", "medical_advice"]) {
    const invalid = await generateFinalMinutes(context);
    assert.equal(invalid.json.acp_minutes_llm_meta.narrativeGenerationStatus, "parse_error");
    assert.equal(invalid.json.acp_minutes_llm_meta.fallbackUsed, true);
    assert.doesNotMatch(invalid.markdown, /終末期を意識|服薬の量/);
  }
  assert.deepEqual(f.openai, []);
  assert.doesNotMatch(JSON.stringify(f.logs), /散歩を続けたい|malformed model output|終末期を意識|服薬の量/);
});


test("a session created for one local model cannot resume on another model or on OpenAI", t => {
  const f = fixture(t, { LLM_PROVIDER: "ollama", LLM_LOCAL_ONLY: "1", OLLAMA_DIALOGUE_MODEL: "gemma4:e4b",
    ACP_OLLAMA_DIALOGUE_DIGEST: "installed-digest" });
  const { localLlmSessionData, assertSessionLlmProfile } = f.load("lib/ai/session-profile.ts");
  const metadata = localLlmSessionData().aiActionEvents.create.metadata;
  assert.doesNotThrow(() => assertSessionLlmProfile(metadata));
  assert.throws(() => assertSessionLlmProfile(null), /profile mismatch/);
  process.env.ACP_OLLAMA_DIALOGUE_DIGEST = "updated-digest";
  assert.throws(() => assertSessionLlmProfile(metadata), /profile mismatch/);
  process.env.ACP_OLLAMA_DIALOGUE_DIGEST = "installed-digest";
  process.env.OLLAMA_DIALOGUE_MODEL = "sample:8b";
  assert.throws(() => assertSessionLlmProfile(metadata), /profile mismatch/);
  delete process.env.ACP_OLLAMA_DIALOGUE_DIGEST;
  assert.doesNotThrow(() => assertSessionLlmProfile(null));
  assert.throws(() => assertSessionLlmProfile(metadata), /profile mismatch/);
  process.env.LLM_LOCAL_ONLY = "0";
  process.env.LLM_PROVIDER = "openai";
  assert.throws(() => assertSessionLlmProfile(metadata), /profile mismatch/);
  assert.doesNotThrow(() => assertSessionLlmProfile(null));
  assert.deepEqual(f.openai, []);
});


test("Ollama receives the question schema with the supplied candidate IDs, while OpenAI retains JSON mode", async t => {
  const f = fixture(t, { LLM_PROVIDER: "ollama" }, () => undefined);
  const { ollamaQuestionOutputSchema } = f.load("lib/ai/acp-output-formats.ts");
  const format = ollamaQuestionOutputSchema({
    candidateIds: ["hobby_or_joy"], topicId: "current_life_values", evidenceIds: ["utterance-1"],
    supportIds: [], classify: false,
  });
  await f.generate("question", json, { ollamaSchema: format });
  const sent = f.local.find(call => call.path === "/api/chat").payload;
  assert.deepEqual(sent.format, format);
  const serialized = JSON.stringify(sent.format);
  assert.match(serialized, /model_reported_reason/);
  assert.match(serialized, /hobby_or_joy/);
  assert.match(serialized, /utterance-1/);
  const action = {
    type: "ask_question", current_topic_id: "current_life_values", selected_slot_id: null,
    source_type: "utterance", question_type: "values", evidence_utterance_ids: ["utterance-1"],
    support_for_utterance_id: null, transition_phrase: "", question: "庭ではどんな時に落ち着きますか？",
    decision_reason: "question_generated", model_reported_reason: "本人の価値観に沿うため。",
  };
  assert.equal(f.llm.matchesLlmSchema({ next_action: action }, format), true);
  for (const changes of [
    { selected_slot_id: "hobby_or_joy" }, { model_reported_reason: "" }, { evidence_utterance_ids: [] },
    { support_for_utterance_id: "utterance-1" },
  ]) {
    assert.equal(f.llm.matchesLlmSchema({ next_action: { ...action, ...changes } }, format), false);
  }
  process.env.LLM_PROVIDER = "openai";
  await f.generate("question", json, { ollamaSchema: format });
  assert.deepEqual(f.openai[0].body.response_format, json);
});


test("a token cap accepts only already complete structured content", async t => {
  const f = fixture(t, { LLM_PROVIDER: "ollama" }, path =>
    path === "/api/chat" ? { ...complete('{"value":"ok"}   '), done_reason: "length" } : undefined);
  assert.equal(JSON.parse((await f.generate("question", json)).content).value, "ok");
  await assert.rejects(f.generate("moderator", text), { code: "incomplete_response" });
});


test("all evaluation launch profiles force local DB, Ollama and no usable OpenAI key", () => {
  for (const [profile, label] of [["gemma", "gemma4:"], ["swallow", "Swallow-8B"], ["elyza", "ELYZA-JP-8B"]]) {
    Object.assign(process.env, { DB_PROVIDER: "neon", LLM_DIALOGUE_PROVIDER: "openai",
      OPENAI_API_KEY: "fixture", OLLAMA_MINUTES_MODEL: "other-model:1" });
    configureLocalLlm(profile);
    assert.equal(process.env.DB_PROVIDER, "local");
    assert.equal(process.env.DB_LOCAL_ONLY, "1");
    assert.equal(process.env.LLM_DIALOGUE_PROVIDER, "ollama");
    assert.equal(process.env.LLM_MINUTES_PROVIDER, "ollama");
    assert.equal(process.env.LLM_LOCAL_ONLY, "1");
    assert.equal(process.env.OPENAI_API_KEY, "");
    assert.ok(process.env.OLLAMA_DIALOGUE_MODEL.includes(label));
    assert.equal(process.env.OLLAMA_MINUTES_MODEL, process.env.OLLAMA_DIALOGUE_MODEL);
  }
  process.env.OLLAMA_DIALOGUE_MODEL = "arbitrary:3b";
  process.env.OLLAMA_MINUTES_MODEL = "arbitrary:8b";
  configureLocalLlm("custom");
  assert.equal(process.env.OLLAMA_DIALOGUE_MODEL, "arbitrary:3b");
  assert.equal(process.env.OLLAMA_MINUTES_MODEL, "arbitrary:8b");
});

test("the preflight pins installed digests and changed weights cannot be used under the same tag", async t => {
  let digest = "local-original";
  const f = fixture(t, { LLM_PROVIDER: "ollama", LLM_LOCAL_ONLY: "1",
    OLLAMA_DIALOGUE_MODEL: "gemma4:e4b", OLLAMA_MINUTES_MODEL: "gemma4:e4b" }, path =>
    path === "/api/tags" ? { models: [{ name: "gemma4:e4b", digest }] } : undefined);
  const installed = await f.llm.inspectLocalLlmModels();
  assert.deepEqual(installed, { dialogue: "local-original", minutes: "local-original" });
  process.env.ACP_OLLAMA_DIALOGUE_DIGEST = installed.dialogue;
  digest = "local-replaced";
  await assert.rejects(f.generate("question", json), { code: "model_revision_changed" });
  assert.equal(f.local.some(call => call.path === "/api/chat"), false);
});
