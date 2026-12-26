import { createHash } from "node:crypto";

export const CONDITIONS = Object.freeze({
  A: { sharedContext: false, minutesMode: "single", concurrency: 1 },
  B: { sharedContext: false, minutesMode: "theme", concurrency: 1 },
  C: { sharedContext: true, minutesMode: "theme", concurrency: 1 },
  D: { sharedContext: true, minutesMode: "theme", concurrency: 2 },
});
export const TOPICS = ["current_life_values", "future_life_continuity", "selfhood", "care_support", "family_communication", "proxy_decision_support"];

export function validateEvaluationScript(script) {
  if (!script || script.synthetic !== true || typeof script.id !== "string" || !script.id.trim()
      || !Array.isArray(script.groups) || script.groups.length !== TOPICS.length) throw new Error("invalid_synthetic_script");
  const ids = new Set();
  for (const [index, group] of script.groups.entries()) {
    if (group.topicId !== TOPICS[index] || !Array.isArray(group.utterances) || !group.utterances.length) throw new Error("invalid_script_topic_order");
    let previousMs = -1, questionCount = 0;
    for (const utterance of group.utterances) {
      if (!utterance || typeof utterance.id !== "string" || !utterance.id.trim() || ids.has(utterance.id)
          || !["elder", "caregiver"].includes(utterance.speaker) || typeof utterance.text !== "string" || !utterance.text.trim()
          || !Number.isSafeInteger(utterance.atMs) || utterance.atMs < previousMs || utterance.atMs > 600000
          || (utterance.requestQuestion !== undefined && typeof utterance.requestQuestion !== "boolean")) throw new Error("invalid_script_utterance");
      ids.add(utterance.id); previousMs = utterance.atMs;
      if (utterance.requestQuestion) questionCount++;
    }
    if (questionCount !== 1) throw new Error("script_requires_one_question_per_topic");
  }
  if (!Array.isArray(script.expectedFacts) || !script.expectedFacts.length) throw new Error("missing_review_reference");
  const factIds = new Set();
  for (const fact of script.expectedFacts) {
    if (!fact || typeof fact.id !== "string" || !fact.id.trim() || factIds.has(fact.id)
      || typeof fact.description !== "string" || !fact.description.trim()
      || !Array.isArray(fact.sourceStepIds) || !fact.sourceStepIds.length || fact.sourceStepIds.some(id => !ids.has(id))
      || !Array.isArray(fact.themes) || !fact.themes.length || fact.themes.some(id => !TOPICS.includes(id))) throw new Error("invalid_review_reference");
    factIds.add(fact.id);
  }
  return script;
}

export function scriptFingerprint(script) {
  return createHash("sha256").update(JSON.stringify(script)).digest("hex");
}

export function evaluationPlan({ script, trials = 1, conditions = Object.keys(CONDITIONS) }) {
  validateEvaluationScript(script);
  if (!Number.isSafeInteger(trials) || trials < 1 || trials > 100 || !Array.isArray(conditions) || !conditions.length
      || new Set(conditions).size !== conditions.length || conditions.some(id => !Object.hasOwn(CONDITIONS, id))) throw new Error("invalid_evaluation_plan");
  const jobs = [];
  for (let trial = 1; trial <= trials; trial++) {
    const order = [...conditions.slice((trial - 1) % conditions.length), ...conditions.slice(0, (trial - 1) % conditions.length)];
    order.forEach(condition => jobs.push({ condition, trial, settings: CONDITIONS[condition] }));
  }
  return { schemaVersion: 1, status: "planned", scriptId: script.id, scriptFingerprint: scriptFingerprint(script),
    trials, jobs, timing: "fixed offsets within each topic; wait for that topic's question before advancing",
    measurement: "application services; excludes browser, HTTP transport, ASR and TTS", semanticQuality: "requires_human_review" };
}

// Dependencies are real services in the CLI and controlled asynchronous adapters in tests.
export async function replayEvaluation(script, adapter, { now = () => performance.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  validateEvaluationScript(script);
  const transcript = [], questions = [], backgroundErrors = [], pending = new Set(), asking = new Set();
  function launch(work) {
    const task = Promise.resolve().then(work).catch(() => { backgroundErrors.push("background_operation_failed"); })
      .finally(() => pending.delete(task));
    pending.add(task);
  }
  const replayStarted = now();
  try {
    for (const group of script.groups) {
      await adapter.topic(group.topicId);
      const started = now(); let question;
      for (const utterance of group.utterances) {
        const remaining = started + utterance.atMs - now();
        if (remaining > 0) await sleep(remaining);
        const actualAtMs = now() - started;
        const stored = await adapter.utterance(group.topicId, utterance);
        transcript.push({ stepId: utterance.id, utteranceId: stored.id, topicId: group.topicId,
          scheduledAtMs: utterance.atMs, actualAtMs, latenessMs: Math.max(0, actualAtMs - utterance.atMs) });
        launch(() => adapter.background(group.topicId, "utterance"));
        if (utterance.requestQuestion) {
          const requestedAt = now();
          let requested;
          try { requested = Promise.resolve(adapter.question(group.topicId)); }
          catch (error) { requested = Promise.reject(error); }
          question = requested.then(result => {
            questions.push({ topicId: group.topicId, elapsedMs: now() - requestedAt, result });
            launch(() => adapter.background(group.topicId, "question"));
          }, error => { questions.push({ topicId: group.topicId, elapsedMs: now() - requestedAt, error: "question_failed",
            evaluationAttempts: Array.isArray(error?.evaluationAttempts) ? error.evaluationAttempts : [] }); })
            .finally(() => asking.delete(question));
          asking.add(question);
        }
      }
      await question;
    }
    const finalizationStarted = now();
    const minutes = await adapter.minutes();
    const finalizationMs = now() - finalizationStarted;
    return { transcript, questions, backgroundErrors, minutes, finalizationMs, totalMs: now() - replayStarted };
  } finally {
    if (asking.size) await Promise.all([...asking]);
    while (pending.size) await Promise.all([...pending]);
  }
}

export function groundingAudit(minutes, utteranceIds) {
  const known = new Set(utteranceIds), invalidReferences = [], missingReferences = [];
  let sections = 0;
  function walk(value, path) {
    if (!value || typeof value !== "object") return;
    if (typeof value.text === "string" && value.text.trim()) {
      sections++;
      if (!Array.isArray(value.sourceUtteranceIds) || !value.sourceUtteranceIds.length) missingReferences.push(path);
      else for (const id of value.sourceUtteranceIds) if (!known.has(id)) invalidReferences.push({ path, utteranceId: id });
    }
    for (const [key, child] of Object.entries(value)) walk(child, `${path}.${key}`);
  }
  walk({ narratives: minutes?.narratives, overall_summary: minutes?.overall_summary }, "minutes");
  return { sections, invalidReferences, missingReferences, referencesValid: invalidReferences.length === 0 && missingReferences.length === 0,
    semanticFidelity: "unreviewed", note: "Valid IDs do not establish that their statements support the generated text." };
}

export function reviewTemplate(script, report) {
  return { schemaVersion: 1, reportId: report.reportId, scriptFingerprint: report.scriptFingerprint, reviewer: null, reviewedAt: null,
    facts: script.expectedFacts.map(fact => ({ ...fact, judgement: "unreviewed", notes: "" })),
    unsupportedStatements: [], speakerAttributionErrors: [], questionsAppropriate: null,
    changedIntentionsPreserved: null, notes: "" };
}

export function quantile(values, p) {
  const sorted = values.filter(value => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = (sorted.length - 1) * p, low = Math.floor(index), high = Math.ceil(index);
  return sorted[low] + (sorted[high] - sorted[low]) * (index - low);
}

export function requestTimingSummary(reports) {
  const stats = values => ({ count: values.length, medianMs: quantile(values, 0.5), p95Ms: quantile(values, 0.95) });
  const cells = Object.fromEntries(["question", "no_question", "failure", "unknown"].map(outcome => [outcome,
    Object.fromEntries(["none", "with", "unknown"].map(regeneration => [regeneration, { requestTimes: [], attemptTimes: [], modelCallTimes: [], attemptCounts: [], modelCallCounts: [] }]))]));
  for (const report of reports) for (const question of report.questions ?? []) {
    const policy = question.result?.question_policy, attempts = question.evaluationAttempts ?? question.result?.evaluationAttempts;
    const count = Array.isArray(attempts) ? attempts.length : policy?.llm_call_count;
    const started = (attempts ?? []).map(attempt => typeof attempt.modelCallStarted === "boolean" ? attempt.modelCallStarted
      : attempt.outcome === "received" ? true : ["input_budget_exceeded", "tokenizer_unavailable", "invalid_config", "queue_full"].includes(attempt.errorCode) ? false : null);
    const modelCalls = Array.isArray(attempts) && started.every(value => value !== null)
      ? started.filter(Boolean).length : policy?.llm_call_count;
    const outcome = question.error ? "failure" : policy?.decision === "advance_topic" ? "no_question"
      : ["next_question", "opening_question", "supportive_question"].includes(policy?.decision) ? "question" : "unknown";
    const regeneration = Number.isInteger(modelCalls) ? modelCalls > 1 ? "with" : "none" : "unknown";
    const cell = cells[outcome][regeneration];
    if (Number.isFinite(question.elapsedMs)) cell.requestTimes.push(question.elapsedMs);
    if (Number.isInteger(count)) cell.attemptCounts.push(count);
    if (Number.isInteger(modelCalls)) cell.modelCallCounts.push(modelCalls);
    for (const [index, attempt] of (attempts ?? []).entries()) if (Number.isFinite(attempt.elapsedMs)) {
      cell.attemptTimes.push(attempt.elapsedMs);
      if (started[index] === true) cell.modelCallTimes.push(attempt.elapsedMs);
    }
  }
  return { unit: "milliseconds", scope: "all trials including failed and serial-degraded trials; request includes regeneration and waiting",
    byOutcomeAndRegeneration: Object.fromEntries(Object.entries(cells).map(([outcome, groups]) => [outcome,
      Object.fromEntries(Object.entries(groups).map(([regeneration, cell]) => [regeneration, {
        request: stats(cell.requestTimes), individualAttempt: stats(cell.attemptTimes), individualModelCallAttempt: stats(cell.modelCallTimes), attemptCounts: cell.attemptCounts, modelCallCounts: cell.modelCallCounts,
      }]))])),
    failedFinalization: stats(reports.filter(report => !report.success).map(report => report.finalizationMs).filter(Number.isFinite)),
    finalizationAttempts: stats(reports.flatMap(report => report.finalizationAttempts ?? []).map(attempt => attempt.elapsedMs).filter(Number.isFinite)),
  };
}

export function summarizeEvaluation(reports, reviews = []) {
  if (new Set(reports.filter(report => report.codeFingerprint).map(report => report.codeFingerprint)).size > 1) throw new Error("cannot_compare_different_source_snapshots");
  const fingerprints = new Set(reports.map(report => report.scriptFingerprint));
  if (fingerprints.size > 1) throw new Error("cannot_compare_different_scripts");
  const configurations = new Set(reports.filter(report => report.configuration).map(report => JSON.stringify(report.configuration)));
  if (configurations.size > 1) throw new Error("cannot_compare_different_model_settings");
  if (new Set(reports.filter(report => report.commit).map(report => report.commit)).size > 1) throw new Error("cannot_compare_different_commits");
  if (new Set(reviews.map(review => review.reportId)).size !== reviews.length) throw new Error("duplicate_review");
  for (const review of reviews) {
    const report = reports.find(report => report.reportId === review.reportId);
    if (!report || report.scriptFingerprint !== review.scriptFingerprint || !Array.isArray(review.facts) || !review.facts.length
      || new Set(review.facts.map(fact => fact.id)).size !== review.facts.length
      || !Array.isArray(review.unsupportedStatements) || !Array.isArray(review.speakerAttributionErrors)
      || review.facts.some(fact => !["supported", "omitted", "contradicted", "unclear", "unreviewed"].includes(fact.judgement))) throw new Error("invalid_or_mismatched_review");
  }
  return Object.fromEntries(Object.keys(CONDITIONS).map(condition => {
    const all = reports.filter(report => report.condition === condition);
    const successful = all.filter(report => report.success === true);
    const eligible = successful.filter(report => !(condition === "D" && report.inference?.effectiveLimit === 1));
    const questionTimes = eligible.flatMap(report => (report.questions ?? []).filter(question => !question.error).map(question => question.elapsedMs));
    const relevantReviews = reviews.filter(review => all.some(report => report.reportId === review.reportId));
    const reviewedTrials = relevantReviews.filter(review => typeof review.reviewer === "string" && review.reviewer.trim()
      && typeof review.reviewedAt === "string" && !Number.isNaN(Date.parse(review.reviewedAt))
      && review.facts.length > 0 && review.facts.every(fact => fact.judgement !== "unreviewed")
      && typeof review.questionsAppropriate === "boolean" && typeof review.changedIntentionsPreserved === "boolean").length;
    return [condition, { trials: all.length, successful: successful.length,
      timingEligible: eligible.length,
      degradedToSerial: all.filter(report => report.inference?.configuredLimit === 2 && report.inference?.effectiveLimit === 1).length,
      requestTimings: requestTimingSummary(all),
      totalQuestionRequestMedianMs: quantile(questionTimes, 0.5),
      totalQuestionRequestP95Ms: quantile(questionTimes, 0.95),
      // Legacy aliases: these include no-question outcomes and regeneration, not generation-only latency.
      questionMedianMs: quantile(questionTimes, 0.5), questionP95Ms: quantile(questionTimes, 0.95),
      finalizationMedianMs: quantile(eligible.map(report => report.finalizationMs), 0.5),
      sampledPeakGpuMemoryMiB: quantile(all.flatMap(report => report.resources?.samples?.flatMap(sample => sample.gpus?.map(gpu => gpu.memoryUsedMiB) ?? []) ?? []), 1),
      sampledPeakTotalGpuMemoryMiB: quantile(all.flatMap(report => report.resources?.samples
        ?.filter(sample => sample.gpus?.length).map(sample => sample.gpus.reduce((sum, gpu) => sum + gpu.memoryUsedMiB, 0)) ?? []), 1),
      maxPendingUtterancesAtQuestion: quantile(successful.flatMap(report => (report.questions ?? [])
        .map(question => question.result?.question_policy?.shared_pending_utterance_ids?.length)), 1),
      maxInputTokensPerCall: quantile(all.flatMap(report => (report.llmEvents ?? []).map(event => event.inputTokens)), 1),
      semanticQuality: !all.length ? "not_run" : reviewedTrials === all.length ? "reviewed" : reviewedTrials ? "partially_reviewed" : "unreviewed",
      manualReview: { reviewedTrials, reviewSheetsAvailable: relevantReviews.length,
        questionsAppropriateTrials: relevantReviews.filter(review => review.questionsAppropriate === true).length,
        questionsInappropriateTrials: relevantReviews.filter(review => review.questionsAppropriate === false).length,
        changedIntentionsPreservedTrials: relevantReviews.filter(review => review.changedIntentionsPreserved === true).length,
        changedIntentionsLostTrials: relevantReviews.filter(review => review.changedIntentionsPreserved === false).length,
        unsupportedStatementsReported: relevantReviews.reduce((sum, review) => sum + review.unsupportedStatements.length, 0),
        speakerAttributionErrorsReported: relevantReviews.reduce((sum, review) => sum + review.speakerAttributionErrors.length, 0),
        judgementCounts: Object.fromEntries(["supported", "omitted", "contradicted", "unclear", "unreviewed"]
        .map(judgement => [judgement, relevantReviews.flatMap(review => review.facts).filter(fact => fact.judgement === judgement).length])) },
      daemonParallelismVerified: false }];
  }));
}
