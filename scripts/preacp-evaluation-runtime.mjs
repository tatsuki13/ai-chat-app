import nextEnv from "@next/env";
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { configureLocalLlm, pinLocalModels } from "./local-llm-profiles.mjs";
import { testDatabaseConfig, verifyTestDatabase } from "./test-helpers/local-postgres.mjs";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { resourceSampler } from "./preacp-evaluation-resources.mjs";
import { CONDITIONS, TOPICS, groundingAudit, replayEvaluation, scriptFingerprint } from "./preacp-evaluation.mjs";

const safeError = error => {
  const value = error?.code ?? error?.name;
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,100}$/.test(value) ? value : "evaluation_failed";
};
const jsonRequest = body => new Request("http://127.0.0.1/evaluation", { method: "POST", body: JSON.stringify(body) });

export async function runRealEvaluation({ root, script, condition, trial, reportId, warmups = 1, finalAttempts = 2,
  sampleIntervalMs = 1000, daemonParallelismDeclared = null }) {
  const report = { schemaVersion: 1, reportId, condition, trial, scriptId: script.id,
    scriptFingerprint: scriptFingerprint(script), startedAt: new Date().toISOString(), success: false,
    measurement: "application_services", semanticQuality: "unreviewed", llmEvents: [], finalizationAttempts: [] };
  let prisma, sampler, resources, stage = "preflight", finished;
  try {
    nextEnv.loadEnvConfig(root, true);
    const settings = CONDITIONS[condition];
    if (!settings) throw new Error("invalid_condition");
    Object.assign(process.env, { ACP_SHARED_CONTEXT: settings.sharedContext ? "1" : "0",
      ACP_MINUTES_MODE: settings.minutesMode, ACP_OLLAMA_MAX_CONCURRENCY: String(settings.concurrency) });
    configureLocalLlm();
    const database = testDatabaseConfig();
    await verifyTestDatabase(database);
    report.database = database.target;
    const load = tsLoader(), provider = load("lib/ai/provider.ts");
    await pinLocalModels(provider.inspectLocalLlmModels);
    report.configuration = provider.describeLlmConfiguration();
    report.daemon = { parallelismDeclared: daemonParallelismDeclared, parallelismVerified: false };
    for (const [path, key] of [["version", "version"], ["ps", "activeModels"]]) {
      try {
        const response = await fetch(`http://127.0.0.1:11434/api/${path}`, { redirect: "error", signal: AbortSignal.timeout(3000) });
        if (response.ok) {
          const value = await response.json();
          report.daemon[key] = path === "version" ? value.version : value.models?.map(model => ({
            name: model.name, digest: model.digest, size: model.size, sizeVram: model.size_vram, contextLength: model.context_length,
          }));
        }
      } catch { /* Optional diagnostic, never a substitute for the local-model preflight. */ }
    }
    try {
      report.commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
      report.dirty = Boolean(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim());
      const files = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "lib", "app", "scripts", "package.json", "package-lock.json"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean).sort();
      const hash = createHash("sha256");
      for (const file of files) { hash.update(file + "\0"); hash.update(readFileSync(new URL(file, new URL(`file://${root}/`)))); }
      report.codeFingerprint = hash.digest("hex");
    } catch { report.commit = null; report.dirty = null; }
    ({ prisma } = load("lib/prisma.ts"));
    const required = await prisma.$queryRawUnsafe(`SELECT to_regclass('public.minute_parts')::text AS parts,
      to_regclass('public.shared_dialogue_versions')::text AS versions, to_regclass('public.shared_analysis_jobs')::text AS jobs`);
    if (!required[0]?.parts || !required[0]?.versions || !required[0]?.jobs) throw Object.assign(new Error(), { code: "migrations_required" });
    const warmupStarted = performance.now();
    for (let index = 0; index < warmups; index++) await provider.generateLlm({ operation: "slot_debug", disableRetries: true,
      messages: [{ role: "system", content: "Return JSON only." }, { role: "user", content: '{"ready":true}' }],
      format: { type: "json_object" }, maxOutputTokens: 32 });
    report.warmup = { count: warmups, elapsedMs: performance.now() - warmupStarted, excludedFromMeasurements: true };
    const create = await load("app/api/session/start/route.ts").POST(jsonRequest({
      participant_code: `SYNTH-PREACP-EVAL-${reportId}`, condition: "mvp",
    }));
    if (!create.ok) throw Object.assign(new Error(), { code: "synthetic_session_start_failed" });
    const sessionId = report.sessionId = (await create.json()).session.id;
    const { withConversationLock } = load("lib/server/conversation-write.ts");
    const background = load("lib/server/shared-dialogue-background.ts");
    const { updateSlotsForTopic } = load("lib/server/slot-processing.ts");
    const { generateAiQuestionForTopic } = load("lib/server/ai-question.ts");
    const patchTopic = load("app/api/session/[id]/route.ts").PATCH;
    const finalMinutes = load("app/api/ai/final-minutes/route.ts").POST;
    const dialogue = await patchTopic(jsonRequest({ start_dialogue: true }), { params: Promise.resolve({ id: sessionId }) });
    if (!dialogue.ok) throw Object.assign(new Error(), { code: "dialogue_start_failed" });
    const dialogueStartedAt = Date.parse((await dialogue.json()).session.dialogue_started_at);
    sampler = resourceSampler({ intervalMs: sampleIntervalMs, inferenceState: provider.getOllamaInferenceState });
    await sampler.start();
    stage = "replay";
    let lastSourceTimestamp = 0;
    finished = await provider.withLlmTrace({ sessionId, collect: event => {
      const allowed = ["event", "callId", "requestId", "operation", "provider", "model", "format", "promptVersion", "regenerationCount", "modelCallStarted",
        "durationMs", "outcome", "errorCode", "status", "queueMs", "inputTokens", "outputTokens", "modelLoadMs", "inputProcessingMs",
        "outputGenerationMs", "ollamaTotalMs", "stopReason", "stage", "result", "reason", "tokenBudget", "issues"];
      report.llmEvents.push(Object.fromEntries(allowed.filter(key => event[key] !== undefined).map(key => [key, event[key]])));
    } }, () => replayEvaluation(script, {
      topic: async topicId => {
        const response = await patchTopic(jsonRequest({ update_current_topic: true, current_topic_id: topicId,
          current_topic_index: TOPICS.indexOf(topicId) }), { params: Promise.resolve({ id: sessionId }) });
        if (!response.ok) throw Object.assign(new Error(), { code: "topic_update_failed" });
      },
      utterance: async (topicId, utterance) => withConversationLock(sessionId, async tx => {
        const timestamp = new Date(Math.max(Date.now(), lastSourceTimestamp + 1));
        lastSourceTimestamp = timestamp.getTime();
        const row = await tx.sessionUtterance.create({ data: { id: randomUUID(), sessionId, speaker: utterance.speaker,
          text: utterance.text, source: "manual", sourceGroupId: utterance.id, topicId, topicIndex: TOPICS.indexOf(topicId),
          createdAt: timestamp, updatedAt: timestamp, startMs: Math.max(0, timestamp.getTime() - dialogueStartedAt),
          endMs: Math.max(0, timestamp.getTime() - dialogueStartedAt), analysisVersion: "evaluation-fixed-script-v1" } });
        await background.markSharedAnalysisPending(sessionId, tx);
        return row;
      }),
      background: async (topicId, trigger) => {
        const result = await provider.withLlmTrace({ requestId: randomUUID() }, () => background.runSharedAnalysis(sessionId));
        if (trigger === "question") await updateSlotsForTopic({ sessionId, topicId, waitForExisting: false });
        if (result.outcome === "failed") throw Object.assign(new Error(), { code: result.error });
      },
      question: async topicId => {
        const requestId = randomUUID();
        const attempts = () => report.llmEvents.filter(event => event.event === "inference" && event.requestId === requestId && event.operation === "question")
          .map(event => ({ callId: event.callId, elapsedMs: event.durationMs, regenerationCount: event.regenerationCount,
            modelCallStarted: event.modelCallStarted, outcome: event.outcome, errorCode: event.errorCode, stopReason: event.stopReason }));
        try {
        const value = await generateAiQuestionForTopic({ sessionId, requestId, currentTopicId: topicId });
        if (value.request_status !== "completed") throw Object.assign(new Error(), { code: "question_not_completed" });
        return { question_policy: value.question_policy, suggestion: value.suggestion,
          no_relevant_followup: value.no_relevant_followup, decision_reason: value.decision_reason,
          evaluationAttempts: attempts() };
        } catch { throw Object.assign(new Error("question_failed"), { evaluationAttempts: attempts() }); }
      },
      minutes: async () => {
        for (let attempt = 1; attempt <= finalAttempts; attempt++) {
          const started = performance.now();
          const response = await finalMinutes(jsonRequest({ session_id: sessionId, request_id: randomUUID(), finalize: true }));
          const value = await response.json();
          report.finalizationAttempts.push({ attempt, status: response.status, elapsedMs: performance.now() - started,
            code: value.error_code ?? null });
          if (response.ok || attempt === finalAttempts) return { status: response.status, result: value };
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      },
    }));
    Object.assign(report, finished);
    stage = "database_audit";
    const [utterances, versions, information, parts, requests, minutesRows, job, slotStates, subSlotStates, session] = await Promise.all([
      prisma.sessionUtterance.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" } }),
      prisma.sharedDialogueVersion.findMany({ where: { sessionId }, orderBy: { revision: "asc" },
        select: { id: true, revision: true, basedOnRevision: true, sourceFingerprint: true, sourceCount: true,
          processedThroughUtteranceId: true, analysisConfig: true } }),
      prisma.sharedInformationRevision.findMany({ where: { sessionId }, include: { evidencePairs: true, slotAssignments: true } }),
      prisma.minutePart.findMany({ where: { sessionId } }),
      prisma.aIActionEvent.findMany({ where: { sessionId }, select: { id: true, actionType: true, result: true,
        targetMainSlotId: true, targetSubSlotId: true, reason: true, model: true } }),
      prisma.finalMinute.findMany({ where: { sessionId }, select: { id: true, markdown: true } }),
      prisma.sharedAnalysisJob.findUnique({ where: { sessionId } }),
      prisma.slotState.findMany({ where: { sessionId } }),
      prisma.slotSubState.findMany({ where: { sessionId } }),
      prisma.session.findUnique({ where: { id: sessionId }, select: { id: true, participantCode: true, startedAt: true,
        dialogueStartedAt: true, endedAt: true, protocolVersion: true, aiPolicyVersion: true } }),
    ]);
    report.databaseAudit = { session, utterances, versions, information, parts, requests, job, slotStates, subSlotStates,
      finalMinuteIds: minutesRows.map(row => row.id) };
    const stored = finished.minutes?.result?.final_minutes;
    report.groundingAudit = groundingAudit(stored?.json?.acp_minutes, utterances.map(row => row.id));
    report.apiMatchesDatabase = Boolean(stored && minutesRows.some(row => row.id === stored.id && row.markdown === stored.markdown));
    const meta = stored?.json?.acp_minutes_llm_meta;
    report.success = finished.minutes?.status === 200 && meta?.source === "ollama" && meta?.llmSucceeded === true
      && meta?.fallbackUsed === false && report.groundingAudit.referencesValid && report.groundingAudit.sections > 0
      && !finished.questions.some(question => question.error) && report.apiMatchesDatabase && Boolean(session?.endedAt);
    report.inference = provider.getOllamaInferenceState();
  } catch (error) { report.failure = { stage, code: safeError(error) }; }
  finally {
    if (sampler) { resources = await sampler.stop(); report.resources = resources; }
    if (prisma) await prisma.$disconnect();
    report.finishedAt = new Date().toISOString();
  }
  return report;
}
