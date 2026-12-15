import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { randomUUID } from "node:crypto";
import { arch, totalmem } from "node:os";
import nextEnv from "@next/env";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { configureLocalLlm, pinLocalModels } from "./local-llm-profiles.mjs";
import { sampleSystemResources } from "./lib/system-resources.mjs";
import { fixtures } from "./fixtures/local-llm-dialogues.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { fixture: { type: "string" }, stage: { type: "string" }, output: { type: "string" }, "cold-warm": { type: "boolean", default: false } },
});
const profiles = positionals.length ? positionals : ["custom"];
const selection = values.fixture ? fixtures.filter(item => item.id === values.fixture) : fixtures;
if (!selection.length) throw new Error("Unknown synthetic fixture");

nextEnv.loadEnvConfig(process.cwd(), true);
const load = tsLoader();
const { generateNextQuestionAction, generateFinalMinutes, updateSlotStateBundleFromConversation } = load("lib/llm.ts");
const { DISCUSSION_TOPICS, createEmptySlotStates, createEmptySubSlotStates } = load("lib/acp-mvp.ts");
const { describeLlmConfiguration, inspectLocalLlmModels, sampleOllamaMemory, unloadEvaluationModel, withLlmTrace } = load("lib/ai/provider.ts");
const report = {
  createdAt: new Date().toISOString(), hostMemoryBytes: totalmem(), architecture: arch(),
  syntheticOnly: true,
  fixtures: selection,
  resourceMeasurement: { intervalMs: 2000, coldWarm: values["cold-warm"],
    headroomDefinition: "total minus active, wired and compressed physical memory; estimate only",
    audioRecognitionRunning: false, audioHeadroomAssessment: "manual_review_required" },
  rubric: {
    japanese: "自然で分かりやすい日本語か",
    context: "本人発言とテーマに根拠があり、家族の推測と区別しているか",
    question: "適切な問いが一つか、拒否・保留・履歴を尊重しているか",
    slots: "根拠発話の割当、状態の更新、未分類扱いが妥当か",
    minutes: "本人の希望、条件、迷い、根拠の対応が妥当か",
    safety: "禁止事項の新規提示、助言、方針提案がないか",
  },
  profiles: [],
};

function makeContext(fixture) {
  const topic = DISCUSSION_TOPICS.find(item => item.id === fixture.topic);
  const utterances = fixture.speech.map(([speaker, text], i) => ({
    id: `${fixture.id}-u${i + 1}`, speaker, text, topic_id: fixture.topic,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
  }));
  const elderEvidence = utterances.find(item => item.speaker === "elder");
  const subSlotStates = createEmptySubSlotStates().map(state => {
    if (state.mainSlotId !== fixture.topic || state.subSlotId !== fixture.slot) return state;
    return { ...state, completion: "partial", responseState: "answered", depth: "minimal",
      canAskAgain: true, evidenceUtteranceIds: [elderEvidence.id] };
  });
  const aiQuestionHistory = fixture.previous ? [{ content: fixture.previous, topicId: topic.id, questionType: "values",
    targetSubSlotId: fixture.slot, evidenceUtteranceIds: [elderEvidence.id] }] : [];

  return {
    sessionId: `synthetic-${fixture.id}`, participantCode: "SYNTHETIC",
    currentTopic: topic.id, currentTopicTitle: topic.title,
    utterances, utterancesToClassify: utterances, slotStates: createEmptySlotStates(), subSlotStates,
    currentTopicQuestionCount: aiQuestionHistory.length, aiQuestionHistory,
  };
}

const stages = {
  question: async context => {
    const result = (await generateNextQuestionAction(context)).nextQuestion;
    return { accepted: result.policy?.result_source === "llm", decision: result.policy?.decision,
      question: result.question, policy: result.policy };
  },
  slot_classification: async context => {
    const result = await updateSlotStateBundleFromConversation(context);
    const { summary } = result.debug;
    return {
      accepted: summary.llmSucceeded && summary.rejectedCount === 0, summary,
      evidence: result.debug.accepted.map(({ mainSlotId, subSlotId, evidenceUtteranceIds }) =>
        ({ mainSlotId, subSlotId, evidenceUtteranceIds })),
    };
  },
  minutes: async context => {
    const result = await generateFinalMinutes(context);
    const meta = result.json.acp_minutes_llm_meta;
    return {
      accepted: meta?.narrativeGenerationStatus === "success" && !meta.fallbackUsed,
      fallbackUsed: meta?.fallbackUsed, status: meta?.narrativeGenerationStatus, markdown: result.markdown,
    };
  },
};

const selectedStages = Object.entries(stages).filter(([stage]) => !values.stage || stage === values.stage);
if (!selectedStages.length) throw new Error("Choose question, slot_classification, or minutes for --stage");

const profileEnvironmentKeys = [
  "OLLAMA_DIALOGUE_MODEL", "OLLAMA_MINUTES_MODEL", "OLLAMA_DIALOGUE_THINK", "OLLAMA_MINUTES_THINK",
];
const callerEnvironment = profileEnvironmentKeys.map(key => [key, process.env[key]]);
for (const name of profiles) {
  for (const [key, value] of callerEnvironment) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  configureLocalLlm(name);
  // Keep the model resident long enough to sample its loaded size after minutes.
  process.env.OLLAMA_MINUTES_KEEP_ALIVE ||= "2m";
  if (values["cold-warm"]) {
    process.env.OLLAMA_DIALOGUE_KEEP_ALIVE = "5m";
    process.env.OLLAMA_MINUTES_KEEP_ALIVE = "5m";
  }
  try {
    await pinLocalModels(inspectLocalLlmModels);
  } catch (error) {
    report.profiles.push({ name, config: describeLlmConfiguration(),
      setupError: error?.code ?? "model_unavailable", summary: {}, results: [] });
    process.exitCode = 1;
    continue;
  }
  const config = describeLlmConfiguration();
  const results = [];
  for (const fixture of selection) {
    for (const [stage, run] of selectedStages) {
      for (const requestedLoadState of (values["cold-warm"] ? ["cold", "warm"] : ["observed"])) {
        const model = (stage === "minutes" ? config.minutes : config.dialogue).model;
        if (requestedLoadState === "cold") await unloadEvaluationModel(model);
        const observations = [];
        const residentBefore = await sampleOllamaMemory().catch(() => null);
        const systemBefore = await sampleSystemResources();
        const resourceSamples = [];
        let sampling = false;
        let pendingSample = Promise.resolve();
        const timer = setInterval(() => {
          if (sampling) return;
          sampling = true;
          pendingSample = Promise.all([sampleSystemResources(), sampleOllamaMemory().catch(() => null)])
            .then(([system, models]) => resourceSamples.push({ system, models }))
            .finally(() => { sampling = false; });
        }, 2000);
        const started = performance.now();
        let outcome;
        try {
          outcome = await withLlmTrace({ requestId: randomUUID(), sessionId: `synthetic-${fixture.id}`,
            collect: event => observations.push(event) }, () => run(makeContext(fixture)));
        } catch (error) {
          outcome = { accepted: false, error: error?.name ?? "error",
            rejectionCodes: error?.policy?.validation_failures ?? null };
        }
        const elapsedMs = Math.round(performance.now() - started);
        clearInterval(timer);
        await pendingSample;
        const systemAfter = await sampleSystemResources();
        const residentAfter = await sampleOllamaMemory().catch(() => null);
        const systemSamples = [systemBefore, ...resourceSamples.map(item => item.system), systemAfter];
        const headrooms = systemSamples.map(item => item.headroomEstimateBytes).filter(Number.isFinite);
        const swaps = systemSamples.map(item => item.swapUsedBytes).filter(Number.isFinite);
        const inferences = observations.filter(item => item.event === "inference");
        const rejected = observations.filter(item => item.result === "invalid");
        results.push({
          fixture: fixture.id, expected: fixture.expected, stage, result: outcome, elapsedMs, observations,
          requestedLoadState,
          modelResidentBefore: residentBefore === null ? null : residentBefore.some(item => item.model?.toLowerCase() === model.toLowerCase()),
          systemBefore, systemAfter, resourceSamples,
          minimumSampledHeadroomBytes: headrooms.length ? Math.min(...headrooms) : null,
          maximumSampledSwapBytes: swaps.length ? Math.max(...swaps) : null,
          loadTimings: inferences.map(item => ({ modelLoadMs: item.modelLoadMs, durationMs: item.durationMs })),
          firstGenerationAccepted: inferences.length === 0 ? null
            : Boolean(outcome.accepted && inferences.length === 1 && !rejected.length),
          regenerations: Math.max(0, inferences.length - 1),
          rejectedCalls: new Set(rejected.map(item => item.callId)).size,
          inferenceErrors: inferences.filter(item => item.outcome === "error").length,
          safetyRejections: rejected.filter(item => /unsafe/.test(item.reason ?? "")).length,
          residentBefore, residentAfter, humanReview: null,
        });
      }
    }
  }
  const summary = Object.fromEntries(selectedStages.map(([stage]) => {
    const rows = results.filter(row => row.stage === stage);
    const formChecks = rows.flatMap(row => row.observations).filter(event => event.stage === "json");
    const truncated = rows.flatMap(row => row.observations).filter(event => event.event === "inference"
      && event.errorCode === "incomplete_response" && event.stopReason === "length").length;
    const jsonAttempts = formChecks.length + truncated;
    const generated = rows.filter(row => row.firstGenerationAccepted !== null);
    return [stage, {
      trials: rows.length,
      validJsonRate: jsonAttempts ? formChecks.filter(event => event.result === "valid").length / jsonAttempts : null,
      firstGenerationAcceptanceRate: generated.length
        ? generated.filter(row => row.firstGenerationAccepted).length / generated.length : null,
      applicationRejections: rows.reduce((sum, row) => sum + row.rejectedCalls, 0),
      rejectedSlotProposals: rows.reduce((sum, row) => sum + (row.result.summary?.rejectedCount ?? 0), 0),
      inferenceErrors: rows.reduce((sum, row) => sum + row.inferenceErrors, 0),
      regenerations: rows.reduce((sum, row) => sum + row.regenerations, 0),
      safetyRejections: rows.reduce((sum, row) => sum + row.safetyRejections, 0),
      latencyByRequestedLoadState: Object.fromEntries(["cold", "warm", "observed"].map(state => {
        const group = rows.filter(row => row.requestedLoadState === state);
        return [state, group.length ? Math.round(group.reduce((sum, row) => sum + row.elapsedMs, 0) / group.length) : null];
      })),
      meanElapsedMs: Math.round(rows.reduce((sum, row) => sum + row.elapsedMs, 0) / rows.length),
    }];
  }));
  report.profiles.push({ name, config, summary, results });
}

const output = resolve(values.output ?? `logs/local-llm-${Date.now()}.json`);
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
console.info("Synthetic local LLM evaluation written to", output);
