import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { Agent, request } from "node:http";
import {
  createOpenAIClient,
  getDefaultOpenAITimeoutMs,
  getDialogueOpenAIModel,
  getMinutesOpenAIModel,
} from "./client";
import { isLocalLlmOnly } from "./local-only";
import { countTokenBudget, TokenBudgetError, type TokenBudget } from "./token-budget";
import { InferenceQueue } from "./inference-queue";

type Purpose = "dialogue" | "minutes";
type Provider = "openai" | "ollama";
export type JsonSchema = {
  type?: "object" | "array" | "string" | "boolean" | "null";
  properties?: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  additionalProperties?: false;
  items?: JsonSchema;
  anyOf?: readonly JsonSchema[];
  enum?: readonly string[];
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  uniqueItems?: boolean;
};
type Message = { role: "system" | "user"; content: string };
export type LlmFormat =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; json_schema: { name: string; strict?: boolean; schema: JsonSchema } };

type Generation = {
  operation: "question" | "slot_classification" | "slot_debug" | "minutes" | "moderator";
  messages: Message[];
  format: LlmFormat;
  ollamaSchema?: JsonSchema;
  maxOutputTokens?: number;
  disableRetries?: boolean;
  regenerationCount?: number;
  deadlineAt?: number;
  onCall?: () => void;
};

type Metrics = {
  inputTokens?: number;
  outputTokens?: number;
  modelLoadMs?: number;
  inputProcessingMs?: number;
  outputGenerationMs?: number;
  ollamaTotalMs?: number;
  stopReason?: "stop" | "length";
  tokenBudget?: TokenBudget;
};

type ErrorCode = "invalid_config" | "cloud_disabled" | "missing_api_key" | "timeout"
  | "connection_failed" | "http_error" | "invalid_response" | "incomplete_response"
  | "input_budget_exceeded" | "output_limit" | "tokenizer_unavailable" | "nonlocal_model" | "model_revision_changed" | "unload_failed" | "queue_full";

const llmErrorBrand = Symbol.for("acp.llm.error");
export class LlmError extends Error {
  readonly [llmErrorBrand] = true;
  constructor(public readonly code: ErrorCode, public readonly status?: number, detail?: string, public readonly metrics?: Metrics) {
    super(`LLM ${code}${detail ? `: ${detail}` : ""}`);
  }
}

function isLlmError(error: unknown): error is LlmError {
  return error instanceof LlmError || Boolean(error && typeof error === "object" && (error as Record<symbol, unknown>)[llmErrorBrand] === true);
}

function resolveProvider(purpose: Purpose): Provider {
  const provider = (process.env[`LLM_${purpose.toUpperCase()}_PROVIDER`]?.trim()
    || process.env.LLM_PROVIDER?.trim() || "openai").toLowerCase();
  if (provider !== "openai" && provider !== "ollama") {
    throw new LlmError("invalid_config", undefined, "expected provider openai or ollama");
  }
  return provider;
}

function localOnly() {
  try {
    return isLocalLlmOnly();
  } catch {
    throw new LlmError("invalid_config", undefined, "LLM_LOCAL_ONLY must be 0 or 1");
  }
}

function ollamaModel(purpose: Purpose) {
  const key = `OLLAMA_${purpose.toUpperCase()}_MODEL`;
  const value = process.env[key]?.trim() || "gemma4:26b-a4b-it-q4_K_M";
  if (!/^[a-z0-9][a-z0-9._/-]*(?::[a-z0-9._-]+)?$/i.test(value)
      || /(?:^|[:-])cloud(?:$|[:/-])/i.test(value)) {
    throw new LlmError("nonlocal_model", undefined, key);
  }
  return value;
}

function resolveTarget(purpose: Purpose) {
  const provider = resolveProvider(purpose);
  const model = provider === "ollama" ? ollamaModel(purpose)
    : purpose === "minutes" ? getMinutesOpenAIModel() : getDialogueOpenAIModel();
  return { provider, model };
}

export function getDialogueLlmModel() {
  return getDialogueLlmTarget().model;
}

export function getDialogueLlmTarget() {
  return resolveTarget("dialogue");
}

function ollamaOptions(purpose: Purpose) {
  const prefix = `OLLAMA_${purpose.toUpperCase()}_`;
  function numberSetting(suffix: string, defaultValue: number, valid: (value: number) => boolean) {
    const value = Number(process.env[prefix + suffix]?.trim() || defaultValue);
    if (!Number.isFinite(value) || !valid(value)) {
      throw new LlmError("invalid_config", undefined, prefix + suffix);
    }
    return value;
  }
  const think = process.env[prefix + "THINK"]?.trim() || "false";
  if (!["true", "false", "low", "medium", "high"].includes(think)) {
    throw new LlmError("invalid_config", undefined, prefix + "THINK");
  }
  const keepAlive = process.env[prefix + "KEEP_ALIVE"]?.trim() || (purpose === "minutes" ? "0" : "5m");
  const seconds = Number(keepAlive);
  const maxOutputTokens = numberSetting("MAX_OUTPUT_TOKENS", purpose === "minutes" ? 3072 : 1536, value => Number.isSafeInteger(value) && value > 0);
  return {
    think: think === "true" ? true : think === "false" ? false : think,
    keepAlive: Number.isFinite(seconds) ? seconds : keepAlive,
    temperature: numberSetting("TEMPERATURE", 0.2, value => value >= 0),
    maxOutputTokens,
    ...(purpose === "minutes" ? { themeMaxOutputTokens: numberSetting("THEME_MAX_OUTPUT_TOKENS", Math.min(2048, maxOutputTokens),
      value => Number.isSafeInteger(value) && value > 0 && value <= maxOutputTokens), summaryMaxOutputTokens: numberSetting("SUMMARY_MAX_OUTPUT_TOKENS", Math.min(1536, maxOutputTokens),
      value => Number.isSafeInteger(value) && value > 0 && value <= maxOutputTokens) } : {}),
    ...(purpose === "dialogue" ? {
      questionMaxOutputTokens: numberSetting("QUESTION_MAX_OUTPUT_TOKENS", 512, value => Number.isSafeInteger(value) && value > 0),
    } : {}),
    numCtx: numberSetting("NUM_CTX", purpose === "minutes" ? 8192 : 4096, value => Number.isSafeInteger(value) && value > 0),
    timeoutMs: numberSetting("TIMEOUT_MS", purpose === "minutes" ? 300000 : 60000,
      value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647),
  };
}

const ollamaOrigin = "http://127.0.0.1:11434";

export function describeLlmConfiguration() {
  const localOnlyMode = localOnly();
  function describe(purpose: Purpose) {
    const target = resolveTarget(purpose);
    if (localOnlyMode && target.provider !== "ollama") throw new LlmError("cloud_disabled");
    if (target.provider === "ollama") {
      const digest = process.env[`ACP_OLLAMA_${purpose.toUpperCase()}_DIGEST`];
      return { ...target, host: ollamaOrigin, ...(digest ? { digest } : {}), ...ollamaOptions(purpose) };
    }
    const url = new URL(process.env.OPENAI_BASE_URL || "https://api.openai.com/v1");
    return { ...target, host: url.origin };
  }
  return {
    localOnly: localOnlyMode, dialogue: describe("dialogue"), minutes: describe("minutes"), promptProfile: "common",
  };
}

export function getLocalLlmSessionProfile() {
  if (!localOnly() || (!process.env.ACP_OLLAMA_DIALOGUE_DIGEST && !process.env.ACP_OLLAMA_MINUTES_DIGEST)) return null;
  const config = describeLlmConfiguration();
  return {
    fingerprint: createHash("sha256").update(JSON.stringify(config)).digest("hex"),
    ...config,
  };
}

type RunTrace = {
  requestId?: string;
  sessionId?: string;
  collect?: (event: Record<string, unknown>) => void;
};
const trace = new AsyncLocalStorage<RunTrace>();

export function withLlmTrace<T>(details: RunTrace, run: () => T): T {
  return trace.run({ ...trace.getStore(), ...details }, run);
}

function logLlmEvent(event: "inference" | "validation", fields: Record<string, unknown>, failed = false) {
  const details = trace.getStore();
  const row = { event, requestId: details?.requestId, sessionId: details?.sessionId, ...fields };
  if (failed) console.warn("[llm inference]", row);
  else console.info(`[llm ${event}]`, row);
  details?.collect?.(row);
}
const loopbackAgent = new Agent({ keepAlive: true });

type OllamaResponse = {
  model_info?: unknown;
  remote_model?: string;
  remote_host?: string;
  done?: boolean;
  done_reason?: string;
  message?: { content?: string };
  prompt_eval_count?: number;
  eval_count?: number;
  load_duration?: number;
  prompt_eval_duration?: number;
  eval_duration?: number;
  total_duration?: number;
  models?: { name?: string; model?: string; digest?: string; size?: number; size_vram?: number; context_length?: number }[];
};

async function ollamaRequest(path: "/api/chat" | "/api/show" | "/api/generate" | "/api/ps" | "/api/tags", payload: object | undefined, signal: AbortSignal) {
  const body = payload && JSON.stringify(payload);
  // Use a dedicated loopback connection with no redirect or proxy handling.
  return new Promise<OllamaResponse>((resolve, reject) => {
    const req = request(new URL(path, ollamaOrigin), {
      method: body ? "POST" : "GET",
      ...(body ? { headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } } : {}),
      agent: loopbackAgent,
      signal,
    }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) throw new LlmError("http_error", status);
        const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new LlmError("invalid_response");
        resolve(data as OllamaResponse);
      } catch (error) {
        reject(signal.aborted ? new LlmError("timeout")
          : isLlmError(error) ? error : new LlmError("invalid_response"));
      }
    });
    req.on("error", () => reject(new LlmError(signal.aborted ? "timeout" : "connection_failed")));
    req.end(body);
  });
}

// Next routes can load separate module instances inside one server process.
const ollamaStateKey = Symbol.for("acp.ollama.inference");
type OllamaState = { queue: InferenceQueue; model?: string; serialFallbackReason?: string };
const server = globalThis as typeof globalThis & { [ollamaStateKey]?: OllamaState };
if (server[ollamaStateKey] && !server[ollamaStateKey]?.queue) {
  throw new LlmError("invalid_config", undefined, "Restart application after inference scheduler update");
}
const ollamaState: OllamaState = server[ollamaStateKey] ??= {
  queue: new InferenceQueue({ limit: () => ollamaState.serialFallbackReason ? 1 : configuredConcurrency(),
    abortError: () => new LlmError("timeout"), fullError: () => new LlmError("queue_full") }),
};

function configuredConcurrency(): 1 | 2 {
  const value = process.env.ACP_OLLAMA_MAX_CONCURRENCY?.trim() || "1";
  if (value !== "1" && value !== "2") throw new LlmError("invalid_config", undefined, "ACP_OLLAMA_MAX_CONCURRENCY must be 1 or 2");
  return value === "2" ? 2 : 1;
}

export function getOllamaInferenceState() {
  const configuredLimit = configuredConcurrency();
  return { configuredLimit, effectiveLimit: ollamaState.serialFallbackReason ? 1 : configuredLimit,
    serialFallbackReason: ollamaState.serialFallbackReason ?? null, ...ollamaState.queue.snapshot() };
}

function fallBackToSerial(error: unknown) {
  let capacity: number;
  try { capacity = configuredConcurrency(); } catch { return; }
  if (capacity !== 2 || ollamaState.serialFallbackReason || !isLlmError(error)) return;
  const overloaded = error.code === "http_error" && [500, 503, 507].includes(error.status ?? 0);
  const concurrentTimeout = error.code === "timeout" && ollamaState.queue.snapshot().active > 1;
  if (!overloaded && !concurrentTimeout) return;
  ollamaState.serialFallbackReason = overloaded ? "daemon_server_error" : "concurrent_timeout";
  logLlmEvent("inference", { operation: "scheduling", outcome: "serial_fallback", reason: ollamaState.serialFallbackReason }, true);
}

async function ensureLocalModel(model: string, signal: AbortSignal) {
  const info = await ollamaRequest("/api/show", { model }, signal);
  if (info.remote_model || info.remote_host || !info.model_info
      || typeof info.model_info !== "object" || Array.isArray(info.model_info)
      || Object.keys(info.model_info).length === 0) {
    throw new LlmError("nonlocal_model", undefined, "expected an installed local Ollama model");
  }
}

function numeric(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function ms(ns?: number) {
  return typeof ns === "number" ? numeric(ns / 1e6) : undefined;
}

function modelDigest(models: OllamaResponse["models"], model: string) {
  const tagged = (model.includes(":") ? model : `${model}:latest`).toLowerCase();
  return models?.find(row => (row.name ?? row.model)?.toLowerCase() === tagged)?.digest;
}

export async function inspectLocalLlmModels() {
  const profile = describeLlmConfiguration();
  if (!profile.localOnly) throw new LlmError("invalid_config", undefined, "local-only mode is required");
  for (const model of new Set([profile.dialogue.model, profile.minutes.model])) {
    await ensureLocalModel(`${model}:local`, AbortSignal.timeout(5000));
  }
  const { models } = await ollamaRequest("/api/tags", undefined, AbortSignal.timeout(5000));
  const dialogue = modelDigest(models, profile.dialogue.model);
  const minutes = modelDigest(models, profile.minutes.model);
  if (!dialogue || !minutes) throw new LlmError("invalid_response", undefined, "installed model digest unavailable");
  return { dialogue, minutes };
}

function isCompleteJsonObject(content: string) {
  try {
    const value: unknown = JSON.parse(content);
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
  } catch {
    return false;
  }
}

async function generateOllama(input: Generation, purpose: Purpose, model: string, enforceLocal: boolean) {
  const reference = (name: string) => enforceLocal ? `${name}:local` : name;
  const settings = ollamaOptions(purpose);
  configuredConcurrency();
  const remainingMs = input.deadlineAt === undefined ? settings.timeoutMs : Math.min(settings.timeoutMs, Math.floor(input.deadlineAt - Date.now()));
  if (remainingMs <= 0) throw new LlmError("timeout");
  const signal = AbortSignal.timeout(remainingMs);
  const queuedAt = performance.now();
  const expectedDigest = process.env[`ACP_OLLAMA_${purpose.toUpperCase()}_DIGEST`];
  let tokenBudget: TokenBudget | undefined;
  const outputReservation = input.maxOutputTokens ?? (input.operation === "question"
    ? settings.questionMaxOutputTokens ?? settings.maxOutputTokens : settings.maxOutputTokens);
  try { tokenBudget = await countTokenBudget({ messages: input.messages, modelDigest: expectedDigest,
    contextTokens: settings.numCtx, outputReservation, signal }); }
  catch (error) {
    if (error instanceof TokenBudgetError) throw new LlmError("input_budget_exceeded", undefined, undefined, { tokenBudget: error.tokenBudget });
    throw new LlmError("tokenizer_unavailable");
  }
  let queueMs: number | undefined;
  let checked = false;
  const check = async () => {
    await ensureLocalModel(reference(model), signal);
    if (expectedDigest) {
      const { models } = await ollamaRequest("/api/tags", undefined, signal);
      if (modelDigest(models, model) !== expectedDigest) throw new LlmError("model_revision_changed");
    }
  };
  return ollamaState.queue.enqueue({
    resource: `${reference(model)}|${settings.numCtx}|${expectedDigest ?? ""}`,
    priority: input.operation === "question" || input.operation === "moderator" ? "question" : "background",
    exclusive: settings.keepAlive === 0 || /^0+(?:\.0+)?(?:ns|us|ms|s|m|h)$/.test(String(settings.keepAlive)),
    signal,
    prepare: async () => {
      queueMs = Math.round(performance.now() - queuedAt);
      await check(); checked = true;
      const previous = ollamaState.model;
      if (previous && previous !== model) {
        try {
          await ensureLocalModel(reference(previous), signal);
          const unloaded = await ollamaRequest("/api/generate", { model: reference(previous), stream: false, keep_alive: 0 }, signal);
          if (!unloaded.done || unloaded.done_reason !== "unload") throw new LlmError("unload_failed");
        } catch (error) {
          if (!(isLlmError(error) && error.status === 404)) throw error;
        }
      }
      ollamaState.model = model;
    },
    run: async () => {
      queueMs ??= Math.round(performance.now() - queuedAt);
      try {
        if (!checked) await check();
        const { format } = input;
        input.onCall?.();
        const data = await ollamaRequest("/api/chat", {
          model: reference(model),
          messages: input.messages,
          stream: false,
          ...(format.type === "text" ? {} : { format: format.type === "json_object" ? input.ollamaSchema ?? "json" : format.json_schema.schema }),
          options: {
            temperature: settings.temperature,
            num_ctx: settings.numCtx,
            num_predict: input.maxOutputTokens ?? (input.operation === "question"
              ? settings.questionMaxOutputTokens ?? settings.maxOutputTokens : settings.maxOutputTokens),
          },
          think: settings.think,
          keep_alive: settings.keepAlive,
        }, signal);
        if (data.remote_model || data.remote_host) throw new LlmError("nonlocal_model");
        const metrics: Metrics = {
          tokenBudget, inputTokens: numeric(data.prompt_eval_count),
          outputTokens: numeric(data.eval_count),
          modelLoadMs: ms(data.load_duration),
          inputProcessingMs: ms(data.prompt_eval_duration),
          outputGenerationMs: ms(data.eval_duration),
          ollamaTotalMs: ms(data.total_duration),
          stopReason: data.done_reason === "stop" || data.done_reason === "length" ? data.done_reason : undefined,
        };
        const content = data.message?.content;
        if (!data.done) throw new LlmError("incomplete_response", undefined, undefined, metrics);
        if (typeof content !== "string") throw new LlmError("invalid_response", undefined, undefined, metrics);
        // Some local runtimes continue emitting whitespace after closing the JSON object.
        if (data.done_reason === "length" && (format.type === "text" || !isCompleteJsonObject(content))) {
          throw new LlmError((metrics.outputTokens ?? 0) >= outputReservation ? "output_limit" : "incomplete_response", undefined, undefined, metrics);
        }
        return { content, metrics, queueMs };
      } catch (error) { fallBackToSerial(error); throw error; }
    },
  });
}

async function generateOpenAI(input: Generation, purpose: Purpose, model: string) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new LlmError("missing_api_key");
  const { format } = input;
  const timeout = purpose === "minutes" ? Number(process.env.FINAL_MINUTES_OPENAI_TIMEOUT_MS || 90000)
    : format.type === "text" ? undefined : getDefaultOpenAITimeoutMs();
  const client = createOpenAIClient({
    apiKey, timeout, logLevel: "off", ...(input.disableRetries ? { maxRetries: 0 } : {}),
  });
  input.onCall?.();
  if (format.type === "text") {
    const response = await client.responses.create({
      model, input: input.messages, max_output_tokens: input.maxOutputTokens,
    });
    return { content: response.output_text, metrics: {
      inputTokens: numeric(response.usage?.input_tokens), outputTokens: numeric(response.usage?.output_tokens),
    } };
  }
  const response = await client.chat.completions.create({
    model, messages: input.messages, response_format: format,
  });
  return { content: response.choices[0]?.message?.content ?? "", metrics: {
    inputTokens: numeric(response.usage?.prompt_tokens), outputTokens: numeric(response.usage?.completion_tokens),
  } };
}

function safeError(error: unknown) {
  if (isLlmError(error)) return error;
  const name = error instanceof Error ? error.name : undefined;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return new LlmError("http_error", status);
  return new LlmError(name === "APIConnectionTimeoutError" ? "timeout" : "connection_failed");
}

function logMetrics(metrics?: Metrics) {
  return {
    modelLoadMs: metrics?.modelLoadMs ?? null, inputProcessingMs: metrics?.inputProcessingMs ?? null,
    outputGenerationMs: metrics?.outputGenerationMs ?? null, inputTokens: metrics?.inputTokens ?? null,
    outputTokens: metrics?.outputTokens ?? null, ollamaTotalMs: metrics?.ollamaTotalMs ?? null,
    stopReason: metrics?.stopReason ?? null, tokenBudget: metrics?.tokenBudget ?? null,
  };
}

export async function generateLlm(input: Generation) {
  input = { ...input, messages: input.messages.map(message => ({ ...message })),
    format: structuredClone(input.format),
    ...(input.ollamaSchema ? { ollamaSchema: structuredClone(input.ollamaSchema) } : {}),
  };
  const startedAt = performance.now();
  let modelCallStarted = false;
  const onCall = input.onCall;
  input.onCall = () => { onCall?.(); modelCallStarted = true; };
  const callId = randomUUID();
  const purpose = input.operation === "minutes" ? "minutes" : "dialogue";
  const promptVersion = createHash("sha256").update(JSON.stringify(
    input.messages.filter(message => message.role === "system").map(message => message.content),
  )).digest("hex").slice(0, 16);
  let provider: Provider | undefined;
  let model: string | undefined;
  const log = () => ({
    callId, provider, model, operation: input.operation,
    format: provider === "ollama" && input.ollamaSchema ? "json_schema" : input.format.type, promptVersion,
    modelCallStarted, regenerationCount: input.regenerationCount ?? 0, durationMs: Math.round(performance.now() - startedAt),
  });
  try {
    ({ provider, model } = resolveTarget(purpose));
    const enforceLocal = localOnly();
    if (enforceLocal && provider !== "ollama") throw new LlmError("cloud_disabled");
    const result = provider === "ollama" ? await generateOllama(input, purpose, model, enforceLocal)
      : await generateOpenAI(input, purpose, model);
    logLlmEvent("inference", { ...log(), outcome: "received", errorCode: null,
      ...logMetrics(result.metrics), queueMs: "queueMs" in result ? result.queueMs : null });
    return { content: result.content, provider, callId };
  } catch (error) {
    const failure = safeError(error);
    logLlmEvent("inference", {
      ...log(), outcome: "error", errorCode: failure.code, status: failure.status, errorMessage: failure.message,
      ...logMetrics(failure.metrics),
    }, true);
    Object.assign(failure, { callId });
    throw failure;
  }
}

function canonicalSchemaValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalSchemaValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, canonicalSchemaValue(item)]));
  return value;
}

// Covers the JSON Schema keywords used by the existing minutes specification.
export function matchesLlmSchema(value: unknown, schema: JsonSchema): boolean {
  if (schema.anyOf) return schema.anyOf.some(option => matchesLlmSchema(value, option));
  switch (schema.type) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string" && (!schema.enum || schema.enum.includes(value))
        && (schema.minLength === undefined || Array.from(value).length >= schema.minLength)
        && (schema.maxLength === undefined || Array.from(value).length <= schema.maxLength);
    case "array": {
      const items = schema.items;
      return Array.isArray(value) && value.length >= (schema.minItems ?? 0)
        && (!schema.uniqueItems || new Set(value.map(item => JSON.stringify(canonicalSchemaValue(item)))).size === value.length)
        && (!items || value.every(item => matchesLlmSchema(item, items)));
    }
    case "object": {
      if (!value || typeof value !== "object" || Array.isArray(value)) return false;
      const properties = schema.properties ?? {};
      return (schema.required ?? []).every(key => Object.hasOwn(value, key))
        && Object.entries(value).every(([key, item]) => Object.hasOwn(properties, key)
          ? matchesLlmSchema(item, properties[key]) : schema.additionalProperties !== false);
    }
    default:
      return false;
  }
}

export function logLlmValidation(callId: string | undefined, stage: "json" | "question" | "slots" | "schema" | "minutes_content",
  result: "valid" | "invalid" | "unsupported" | "not_available", reason?: string, details?: { issues: Array<{ path: string; rule: string }> }) {
  if (callId) logLlmEvent("validation", { callId, stage, result, reason, ...details });
}

export function llmSchemaIssues(value: unknown, schema: JsonSchema, path = "$"): Array<{ path: string; rule: string }> {
  if (matchesLlmSchema(value, schema)) return [];
  if (schema.anyOf) return schema.anyOf.map(option => llmSchemaIssues(value, option, path)).sort((a, b) => a.length - b.length)[0] ?? [{ path, rule: "schema_union" }];
  if (schema.type === "array" && Array.isArray(value)) {
    const issues = value.flatMap((item, index) => schema.items ? llmSchemaIssues(item, schema.items, `${path}[${index}]`) : []);
    if (issues.length) return issues.slice(0, 100);
    return [{ path, rule: value.length < (schema.minItems ?? 0) ? "schema_array_min_items" : schema.uniqueItems
      && new Set(value.map(item => JSON.stringify(canonicalSchemaValue(item)))).size !== value.length ? "schema_array_unique_items" : "schema_array_size" }];
  }
  if (schema.type === "object" && value && typeof value === "object" && !Array.isArray(value)) {
    const row = value as Record<string, unknown>;
    const issues = Object.entries(schema.properties ?? {}).flatMap(([key, child]) => key in row
      ? llmSchemaIssues(row[key], child, `${path}.${key}`) : schema.required?.includes(key) ? [{ path: `${path}.${key}`, rule: "schema_required" }] : []);
    if (Object.keys(row).some(key => !Object.hasOwn(schema.properties ?? {}, key))) issues.push({ path, rule: "schema_additional_property" });
    return issues.slice(0, 100);
  }
  return [{ path, rule: schema.enum ? "schema_enum" : "schema_type_or_size" }];
}
