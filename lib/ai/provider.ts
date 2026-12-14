import { randomUUID } from "node:crypto";
import { Agent, request } from "node:http";
import {
  createOpenAIClient,
  getDefaultOpenAITimeoutMs,
  getDialogueOpenAIModel,
  getMinutesOpenAIModel,
} from "./client";

type Purpose = "dialogue" | "minutes";
type Provider = "openai" | "ollama";
type JsonSchema = {
  type?: "object" | "array" | "string" | "null";
  properties?: Readonly<Record<string, JsonSchema>>;
  required?: readonly string[];
  additionalProperties?: false;
  items?: JsonSchema;
  anyOf?: readonly JsonSchema[];
  enum?: readonly string[];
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
  maxOutputTokens?: number;
  disableRetries?: boolean;
  regenerationCount?: number;
  onCall?: () => void;
};

type Metrics = {
  inputTokens?: number;
  outputTokens?: number;
  modelLoadMs?: number;
  inputProcessingMs?: number;
  outputGenerationMs?: number;
  ollamaTotalMs?: number;
};

type ErrorCode = "invalid_config" | "cloud_disabled" | "missing_api_key" | "timeout"
  | "connection_failed" | "http_error" | "invalid_response" | "incomplete_response"
  | "nonlocal_model" | "unload_failed";

export class LlmError extends Error {
  constructor(public readonly code: ErrorCode, public readonly status?: number, detail?: string) {
    super(`LLM ${code}${detail ? `: ${detail}` : ""}`);
  }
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
  const value = process.env.LLM_LOCAL_ONLY?.trim();
  if (!value || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new LlmError("invalid_config", undefined, "LLM_LOCAL_ONLY must be 0 or 1");
}

function ollamaModel(purpose: Purpose) {
  const key = `OLLAMA_${purpose.toUpperCase()}_MODEL`;
  const value = process.env[key]?.trim() || (purpose === "dialogue" ? "qwen3.5:4b" : "qwen3.5:9b");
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
  return resolveTarget("dialogue").model;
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
  return {
    think: think === "true" ? true : think === "false" ? false : think,
    keepAlive: Number.isFinite(seconds) ? seconds : keepAlive,
    temperature: numberSetting("TEMPERATURE", 0.2, value => value >= 0),
    numCtx: numberSetting("NUM_CTX", purpose === "minutes" ? 8192 : 4096, value => Number.isSafeInteger(value) && value > 0),
    timeoutMs: numberSetting("TIMEOUT_MS", purpose === "minutes" ? 300000 : 60000,
      value => Number.isSafeInteger(value) && value > 0 && value <= 2147483647),
  };
}

const ollamaOrigin = "http://127.0.0.1:11434";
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
};

async function ollamaPost(path: "/api/chat" | "/api/show" | "/api/generate", payload: object, signal: AbortSignal) {
  const body = JSON.stringify(payload);
  // Use a dedicated loopback connection with no redirect or proxy handling.
  return new Promise<OllamaResponse>((resolve, reject) => {
    const req = request(new URL(path, ollamaOrigin), {
      method: "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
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
          : error instanceof LlmError ? error : new LlmError("invalid_response"));
      }
    });
    req.on("error", () => reject(new LlmError(signal.aborted ? "timeout" : "connection_failed")));
    req.end(body);
  });
}

// Next routes can load separate module instances inside one server process.
const ollamaStateKey = Symbol.for("acp.ollama.inference");
const server = globalThis as typeof globalThis & { [ollamaStateKey]?: { tail: Promise<void>; model?: string } };
const ollamaState = server[ollamaStateKey] ??= { tail: Promise.resolve() };

async function runQueued<T>(signal: AbortSignal, operation: () => Promise<T>) {
  const pending = ollamaState.tail.then(() => {
    if (signal.aborted) throw new LlmError("timeout");
    return operation();
  });
  ollamaState.tail = pending.then(() => {}, () => {});
  let abort: () => void = () => {};
  const timeout = new Promise<never>((_, reject) => {
    abort = () => reject(new LlmError("timeout"));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function ensureLocalModel(model: string, signal: AbortSignal) {
  const info = await ollamaPost("/api/show", { model }, signal);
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

async function generateOllama(input: Generation, purpose: Purpose, model: string, enforceLocal: boolean) {
  const reference = (name: string) => enforceLocal ? `${name}:local` : name;
  const settings = ollamaOptions(purpose);
  const signal = AbortSignal.timeout(settings.timeoutMs);
  const queuedAt = performance.now();
  return runQueued(signal, async () => {
    const queueMs = Math.round(performance.now() - queuedAt);
    await ensureLocalModel(reference(model), signal);
    const previous = ollamaState.model;
    if (previous && previous !== model) {
      // Omit prompt and send keep_alive:0 to release the old model before loading the new one.
      try {
        await ensureLocalModel(reference(previous), signal);
        const unloaded = await ollamaPost("/api/generate", { model: reference(previous), stream: false, keep_alive: 0 }, signal);
        if (!unloaded.done || unloaded.done_reason !== "unload") throw new LlmError("unload_failed");
      } catch (error) {
        if (!(error instanceof LlmError && error.status === 404)) throw error;
      }
    }
    // Track attempted loads as well, since a timeout may occur after the daemon starts loading.
    ollamaState.model = model;
    const { format } = input;
    input.onCall?.();
    const data = await ollamaPost("/api/chat", {
      model: reference(model),
      messages: input.messages,
      stream: false,
      ...(format.type === "text" ? {} : { format: format.type === "json_object" ? "json" : format.json_schema.schema }),
      options: {
        temperature: settings.temperature,
        num_ctx: settings.numCtx,
        ...(input.maxOutputTokens === undefined ? {} : { num_predict: input.maxOutputTokens }),
      },
      think: settings.think,
      keep_alive: settings.keepAlive,
    }, signal);
    if (data.remote_model || data.remote_host) throw new LlmError("nonlocal_model");
    const content = data.message?.content;
    if (!data.done || data.done_reason === "length") throw new LlmError("incomplete_response");
    if (typeof content !== "string") throw new LlmError("invalid_response");
    const metrics: Metrics = {
      inputTokens: numeric(data.prompt_eval_count),
      outputTokens: numeric(data.eval_count),
      modelLoadMs: ms(data.load_duration),
      inputProcessingMs: ms(data.prompt_eval_duration),
      outputGenerationMs: ms(data.eval_duration),
      ollamaTotalMs: ms(data.total_duration),
    };
    return { content, metrics, queueMs };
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
  if (error instanceof LlmError) return error;
  const name = error instanceof Error ? error.name : undefined;
  const status = (error as { status?: unknown } | null)?.status;
  if (typeof status === "number") return new LlmError("http_error", status);
  return new LlmError(name === "APIConnectionTimeoutError" ? "timeout" : "connection_failed");
}

export async function generateLlm(input: Generation) {
  const startedAt = performance.now();
  const callId = randomUUID();
  const purpose = input.operation === "minutes" ? "minutes" : "dialogue";
  let provider: Provider | undefined;
  let model: string | undefined;
  const log = () => ({
    callId, provider, model, operation: input.operation, format: input.format.type,
    regenerationCount: input.regenerationCount ?? 0, durationMs: Math.round(performance.now() - startedAt),
  });
  try {
    ({ provider, model } = resolveTarget(purpose));
    const enforceLocal = localOnly();
    if (enforceLocal && provider !== "ollama") throw new LlmError("cloud_disabled");
    const result = provider === "ollama" ? await generateOllama(input, purpose, model, enforceLocal)
      : await generateOpenAI(input, purpose, model);
    console.info("[llm inference]", { ...log(), outcome: "received", ...result.metrics,
      queueMs: "queueMs" in result ? result.queueMs : undefined });
    return { content: result.content, provider, callId };
  } catch (error) {
    const failure = safeError(error);
    console.warn("[llm inference]", {
      ...log(), outcome: "error", errorCode: failure.code, status: failure.status, errorMessage: failure.message,
    });
    throw failure;
  }
}

// Covers the JSON Schema keywords used by the existing minutes specification.
export function matchesLlmSchema(value: unknown, schema: JsonSchema): boolean {
  if (schema.anyOf) return schema.anyOf.some(option => matchesLlmSchema(value, option));
  switch (schema.type) {
    case "null":
      return value === null;
    case "string":
      return typeof value === "string" && (!schema.enum || schema.enum.includes(value));
    case "array": {
      const items = schema.items;
      return Array.isArray(value) && (!items || value.every(item => matchesLlmSchema(item, items)));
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
  result: "valid" | "invalid" | "unsupported" | "not_available") {
  if (callId) console.info("[llm validation]", { callId, stage, result });
}
