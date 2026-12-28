import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { launchLocalLlm } from "./dev-local-llm.mjs";

function fixture(t, { failModel = false, args = [], expectedDatabaseProvider = "local" } = {}) {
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
    resolveDatabaseConfig: () => { assert.equal(process.env.DB_PROVIDER, expectedDatabaseProvider); return { target: { provider: expectedDatabaseProvider, database: "acp_test" } }; },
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

test("OpenAI launch overrides local-only LLM settings, preserves DB settings, and skips Ollama", async t => {
  const f = fixture(t, { expectedDatabaseProvider: "neon", failModel: true });
  Object.assign(process.env, {
    LLM_PROVIDER: "ollama", LLM_DIALOGUE_PROVIDER: "ollama", LLM_MINUTES_PROVIDER: "ollama",
    LLM_LOCAL_ONLY: "1", OPENAI_DIALOGUE_MODEL: "other-model", OPENAI_MINUTES_MODEL: "other-model",
  });
  const pending = f.run("openai"); await tick();
  assert.deepEqual(f.order, ["environment", "launch"]);
  const [, args, { env }] = f.spawned[0];
  assert.match(args[0], /scripts\/start-system\.mjs$/);
  for (const key of ["LLM_PROVIDER", "LLM_DIALOGUE_PROVIDER", "LLM_MINUTES_PROVIDER"]) assert.equal(env[key], "openai");
  assert.equal(env.LLM_LOCAL_ONLY, "0");
  assert.equal(env.OPENAI_DIALOGUE_MODEL, "gpt-6.1-terra");
  assert.equal(env.OPENAI_MINUTES_MODEL, "gpt-6.1-terra");
  assert.equal(env.OPENAI_API_KEY, "never-forward-this-key");
  assert.equal(env.DB_PROVIDER, "neon"); assert.equal(env.DB_LOCAL_ONLY, "0");
  assert.equal(JSON.stringify(f.logs).includes("never-forward-this-key"), false);
  f.signals.emit("SIGINT"); assert.equal(await pending, 0);
  assert.deepEqual(f.killed, ["SIGINT"]);
});

test("OpenAI launch without an API key stops before starting services", async t => {
  const f = fixture(t, { expectedDatabaseProvider: "neon" });
  process.env.OPENAI_API_KEY = " ";
  await assert.rejects(f.run("openai"), /OPENAI_API_KEY is not configured/);
  assert.equal(f.spawned.length, 0);
});

for (const [profile, expected, think] of [
  ["gemma26", "gemma4:26b-a4b-it-q4_K_M", "false"],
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
    const f = fixture(t, { args }); const pending = f.run("gemma26"); await tick();
    assert.deepEqual(f.spawned[0][1].slice(3), [...args, "--hostname", "127.0.0.1"]);
    f.child.emit("exit", 0); await pending;
  });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} is forwarded to the shared launcher for service cleanup`, async t => {
    const f = fixture(t); const pending = f.run("gemma26"); await tick();
    f.signals.emit(signal); assert.equal(await pending, 0); assert.deepEqual(f.killed, [signal]);
    assert.equal(f.signals.listenerCount("SIGINT"), 0); assert.equal(f.signals.listenerCount("SIGTERM"), 0);
  });
}

test("missing or unavailable local models stop before starting any service", async t => {
  const f = fixture(t, { failModel: true });
  await assert.rejects(f.run("gemma26"), /model unavailable/); assert.equal(f.spawned.length, 0);
});

test("other model profiles are rejected before starting services", async t => {
  const f = fixture(t);
  await assert.rejects(f.run("custom"), /Only the gemma26/);
  assert.equal(f.spawned.length, 0);
});

test("launcher spawn errors are reported and remove signal handlers", async t => {
  const f = fixture(t); const pending = f.run("gemma26"); await tick();
  f.child.emit("error", new Error("spawn failed")); await assert.rejects(pending, /spawn failed/);
  assert.equal(f.signals.listenerCount("SIGINT"), 0); assert.equal(f.signals.listenerCount("SIGTERM"), 0);
});
