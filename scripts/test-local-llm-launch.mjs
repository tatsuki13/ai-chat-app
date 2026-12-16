import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { launchLocalLlm } from "./dev-local-llm.mjs";

function fixture(t, { failModel = false, args = [] } = {}) {
  const previous = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in previous)) delete process.env[key];
    Object.assign(process.env, previous);
  });
  Object.assign(process.env, { OPENAI_API_KEY: "never-forward-this-key", DB_PROVIDER: "neon", DB_LOCAL_ONLY: "0",
    LLM_PROVIDER: "openai", LLM_DIALOGUE_PROVIDER: "openai", LLM_MINUTES_PROVIDER: "openai" });
  const signals = new EventEmitter(), spawned = [], logs = [], order = [], killed = [];
  const child = new EventEmitter();
  child.kill = signal => { killed.push(signal); queueMicrotask(() => child.emit("exit", 0)); };
  const load = path => path === "lib/db-config.ts" ? {
    resolveDatabaseConfig: () => { assert.equal(process.env.DB_PROVIDER, "local"); return { target: { provider: "local", database: "acp_test" } }; },
  } : {
    async inspectLocalLlmModels() {
      order.push("inspect"); if (failModel) throw new Error("model unavailable");
      return { dialogue: "installed-dialogue-digest", minutes: "installed-minutes-digest" };
    },
    describeLlmConfiguration: () => ({ provider: process.env.LLM_PROVIDER, dialogue: process.env.OLLAMA_DIALOGUE_MODEL }),
  };
  return {
    signals, spawned, logs, order, child, killed,
    run: profile => launchLocalLlm(profile, args, {
      loadEnvironment: () => order.push("environment"), load, signals,
      log: (...items) => logs.push(items),
      spawnChild: (...items) => { order.push("launch"); spawned.push(items); return child; },
    }),
  };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

for (const [profile, expected, think] of [
  ["gemma", "gemma4:e4b-it-qat"],
  ["swallow", "hf.co/mmnga/Llama-3.1-Swallow-8B-Instruct-v0.5-gguf:Q4_K_M"],
  ["elyza", "hf.co/elyza/Llama-3-ELYZA-JP-8B-GGUF:Q4_K_M"],
  ["gemma26", "gemma4:26b-a4b-it-q4_K_M", "false"],
  ["qwen9", "qwen3.5:9b-q4_K_M", "false"],
  ["qwen27", "qwen3.5:27b-q4_K_M", "false"],
  ["gpt-oss-swallow", "hf.co/sashisuseso/GPT-OSS-Swallow-20B-RL-v0.1-GGUF:Q4_K_M", "medium"],
]) {
  test(`${profile} starts all services through the shared launcher with pinned local models`, async t => {
    const f = fixture(t);
    process.env.OLLAMA_DIALOGUE_THINK = "high";
    process.env.OLLAMA_MINUTES_THINK = "low";
    const pending = f.run(profile); await tick();
    assert.deepEqual(f.order, ["environment", "inspect", "launch"]);
    const [command, args, options] = f.spawned[0];
    assert.equal(command, process.execPath); assert.match(args[0], /scripts\/start-system\.mjs$/);
    assert.deepEqual(args.slice(1), ["dev", "--webpack", "--hostname", "127.0.0.1", "--port", "3000"]);
    for (const key of ["LLM_PROVIDER", "LLM_DIALOGUE_PROVIDER", "LLM_MINUTES_PROVIDER"]) assert.equal(options.env[key], "ollama");
    assert.equal(options.env.DB_PROVIDER, "local"); assert.equal(options.env.DB_LOCAL_ONLY, "1");
    assert.equal(options.env.LLM_LOCAL_ONLY, "1"); assert.equal(options.env.OPENAI_API_KEY, "");
    assert.equal(options.env.OLLAMA_DIALOGUE_MODEL, expected); assert.equal(options.env.OLLAMA_MINUTES_MODEL, expected);
    assert.equal(options.env.OLLAMA_DIALOGUE_THINK, think ?? "high");
    assert.equal(options.env.OLLAMA_MINUTES_THINK, think ?? "low");
    assert.equal(options.env.ACP_OLLAMA_DIALOGUE_DIGEST, "installed-dialogue-digest");
    assert.equal(options.env.ACP_OLLAMA_MINUTES_DIGEST, "installed-minutes-digest");
    assert.equal(JSON.stringify(f.logs).includes("never-forward-this-key"), false);
    f.child.emit("exit", 0); assert.equal(await pending, 0);
    assert.equal(f.signals.listenerCount("SIGINT"), 0);
  });
}

for (const args of [["--port", "3001"], ["--port=3002"], ["-p", "3003"]]) {
  test(`model launch preserves explicit port arguments: ${args.join(" ")}`, async t => {
    const f = fixture(t, { args }); const pending = f.run("gemma"); await tick();
    assert.deepEqual(f.spawned[0][1].slice(3), [...args, "--hostname", "127.0.0.1"]);
    f.child.emit("exit", 0); await pending;
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} is forwarded to the shared launcher for service cleanup`, async t => {
    const f = fixture(t); const pending = f.run("gemma"); await tick();
    f.signals.emit(signal); assert.equal(await pending, 0); assert.deepEqual(f.killed, [signal]);
    assert.equal(f.signals.listenerCount("SIGINT"), 0); assert.equal(f.signals.listenerCount("SIGTERM"), 0);
  });
}

test("missing or unavailable local models stop before starting any service", async t => {
  const f = fixture(t, { failModel: true });
  await assert.rejects(f.run("gemma"), /model unavailable/); assert.equal(f.spawned.length, 0);
});

test("custom profiles retain different dialogue and minutes models", async t => {
  const f = fixture(t); process.env.OLLAMA_DIALOGUE_MODEL = "custom:4b"; process.env.OLLAMA_MINUTES_MODEL = "custom:8b";
  const pending = f.run("custom"); await tick();
  assert.equal(f.spawned[0][2].env.OLLAMA_DIALOGUE_MODEL, "custom:4b");
  assert.equal(f.spawned[0][2].env.OLLAMA_MINUTES_MODEL, "custom:8b");
  f.child.emit("exit", 0); await pending;
});

test("launcher spawn errors are reported and remove signal handlers", async t => {
  const f = fixture(t); const pending = f.run("gemma"); await tick();
  f.child.emit("error", new Error("spawn failed")); await assert.rejects(pending, /spawn failed/);
  assert.equal(f.signals.listenerCount("SIGINT"), 0); assert.equal(f.signals.listenerCount("SIGTERM"), 0);
});
