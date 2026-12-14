import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { testDatabaseConfig } from "./test-helpers/local-postgres.mjs";

const { resolveDatabaseConfig, describeLlmProviders } = tsLoader()("lib/db-config.ts");
const pooled = "postgresql://user:private@db-pooler.example.invalid/neondb?sslmode=require";
const direct = "postgres://user:private@db.example.invalid/neondb?sslmode=require";
const local = "postgresql://test:private@127.0.0.1:55432/acp_test?schema=public";
const localEnv = { DB_PROVIDER: "local", DB_LOCAL_ONLY: "1", LOCAL_DATABASE_URL: local,
  DATABASE_URL: pooled, DATABASE_URL_UNPOOLED: direct };

test("explicit Neon mode retains the existing URL and CLI supports a direct URL", () => {
  const legacy = { DB_PROVIDER: "neon", DATABASE_URL: pooled };
  assert.equal(resolveDatabaseConfig("app", legacy).connectionString, pooled);
  assert.equal(resolveDatabaseConfig("cli", legacy).connectionString, pooled);
  const env = { ...legacy, DATABASE_URL_UNPOOLED: direct };
  assert.equal(resolveDatabaseConfig("app", env).connectionString, pooled);
  assert.equal(resolveDatabaseConfig("cli", env).connectionString, direct);
});

test("ordinary startup defaults to local-only and never selects a stale Neon URL", () => {
  for (const consumer of ["app", "cli"]) {
    const env = { DATABASE_URL: pooled, DATABASE_URL_UNPOOLED: direct };
    assert.throws(() => resolveDatabaseConfig(consumer, env), /LOCAL_DATABASE_URL is not set/);
    assert.throws(() => resolveDatabaseConfig(consumer, { ...env, DB_LOCAL_ONLY: "0" }), /LOCAL_DATABASE_URL is not set/);
    const config = resolveDatabaseConfig(consumer, { ...env, LOCAL_DATABASE_URL: local });
    assert.deepEqual(config, resolveDatabaseConfig(consumer, localEnv));
  }
});

test("local uses the same URL for PrismaPg and Prisma CLI, ignoring both Neon variables", () => {
  const app = resolveDatabaseConfig("app", localEnv);
  assert.deepEqual(app, resolveDatabaseConfig("cli", localEnv));
  assert.equal(app.connectionString, local + "&sslmode=disable");
  assert.deepEqual(app.target, { provider: "local", host: "127.0.0.1", port: 55432, database: "acp_test", localOnly: true });
  assert.doesNotMatch(JSON.stringify(app.target), /private|postgresql:/);
  assert.equal(testDatabaseConfig(localEnv).connectionString, app.connectionString);
  const defaultPort = resolveDatabaseConfig("app", {
    ...localEnv, PGPORT: "6432", LOCAL_DATABASE_URL: local.replace(":55432", ""),
  });
  assert.equal(new URL(defaultPort.connectionString).port, "5432");
  assert.equal(defaultPort.target.port, 5432);
});

test("local-only mode fails closed before any adapter can connect", () => {
  for (const consumer of ["app", "cli"]) {
    assert.throws(() => resolveDatabaseConfig(consumer, { DB_PROVIDER: "neon", DATABASE_URL: pooled, DB_LOCAL_ONLY: "true" }), /requires DB_PROVIDER=local/);
    assert.throws(() => resolveDatabaseConfig(consumer, { ...localEnv, LOCAL_DATABASE_URL: "" }), /LOCAL_DATABASE_URL is not set/);
    assert.throws(() => resolveDatabaseConfig(consumer, { ...localEnv, DB_LOCAL_ONLY: "typo" }), /must be 0, 1/);
  }
  assert.throws(() => resolveDatabaseConfig("app", { DATABASE_URL: pooled, DB_PROVIDER: "unsupported" }), /must be neon or local/);
});

test("the Prisma CLI rejects both URL override forms before using them in local-only mode", () => {
  const prismaBin = createRequire(import.meta.url).resolve("prisma/build/index.js");
  const override = "postgresql://unused:override-secret@127.0.0.1:55434/example?connect_timeout=1";
  for (const args of [
    ["db", "pull", "--print", "--url", override],
    ["db", "pull", "--print", `--url=${override}`],
    ["studio", "--help", "--url", override],
  ]) {
    const result = spawnSync(process.execPath, [prismaBin, ...args], {
      env: { ...process.env, ...localEnv },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.equal(result.status, 1);
    assert.match(output, /Prisma --url is disallowed when DB_LOCAL_ONLY is enabled/);
    assert.doesNotMatch(output, /override-secret|55434|P1001|\[prisma target\]/);
  }

  const validated = spawnSync(process.execPath, [prismaBin, "validate"], {
    env: { ...process.env, ...localEnv },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(validated.error);
  assert.equal(validated.status, 0, validated.stdout + validated.stderr);
});

test("invalid URLs and alternate network targets are rejected without exposing secrets", () => {
  const invalid = [
    pooled, local.replace("127.0.0.1", "localhost"), local.replace("127.0.0.1", "[::1]"),
    local.replace("127.0.0.1", "127.0.0.2"), local + "&host=db.example.invalid",
    local + "&hostaddr=203.0.113.3", local + "&port=5432", local + "&schema=other",
    local.replace("schema=public", "schema=other"), local + "&sslmode=require",
    local + "#fragment", local.replace("private", "%invalid"), "https://secret.invalid/app", "private",
  ];
  for (const value of invalid) {
    assert.throws(() => resolveDatabaseConfig("app", { ...localEnv, LOCAL_DATABASE_URL: value }),
      error => /LOCAL_DATABASE_URL/.test(error.message) && !/private|example.invalid|203.0.113.3/.test(error.message));
  }
  assert.throws(() => resolveDatabaseConfig("cli", { DB_PROVIDER: "neon", DATABASE_URL: "invalid-secret" }),
    { message: "DATABASE_URL must be a valid PostgreSQL URL" });
});

test("test migration guard rejects other ports or database names even when they are local", () => {
  assert.throws(() => testDatabaseConfig({ ...localEnv, LOCAL_DATABASE_URL: local.replace("55432", "5432") }), /Tests require/);
  assert.throws(() => testDatabaseConfig({ ...localEnv, LOCAL_DATABASE_URL: local.replace("acp_test", "acp_local") }), /Tests require/);
});

test("startup LLM summary reports effective providers without echoing unknown values", () => {
  assert.deepEqual(describeLlmProviders({}), { dialogue: "openai", minutes: "openai" });
  assert.deepEqual(describeLlmProviders({ LLM_PROVIDER: "ollama", LLM_MINUTES_PROVIDER: "openai" }),
    { dialogue: "ollama", minutes: "openai" });
  assert.deepEqual(describeLlmProviders({ LLM_PROVIDER: "private-value" }), { dialogue: "invalid", minutes: "invalid" });
});

test("a development client for the old DB cannot be reused after changing the selected target", () => {
  const env = { ...process.env };
  const cached = globalThis.prisma;
  const created = [];
  try {
    Object.assign(process.env, { ...localEnv, NODE_ENV: "development", DB_PROVIDER: "neon", DB_LOCAL_ONLY: "0" });
    const mocks = {
      "@prisma/adapter-pg": { PrismaPg: class { constructor(options) { created.push(options.connectionString); } } },
      "@prisma/client": { PrismaClient: class {} },
    };
    tsLoader(mocks)("lib/prisma.ts");
    Object.assign(process.env, localEnv);
    assert.throws(() => tsLoader(mocks)("lib/prisma.ts"), /restart the application/);
    assert.deepEqual(created, [pooled]);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    if (cached === undefined) delete globalThis.prisma;
    else globalThis.prisma = cached;
  }
});
