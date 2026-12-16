import OpenAI from "openai";

export function createOpenAIClient(input: {
  apiKey: string;
  timeout?: number;
  maxRetries?: number;
  logLevel?: "off";
}) {
  return new OpenAI({
    apiKey: input.apiKey,
    ...(input.logLevel === undefined ? {} : { logLevel: input.logLevel }),
    ...(input.maxRetries === undefined ? {} : { maxRetries: input.maxRetries }),
    ...(input.timeout === undefined ? {} : { timeout: input.timeout }),
  });
}

export function getDefaultOpenAITimeoutMs() {
  return Number(process.env.OPENAI_TIMEOUT_MS || 60000);
}

export function getDialogueOpenAIModel() {
  return process.env.OPENAI_DIALOGUE_MODEL || "gpt-6.1-terra";
}

export function getMinutesOpenAIModel() {
  return process.env.OPENAI_MINUTES_MODEL || "gpt-6.1-terra";
}

export function getDefaultOpenAIModel() {
  return getDialogueOpenAIModel();
}
