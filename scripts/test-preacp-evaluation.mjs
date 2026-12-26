import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile, writeFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CONDITIONS, evaluationPlan, validateEvaluationScript, replayEvaluation, groundingAudit,
  reviewTemplate, quantile, scriptFingerprint, summarizeEvaluation, requestTimingSummary } from "./preacp-evaluation.mjs";
import { parseEvaluationArgs, evaluationMain } from "./evaluate-preacp.mjs";
import { parseGpuSample, resourceSampler } from "./preacp-evaluation-resources.mjs";

const fixturePath = new URL("./fixtures/preacp-evaluation.json", import.meta.url);
const script = JSON.parse(await readFile(fixturePath, "utf8"));
const copy = () => structuredClone(script);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const fastScript = () => { const data = copy(); data.groups.forEach(group => group.utterances.forEach(item => { item.atMs = 0; })); return data; };

test("matrix varies only context, minutes split and request limit, with rotated trial order", () => {
  const plan = evaluationPlan({ script, trials: 4 });
  assert.equal(plan.jobs.length, 16);
  assert.deepEqual(plan.jobs.filter(job => job.trial === 2).map(job => job.condition), ["B", "C", "D", "A"]);
  assert.equal(CONDITIONS.A.minutesMode, "single"); assert.equal(CONDITIONS.B.minutesMode, "theme");
  assert.equal(CONDITIONS.C.sharedContext, true); assert.equal(CONDITIONS.C.concurrency, 1); assert.equal(CONDITIONS.D.concurrency, 2);
  assert.equal(plan.scriptFingerprint, scriptFingerprint(script)); assert.equal(plan.status, "planned");
});

test("a custom condition subset stays balanced and invalid conditions/repeats are rejected", () => {
  assert.deepEqual(evaluationPlan({ script, trials: 2, conditions: ["C", "D"] }).jobs.map(job => job.condition), ["C", "D", "D", "C"]);
  for (const settings of [{ trials: 0 }, { trials: 101 }, { conditions: ["X"] }, { conditions: ["A", "A"] }]) {
    assert.throws(() => evaluationPlan({ script, ...settings }));
  }
});

test("script validation requires all six ordered themes, explicit synthetic data and review references", () => {
  const mutations = [
    data => { data.synthetic = false; }, data => { data.groups.reverse(); },
    data => { data.groups[0].utterances[1].id = data.groups[0].utterances[0].id; },
    data => { data.groups[0].utterances[1].atMs = -1; },
    data => { data.groups[0].utterances[0].speaker = "system"; },
    data => { data.expectedFacts[0].sourceStepIds = ["not-in-script"]; },
    data => { data.expectedFacts[0].themes = ["invented"]; },
    data => { data.groups[0].utterances[2].requestQuestion = false; },
  ];
  for (const mutate of mutations) { const data = copy(); mutate(data); assert.throws(() => validateEvaluationScript(data)); }
  assert.equal(validateEvaluationScript(script), script);
});

test("replay writes the fixed transcript while questions and background analysis remain asynchronous", { timeout: 2000 }, async () => {
  const waiting = new Map(), background = deferred(), events = [];
  const result = await replayEvaluation(fastScript(), {
    topic: async id => events.push(`topic:${id}`),
    utterance: async (topic, item) => {
      events.push(`utterance:${item.id}`);
      if (item.id === script.groups.find(group => group.topicId === topic).utterances.at(-1).id) waiting.get(topic)?.resolve();
      return { id: `db-${item.id}` };
    },
    background: async () => background.promise,
    question: async topic => { const gate = deferred(); waiting.set(topic, gate); await gate.promise; return { question_policy: { decision: "next_question" } }; },
    minutes: async () => { background.resolve(); return { status: 200 }; },
  });
  assert.equal(result.questions.length, 6); assert.equal(result.transcript.length, 24);
  assert.deepEqual(result.transcript.map(item => item.stepId), script.groups.flatMap(group => group.utterances.map(item => item.id)));
  assert.equal(events.filter(event => event.startsWith("topic:")).length, 6);
});

test("topic-local scheduled offsets remain fixed without real sleeps in the test", async () => {
  let clock = 0;
  const result = await replayEvaluation(script, {
    topic: async () => {}, utterance: async (_, item) => ({ id: item.id }), background: async () => {},
    question: async () => ({}), minutes: async () => ({ status: 200 }),
  }, { now: () => clock, sleep: async ms => { clock += ms; } });
  assert.deepEqual(result.transcript.slice(0, 4).map(item => item.actualAtMs), [0, 500, 1000, 1500]);
  assert.ok(result.transcript.every(item => item.latenessMs === 0));
  assert.equal(clock, 9000);
});

test("question and background failures are recorded without erasing the remaining trial", async () => {
  let questions = 0, backgrounds = 0;
  const result = await replayEvaluation(fastScript(), {
    topic: async () => {}, utterance: async (_, item) => ({ id: item.id }),
    background: async () => { if (++backgrounds === 1) throw new Error("private response"); },
    question: async () => { if (++questions === 1) throw new Error("private response"); return {}; },
    minutes: async () => ({ status: 503 }),
  });
  assert.equal(result.questions.length, 6); assert.equal(result.questions.filter(question => question.error).length, 1);
  assert.equal(result.backgroundErrors.length, 1); assert.equal(result.transcript.length, 24);
  assert.doesNotMatch(JSON.stringify(result), /private response/);
});

test("fatal finalization failure still drains pending background operations", async () => {
  const gate = deferred(); let active = 0;
  await assert.rejects(replayEvaluation(fastScript(), {
    topic: async () => {}, utterance: async (_, item) => ({ id: item.id }), question: async () => ({}),
    background: async () => { active++; await gate.promise; active--; },
    minutes: async () => { gate.resolve(); throw new Error("finalization failed"); },
  }), /finalization failed/);
  assert.equal(active, 0);
});

test("grounding audit reports unknown and missing IDs but never treats them as semantic review", () => {
  const audit = groundingAudit({ narratives: { current_life_values: {
    currentThought: { text: "記録文", sourceUtteranceIds: ["known", "unknown"] }, background: { text: "根拠なし" },
  } } }, ["known"]);
  assert.equal(audit.sections, 2); assert.equal(audit.invalidReferences.length, 1); assert.equal(audit.missingReferences.length, 1);
  assert.equal(audit.referencesValid, false); assert.equal(audit.semanticFidelity, "unreviewed");
  assert.equal(groundingAudit(null, []).sections, 0);
});

test("quantiles do not invent zero for absent measurements", () => {
  assert.equal(quantile([], 0.5), null); assert.equal(quantile([null, undefined], 1), null);
  assert.equal(quantile([40, 10, 30, 20], 0.5), 25);
  assert.equal(quantile([40, 10, 30, 20], 0.95), 38.5);
});

const report = condition => ({ reportId: `report-${condition}`, condition, scriptFingerprint: scriptFingerprint(script), success: true,
  configuration: { model: "fixed-model", context: 8192 }, questions: [{ elapsedMs: 20 }, { elapsedMs: 40 }], finalizationMs: 100,
  inference: { configuredLimit: condition === "D" ? 2 : 1, effectiveLimit: 1 }, resources: { samples: [] } });

test("summary separates serial-degraded D trials and absent GPU measurements", () => {
  const summary = summarizeEvaluation([report("C"), report("D")]);
  assert.equal(summary.C.questionMedianMs, 30); assert.equal(summary.C.sampledPeakGpuMemoryMiB, null);
  assert.equal(summary.D.degradedToSerial, 1); assert.equal(summary.D.timingEligible, 0);
  assert.equal(summary.D.questionMedianMs, null); assert.equal(summary.D.daemonParallelismVerified, false);
  assert.equal(summary.A.trials, 0); assert.equal(summary.A.semanticQuality, "not_run");
});

test("different scripts or generation configurations cannot be combined into one comparison", () => {
  assert.throws(() => summarizeEvaluation([report("A"), { ...report("B"), scriptFingerprint: "changed" }]), /different_scripts/);
  assert.throws(() => summarizeEvaluation([report("A"), { ...report("B"), configuration: { model: "another" } }]), /different_model_settings/);
});

test("human review stays unreviewed until required judgements and reviewer metadata are supplied", () => {
  const data = report("A"), review = reviewTemplate(script, data);
  assert.equal(summarizeEvaluation([data], [review]).A.semanticQuality, "unreviewed");
  Object.assign(review, { reviewer: "reviewer-1", reviewedAt: "2026-12-20T00:00:00Z", questionsAppropriate: true, changedIntentionsPreserved: false });
  review.facts.forEach(fact => { fact.judgement = fact.id === "garden-update" ? "omitted" : "supported"; });
  const summary = summarizeEvaluation([data], [review]).A;
  assert.equal(summary.semanticQuality, "reviewed"); assert.equal(summary.manualReview.judgementCounts.omitted, 1);
  assert.equal(summary.manualReview.judgementCounts.supported, 5);
  assert.throws(() => summarizeEvaluation([data], [{ ...review, reportId: "different" }]), /mismatched_review/);
  assert.throws(() => summarizeEvaluation([data], [review, review]), /duplicate_review/);
});

test("GPU CSV parsing preserves per-device values and rejects unavailable measurements", () => {
  const rows = parseGpuSample("0, NVIDIA Test GPU, 12000, 24000, 95\n");
  assert.equal(rows[0].memoryUsedMiB, 12000); assert.equal(rows[0].utilizationPercent, 95);
  assert.throws(() => parseGpuSample("0, GPU, N/A, 24000, 50"));
  assert.deepEqual(parseGpuSample(""), []);
});

test("GPU collection failure is explicit and never becomes a fabricated zero measurement", async () => {
  const sampler = resourceSampler({ inferenceState: () => ({ active: 2 }), execute: async () => { throw Object.assign(new Error("private path"), { code: "ENOENT" }); } });
  await sampler.start(); const samples = await sampler.stop();
  assert.equal(samples.gpuAvailable, false); assert.deepEqual(samples.gpuErrorCodes, ["ENOENT"]);
  assert.equal(samples.observedPeakActive, 2); assert.ok(samples.samples.every(sample => sample.gpus.length === 0));
  assert.doesNotMatch(JSON.stringify(samples), /private path/);
});

test("argument validation rejects ambiguous, incomplete and unsupported invocations", () => {
  for (const args of [["--conditions", "E"], ["--trials", "0"], ["--trials", "2.5"], ["--sample-ms", "1"],
    ["--out"], ["--worker"], ["--condition", "A"], ["--trials", "1", "--trials", "2"], ["--unknown"]]) {
    assert.throws(() => parseEvaluationArgs(args));
  }
  assert.equal(parseEvaluationArgs(["--dry-run"]).dryRun, true);
});

test("dry run freezes the script without invoking models, then aggregates a completed human review", async t => {
  const directory = await mkdtemp(join(tmpdir(), "preacp-evaluation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const out = join(directory, "run");
  assert.equal(await evaluationMain(["--dry-run", "--out", out]), 0);
  const manifestPath = join(out, "manifest.json"), manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  assert.equal(manifest.status, "planned"); assert.equal(manifest.jobs.length, 4);
  assert.deepEqual(manifest.reports, []);
  const data = report("A"), review = reviewTemplate(script, data);
  Object.assign(review, { reviewer: "reviewer-1", reviewedAt: "2026-12-20T00:00:00Z", questionsAppropriate: true, changedIntentionsPreserved: true });
  review.facts.forEach(fact => { fact.judgement = "supported"; });
  await writeFile(join(out, "A-001.json"), JSON.stringify(data));
  await writeFile(join(out, "A-001.review.json"), JSON.stringify(review));
  manifest.reports = ["A-001.json"]; await writeFile(manifestPath, JSON.stringify(manifest));
  assert.equal(await evaluationMain(["--summarize", out]), 0);
  const summaryName = (await readdir(out)).find(name => name.startsWith("summary-reviewed-"));
  const summary = JSON.parse(await readFile(join(out, summaryName), "utf8"));
  assert.equal(summary.A.semanticQuality, "reviewed");
  await assert.rejects(evaluationMain(["--dry-run", "--out", out]), error => error.code === "EEXIST");
});

test("request timing separates outcomes and regeneration from individual attempts, including failures", () => {
  const q = (decision, times, elapsedMs) => ({ elapsedMs, result: { question_policy: { decision },
    evaluationAttempts: times.map(elapsedMs => ({ elapsedMs, modelCallStarted: true })) } });
  const summary = requestTimingSummary([{ success: false, finalizationMs: 90, questions: [
    q("next_question", [10], 20), q("next_question", [10, 30], 50), q("advance_topic", [12], 15),
    { error: "question_failed", elapsedMs: 60, result: { evaluationAttempts: [{ elapsedMs: 55, modelCallStarted: true }] } },
  ] }]);
  const cells = summary.byOutcomeAndRegeneration;
  assert.equal(cells.question.none.request.medianMs, 20);
  assert.equal(cells.question.with.request.medianMs, 50);
  assert.equal(cells.question.with.individualAttempt.medianMs, 20);
  assert.equal(cells.question.with.individualAttempt.p95Ms, 29);
  assert.deepEqual(cells.question.with.attemptCounts, [2]);
  assert.equal(cells.no_question.none.request.count, 1);
  assert.equal(cells.failure.none.request.medianMs, 60);
  assert.equal(summary.failedFinalization.medianMs, 90);
});

test("two preflight refusals count as attempts, not two generated model calls",()=>{
 const r=requestTimingSummary([{questions:[{elapsedMs:12,error:"question_failed",evaluationAttempts:[
  {elapsedMs:5,errorCode:"input_budget_exceeded",modelCallStarted:false},{elapsedMs:6,errorCode:"input_budget_exceeded",modelCallStarted:false}]}]}]);
 const cell=r.byOutcomeAndRegeneration.failure.none;
 assert.deepEqual(cell.attemptCounts,[2]);assert.deepEqual(cell.modelCallCounts,[0]);assert.equal(cell.individualAttempt.count,2);assert.equal(cell.individualModelCallAttempt.count,0);
 assert.equal(r.byOutcomeAndRegeneration.failure.with.request.count,0);
});
