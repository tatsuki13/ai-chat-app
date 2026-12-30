import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import ts from "typescript";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { componentFunctions } from "./test-helpers/component-functions.mjs";

process.env.OPENAI_API_KEY = "test-key-no-network";
const baseLoad = tsLoader();
const {languageOrJapanese}=baseLoad("lib/i18n/language.ts"), {topicPresentation}=baseLoad("lib/i18n/dictionary.ts");
const acp = baseLoad("lib/acp-mvp.ts");
const policy = baseLoad("lib/ai/question-policy.ts");
const topic = acp.DISCUSSION_TOPICS[0];
const utterance = (text = "毎朝、庭の花を見るのが楽しみです。", id = "u1", speaker = "elder", at = "2026-10-01T00:01:00.000Z") => ({ id, speaker, text, topic_id: topic.id, created_at: at });
function context({ empty = false, incomplete = false, count = 0, utterances = [utterance()], history = [] } = {}) {
  const states = acp.createEmptySubSlotStates().map((item) => incomplete ? item : ({ ...item, completion: "complete", responseState: "answered", evidenceUtteranceIds: ["u1"], depth: "elaborated", canAskAgain: false, isDeferred: false }));
  return { sessionId: "session-test", currentTopic: topic.id,
    utterances: empty ? [] : utterances, utterancesToClassify: empty ? [] : utterances,
    subSlotStates: states, slotStates: acp.createEmptySlotStates(), currentTopicQuestionCount: count, aiQuestionHistory: history };
}
function action(overrides = {}) {
  return { type: "ask_question", current_topic_id: topic.id, selected_slot_id: null,
    question_type: "values", source_type: "utterance", evidence_utterance_ids: ["u1"],
    support_for_utterance_id: null, transition_phrase: "", question: "花を見る時間のどのようなところが好きですか？",
    decision_reason: "question_generated", model_reported_reason: "本人が語った花を見る経験の背景を尋ねるため。", ...overrides };
}
function fixture(responder = () => action(), extraMocks = {}) {
  const requests = [];
  const mocks = { "lib/ai/client.ts": {
    getDialogueOpenAIModel: () => "mock-model", getMinutesOpenAIModel: () => "mock-model", getDefaultOpenAITimeoutMs: () => 1000,
    createOpenAIClient: (options) => ({ chat: { completions: { create: async (request) => {
      if (options.maxRetries !== undefined) assert.equal(options.maxRetries, 0);
      const payload = JSON.parse(request.messages[1].content);
      requests.push({ payload, system: request.messages[0].content });
      const response = await responder(payload, requests.length);
      return { choices: [{ message: { content: typeof response === "string" ? response : (response?.slot_updates || response?.next_action) ? JSON.stringify(response) : JSON.stringify({ slot_updates: [], unmatchedUtteranceIds: payload.unprocessed_utterances.map((item) => item.id), next_action: response }) } }] };
    } } } }),
  }, ...extraMocks };
  const load = tsLoader(mocks);
  return { load, requests, generate: load("lib/llm.ts").updateSlotsAndGenerateNextQuestionAction };
}

test("slotless grounded questions work with zero candidate slots and preserve all classification definitions", async () => {
  const f = fixture();
  const result = await f.generate(context());
  assert.equal(result.nextQuestion.policy.selected_slot_id, null);
  assert.equal(result.nextQuestion.policy.question_type, "values");
  assert.equal(result.nextQuestion.policy.llm_call_count, 1);
  assert.equal(f.requests[0].payload.candidate_slots.length, 0);
  assert.equal(f.requests[0].payload.sub_slot_definitions.length, topic.aspects.length);
  assert.equal(f.requests[0].payload.opening_question, topic.openingQuestion);
  assert.deepEqual(result.debug.classifiedUtteranceIds, ["u1"]);
});

test("question-only generation reads shared memory and pending speech without waiting or changing saved states", async () => {
  const pending = utterance("花を見る時間は減らして別の楽しみを探したいです。", "u2");
  const f = fixture(() => action({ evidence_utterance_ids: ["u2"], question: "これからの楽しみとして、どのようなことを大切にしたいですか？" }));
  const ctx = context({ utterances: [utterance(), pending] });
  const originalStates = structuredClone(ctx.subSlotStates);
  ctx.sharedDialogue = { version: { id: "memory-v7", revision: 7, sourceFingerprint: "test", processedThroughUtteranceId: "u1" },
    sourceChanged: false, information: [], history: [], pendingUtterances: [pending] };
  const result = await f.load("lib/llm.ts").generateNextQuestionAction(ctx);
  assert.deepEqual(f.requests[0].payload.unprocessed_utterances.map(item => item.id), ["u2"]);
  assert.equal(f.requests[0].payload.shared_dialogue.version.revision, 7);
  assert.equal(result.nextQuestion.policy.shared_context_id, "memory-v7");
  assert.deepEqual(result.nextQuestion.policy.shared_pending_utterance_ids, ["u2"]);
  assert.deepEqual(result.subSlotStates, originalStates);
  assert.deepEqual(result.debug.classifiedUtteranceIds, []);
});

test("older shared evidence remains usable beyond the recent-utterance window", async () => {
  const root = utterance("庭の手入れは気持ちが落ち着きます。", "old-root");
  const ctx = context({ incomplete: true, utterances: [root, ...Array.from({ length: 24 }, (_, i) => utterance(`日常の発話${i}`, `recent-${i}`))] });
  const source = { id: root.id, ordinal: 0, text: root.text, speaker: root.speaker, topicId: topic.id,
    topicIndex: 0, startMs: null, endMs: null, createdAt: root.created_at, updatedAt: root.created_at };
  const item = { id: "info", informationId: "logical-info", revision: 1, content: "庭仕事を大切にしている。",
    subjectSpeaker: "elder", relationType: "initial", previousRevisionId: null, sourceRevision: 1, sourceStale: false,
    slotAssignments: [{ mainSlotId: topic.id, subSlotId: topic.aspects[0].id }],
    evidencePairs: [{ contextUtteranceIds: [], evidenceUtteranceIds: [root.id], startUtteranceId: root.id, endUtteranceId: root.id,
      context: [], evidence: [source], dialogue: [source] }] };
  ctx.sharedDialogue = { version: { id: "memory", revision: 1, sourceFingerprint: "test", processedThroughUtteranceId: "recent-23" },
    sourceChanged: false, information: [item], history: [item], pendingUtterances: [] };
  const f = fixture(() => action({ evidence_utterance_ids: [root.id], question: "庭を手入れする時間のどのようなところを大切にしていますか？" }));
  const result = await f.load("lib/llm.ts").generateNextQuestionAction(ctx);
  assert.equal(result.nextQuestion.policy.decision, "next_question");
  assert.ok(!f.requests[0].payload.current_topic_context.some(item => item.id === root.id));
  assert.ok(!f.requests[0].payload.recent_context.some(item => item.id === root.id));
});

test("shared information does not bypass the existing question-count cap", async () => {
  const f = fixture(); const ctx = context({ count: 2 });
  ctx.sharedDialogue = { version: null, sourceChanged: false, information: [], history: [], pendingUtterances: ctx.utterances };
  const result = await f.load("lib/llm.ts").generateNextQuestionAction(ctx);
  assert.equal(result.nextQuestion.policy.decision_reason, "question_limit_reached");
  assert.equal(f.requests.length, 0);
});

test("shortlist is deterministic, at most two, without changing the full-pool three-question condition", async () => {
  const f = fixture();
  const first = await f.generate(context({ incomplete: true, count: 2 }));
  const second = await f.generate(context({ incomplete: true, count: 2 }));
  assert.equal(first.nextQuestion.policy.question_limit, 3);
  assert.ok(f.requests[0].payload.candidate_slots.length <= 2);
  assert.deepEqual(f.requests[0].payload.candidate_slots, f.requests[1].payload.candidate_slots);
  assert.equal(first.nextQuestion.policy.decision, "next_question");
  assert.equal(second.nextQuestion.policy.decision, "next_question");
});

test("normal two / conditional three cap is enforced before LLM and does not classify pending utterances", async () => {
  const f = fixture();
  for (const [incomplete, count, limit] of [[false, 2, 2], [true, 3, 3]]) {
    const result = await f.generate(context({ incomplete, count }));
    assert.equal(result.nextQuestion.policy.decision_reason, "question_limit_reached");
    assert.equal(result.nextQuestion.policy.question_limit, limit);
    assert.equal(result.nextQuestion.policy.llm_call_count, 0);
    assert.deepEqual(result.debug.classifiedUtteranceIds, []);
  }
  assert.equal(f.requests.length, 0);
});

test("no current-theme speech returns an opening reminder, not advance/error, without an LLM call", async () => {
  const f = fixture();
  const result = await f.generate(context({ utterances: [{ ...utterance(), topic_id: "selfhood" }] }));
  assert.equal(result.nextQuestion.policy.decision, "opening_question");
  assert.equal(result.nextQuestion.no_relevant_followup, false);
  assert.deepEqual(result.debug.classifiedUtteranceIds, []);
  assert.equal(f.requests.length, 0);
});

test("opening and literal repeated questions are rejected; retry can legitimately decline to ask", async () => {
  for (const repeated of [topic.openingQuestion, "散歩のどのようなところが好きですか？"]) {
    const f = fixture((payload, attempt) => attempt === 1 ? action({ question: repeated }) : action({ type: "advance_topic", question: null, decision_reason: "no_useful_question" }));
    const result = await f.generate(context({ history: [{ content: repeated, topicId: topic.id }] }));
    assert.equal(result.nextQuestion.policy.decision, "advance_topic");
    assert.deepEqual(result.nextQuestion.policy.validation_failures, ["repeated_question"]);
    assert.equal(f.requests.length, 2);
  }
});

test("combined prompt supplies semantic duplicate example, real history and evidence rather than relying on text equality", async () => {
  const f = fixture();
  await f.generate(context({ history: [{ content: "散歩のどのようなところが好きですか？", topicId: topic.id }] }));
  assert.match(f.requests[0].system, /意味が同じ質問/);
  assert.match(f.requests[0].system, /散歩を楽しみにする理由/);
  assert.equal(f.requests[0].payload.previous_ai_questions.length, 1);
  assert.ok(f.requests[0].payload.evidence_memory.length > 0);
});

test("different wording on the same evidence and question purpose is rejected without a separate semantic call", async () => {
  const f = fixture((payload, attempt) => attempt === 1
    ? action({ question: "花を見ることを楽しみにしている理由は何ですか？" })
    : action({ type: "advance_topic", question: null, decision_reason: "no_useful_question" }));
  const result = await f.generate(context({ history: [{
    content: "花を見る時間のどのようなところが好きですか？", topicId: topic.id,
    questionType: "values", evidenceUtteranceIds: ["u1"], targetSubSlotId: null,
  }] }));
  assert.equal(result.nextQuestion.policy.decision, "advance_topic");
  assert.deepEqual(result.nextQuestion.policy.validation_failures, ["repeated_question_subject"]);
});

test("a legitimate advance_topic is accepted even while candidate slots remain", async () => {
  const f = fixture(() => action({ type: "advance_topic", question: null, decision_reason: "no_useful_question" }));
  const result = await f.generate(context({ incomplete: true }));
  assert.ok(f.requests[0].payload.candidate_slots.length > 0);
  assert.equal(result.nextQuestion.policy.decision_reason, "no_useful_question");
  assert.equal(f.requests.length, 1);
});

test("selected slot must belong to the supplied shortlist, but either candidate may be selected", async () => {
  const f = fixture((payload) => action({ selected_slot_id: payload.candidate_slots.at(-1).subSlotId, source_type: "both" }));
  const result = await f.generate(context({ incomplete: true }));
  assert.equal(result.nextQuestion.policy.selected_slot_id.slot_id, f.requests[0].payload.candidate_slots.at(-1).subSlotId);
  const bad = fixture(() => action({ selected_slot_id: "invented", source_type: "both" }));
  await assert.rejects(bad.generate(context()), /ai_question_generation_failed/);
});

test("refusal and hold evidence cannot be used to pursue a slotless question", async () => {
  for (const text of ["そのことは話したくありません。", "今はまだ決められません。 "]) {
    const f = fixture();
    await assert.rejects(f.generate(context({ utterances: [utterance(text)] })), (error) => error.policy.validation_failures.every((item) => item === "protected_evidence"));
  }
});

test("difficulty permits one experience support; a repeated difficulty on the same subject cannot be pursued", async () => {
  const difficulty = utterance("考えたことがないので、わからないです。", "d1");
  const f = fixture(() => action({ question_type: "experience", evidence_utterance_ids: ["d1"], support_for_utterance_id: "d1", question: "普段、ご自宅ではどのように過ごしていますか？" }));
  const c = context({ utterances: [difficulty] });
  const result = await f.generate(c);
  const trace = result.nextQuestion.policy;
  assert.equal(trace.support_for_utterance_id, "d1");
  const history = [{ content: result.nextQuestion.question, topicId: topic.id, generatedAt: "2026-10-01T00:01:30.000Z", supportKey: trace.support_key, supportForUtteranceId: "d1", evidenceUtteranceIds: ["d1"] }];
  const again = fixture(() => action({ question_type: "experience", evidence_utterance_ids: ["d2"], support_for_utterance_id: "d2", question: "昨日は何をして過ごしましたか？" }));
  await assert.rejects(again.generate(context({ count: 1, utterances: [difficulty, utterance("やっぱり思いつかないです。", "d2", "elder", "2026-10-01T00:02:00.000Z")], history })), /ai_question_generation_failed/);
  const guard = policy.buildDialogueGuards([difficulty], history, topic.id);
  assert.equal(guard.difficulties[0].supported, true);
});

test("question grounding rejects foreign IDs, wrong topic and unknown original speakers", async () => {
  for (const overrides of [{ evidence_utterance_ids: ["foreign-session-id"] }, { current_topic_id: "selfhood" }]) {
    const f = fixture(() => action(overrides));
    await assert.rejects(f.generate(context()), /ai_question_generation_failed/);
  }
  const f = fixture();
  const result = await f.generate(context({ utterances: [{ ...utterance(), original_speaker: "unknown" }] }));
  assert.equal(result.nextQuestion.policy.decision, "opening_question");
});

test("API failure and invalid JSON remain technical errors with actual call counts and no generated fallback", async () => {
  for (const responder of [() => { throw new Error("mock API unavailable"); }, () => "invalid JSON"]) {
    const f = fixture(responder);
    await assert.rejects(f.generate(context()), (error) => {
      assert.equal(error.policy.decision, "error");
      assert.equal(error.policy.decision_reason, "technical_error");
      assert.equal(error.policy.llm_call_count, 2);
      return true;
    });
  }
});

test("cursor advances through classified prefix only; unclassified utterances remain for transition/minutes updates", () => {
  const pending = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(policy.classifiedPrefix(pending, []), []);
  assert.deepEqual(policy.classifiedPrefix(pending, ["b", "c"]), []);
  assert.deepEqual(policy.classifiedPrefix(pending, ["a", "c"]), [{ id: "a" }]);
  assert.deepEqual(policy.classifiedPrefix(pending, ["a", "b", "c"]), pending);
});

test("first-stage strings and slot definitions remain unchanged", () => {
  const original = execFileSync("git", ["show", "HEAD:lib/acp-mvp.ts"], { encoding: "utf8" });
  const now = readFileSync("lib/acp-mvp.ts", "utf8");
  const definitions = (text) => text.slice(text.indexOf("const TOPIC_PRESENTATIONS"), text.indexOf("export const OPTIONAL_RESEARCH_THEMES"));
  assert.equal(definitions(now), definitions(original));
  const page = readFileSync("app/session/page.tsx", "utf8");

});

test("final-theme approval opens confirmation; only the explicit end-confirmation action completes the session", async () => {
  const source = ts.createSourceFile("page.tsx", readFileSync("app/session/page.tsx", "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let declaration;
  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "acceptTransitionProposal") declaration = node.getText(source);
    ts.forEachChild(node, visit);
  }
  visit(source);
  const js = ts.transpileModule(declaration, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const run = new Function("state", `
    const session = {id:'s'}, busyAction = null, completionState = 'active', isLastTopic = true;
    const currentTopic = {id:'t'}, nextTopic = null, currentTopicIndex = 5;
    const transitionProposal = state.proposal;
    const primeRealtimeSpeech = () => {};
    const setTransitionProposal = value => {state.proposal=value};
    const showEndConfirmation = () => {state.confirmations++;state.proposal={reason:'ready_to_end'}};
    const completeSession = async () => {state.completions++};
    ${js}
    return acceptTransitionProposal();`);
  const state = { proposal: { reason: "base_time_elapsed" }, confirmations: 0, completions: 0 };
  await run(state);
  assert.equal(state.confirmations, 1);
  assert.equal(state.completions, 0);
  await run(state);
  assert.equal(state.completions, 1);
});

function serviceFixture(responder = () => action(), { count = 0, empty = false } = {}) {
  const c = context({ empty });
  const events = new Map();
  const logs = Array.from({ length: count }, (_, index) => ({
    content: `過去の質問${index}`, topicId: topic.id, generatedAt: new Date("2026-09-01"),
    metadata: { question: `過去の質問${index}` }, type: "NEXT_QUESTION",
  }));
  let state = {
    sessionId: "session-test", topicId: topic.id, participantCode: "test", slotRevision: 0,
    lastProcessedUtteranceId: null, lastProcessedAt: null, processingStatus: "idle",
    processingStartedAt: null, processingFinishedAt: null, lastError: null, retryCount: 0,
  };
  const merge = (target, data) => {
    for (const [key, value] of Object.entries(data)) {
      if (value === undefined) continue;
      target[key] = value && typeof value === "object" && "increment" in value ? (target[key] ?? 0) + value.increment : value;
    }
    return target;
  };
  const prisma = {
    $executeRaw: async () => 1,
    $transaction: async (fn) => fn(prisma),
    aIActionEvent: {
      findUnique: async ({ where }) => events.get(where.id) ?? null,
      findFirst: async () => null,
      create: async ({ data }) => { const row = { ...data, createdAt: new Date() }; events.set(data.id, row); return row; },
      update: async ({ where, data }) => merge(events.get(where.id), data),
    },
    aIInterventionLog: {
      findMany: async () => logs.filter((item) => item.type === "NEXT_QUESTION").slice(-8).reverse(),
      create: async ({ data }) => { logs.push(data); return data; },
    },
    slotProcessingState: {
      findUnique: async () => state,
      upsert: async () => state,
      updateMany: async ({ data }) => {
        if (data.processingStatus === "updating_slots" && state.processingStatus === "updating_slots") return { count: 0 };
        merge(state, data); return { count: 1 };
      },
      update: async ({ data }) => merge(state, data),
    },
    aIProcessingState: { upsert: async ({ create }) => ({ ...state, ...create }) },
  };
  const store = {
    getSessionContext: async () => ({ ...c, session: { id: "session-test", participantCode: "test" } }),
    getUnprocessedSlotUtterances: (items, id) => id ? items.slice(items.findIndex((item) => item.id === id) + 1) : items,
    getChangedSlotStates: () => [], getChangedSubSlotStates: () => [],
    saveSlotStates: async () => {}, saveSubSlotStates: async () => {},
  };
  const f = fixture(responder, { "lib/prisma.ts": { prisma }, "lib/acp-store.ts": store });
  return { ...f, events, logs, state, context: c, service: f.load("lib/server/ai-question.ts").generateAiQuestionForTopic,
    slots: f.load("lib/server/slot-processing.ts") };
}

test("service preserves initial and final research metadata and same-request replay does not save/generate twice", async () => {
  const f = serviceFixture();
  const request = { requestId: "request-1", sessionId: "session-test", currentTopicId: topic.id };
  const first = await f.service(request);
  const second = await f.service(request);
  assert.equal(first.suggestion.question, second.suggestion.question);
  assert.equal(second.idempotent_replay, true);
  assert.equal(f.requests.length, 1);
  assert.equal(f.logs.length, 1);
  const row = f.events.get("request-1");
  for (const key of ["question_type", "decision", "decision_reason", "source_type", "candidate_slot_ids", "selected_slot_id", "evidence_utterance_ids", "model_reported_reason", "policy_version", "llm_call_count", "result_source", "requestedAt", "processingStartedAt", "slotRevisionAtRequest"]) {
    assert.ok(key in row.metadata, `missing ${key}`);
  }
  assert.equal(row.policyVersion, policy.QUESTION_POLICY_VERSION);
  assert.equal(row.metadata.llm_call_count, 1);
  assert.equal(row.metadata.selected_slot_id, null);
  assert.equal(f.state.lastProcessedUtteranceId, null);
  assert.equal(first.slot_update_outcome, "deferred");
});

test("names survive question input, generation, persisted logs and the display response", async () => {
  const question = "田中さんと佐藤さんと過ごす時間のどのようなところを大切にしていますか？";
  const f = serviceFixture(() => action({ question }));
  f.context.utterances[0].text = "田中さんと佐藤さんと庭の花を見る時間が楽しみです。";
  const request = { requestId: "raw-names", sessionId: "session-test", currentTopicId: topic.id };
  const result = await f.service(request);
  assert.equal(result.suggestion.content, question);
  assert.equal(result.suggestion.question, question);
  assert.ok(JSON.stringify(f.requests[0].payload).includes(f.context.utterances[0].text));
  assert.equal(f.logs[0].content, question);
  assert.equal(f.logs[0].metadata.question, question);
  assert.equal(f.events.get(request.requestId).metadata.result.suggestion.content, question);
  assert.doesNotMatch(JSON.stringify(f.requests[0].payload), /\[氏名\]/);
});

test("service logs advance and opening separately, keeps cap-skipped utterances unprocessed for later classification", async () => {
  const f = serviceFixture(undefined, { count: 2 });
  const response = await f.service({ requestId: "cap", sessionId: "session-test", currentTopicId: topic.id });
  assert.equal(response.transition_proposal.action, "advance_topic");
  assert.equal(f.events.get("cap").metadata.decision_reason, "question_limit_reached");
  assert.equal(f.events.get("cap").metadata.llm_call_count, 0);
  assert.equal(f.state.lastProcessedUtteranceId, null);
  assert.deepEqual(f.events.get("cap").metadata.processedUtteranceIds, []);
  assert.equal(f.requests.length, 0);
  const empty = serviceFixture(undefined, { empty: true });
  const reminder = await empty.service({ requestId: "empty", sessionId: "session-test", currentTopicId: topic.id });
  assert.equal(reminder.question_policy.decision, "opening_question");
  assert.equal(reminder.opening_question.question, topic.openingQuestion);
  assert.equal(reminder.transition_proposal, null);
  assert.equal(empty.logs.length, 0);
});

test("additional question logs contain only the question even when the model supplies a preface", async () => {
  const f = serviceFixture(() => action({ transition_phrase: "庭の花を見るのが楽しみなのですね。" }));
  const result = await f.service({ requestId: "question-only", sessionId: "session-test", currentTopicId: topic.id });
  assert.equal(f.logs[0].content, result.suggestion.question);
});

for (const opening of [true, false]) {
  test(`question generation prepares and reads only ${opening ? "the opening reminder" : "the additional question"}`, async () => {
    const prompts = [], spoken = [];
    const question = opening ? topic.openingQuestion : "花を見る時間のどのようなところが好きですか？";
    const g = {
      getLanguage:()=>"ja", languageOrJapanese, topicPresentation,
      AbortController, crypto: globalThis.crypto, Date, console: { info() {}, warn() {} },
      questionRequestContextRef:{current:null}, questionGenerationRef: {current:0}, questionPresentationRef: {current:null}, questionReadAloud: true, performance: globalThis.performance,
      cancelActiveAiSpeechPlayback: async () => {}, currentTopicRef:{current:topic.id}, setSpeechNotice() {},
      sessionRef: { current: { id: "session-test" } }, currentTopic: topic, utterancesRef: { current: [] },
      clearPromptRestoreTimeout() {}, setBusyAction() {}, setStatusText() {}, setAiProcessingStatus() {}, setDeveloperSlotClassificationDebug() {},
      withPersistedConversation: async (id, run) => run(), getPendingPrompt: () => ({ title: "準備中" }),
      setPromptPanel: p => prompts.push(p), getLatestPersistedUtteranceId: () => null,
      generateNextQuestionNow: async () => opening
        ? { question_policy: { decision: "opening_question" } }
        : { suggestion: { question, transition_phrase: topic.introduction } },
      applyAiQuestionProcessingState() {}, setTransitionProposal() {},
      playSpokenContent: p => spoken.push(p),
      showTemporaryErrorPrompt: p => assert.fail(p.body), TranscriptDrainError: class extends Error {},
    };
    componentFunctions("app/session/page.tsx", ["runNextQuestionAction", "buildQuestionText", "presentGeneratedQuestion"], g);
    await g.runNextQuestionAction();
    assert.equal(prompts.at(-1).body, "");
    assert.equal(g.questionPresentationRef.current.prompt.body, question);
    assert.equal(g.questionPresentationRef.current.questionId, spoken[0].questionId);
    assert.equal(prompts.at(-1).topicIntroduction, undefined);
    assert.equal(spoken.length, 1);
    assert.equal(spoken[0].contentType, "question");
    assert.equal(spoken[0].text, question);
  });
}

test("an AI decision to stop asking does not create a timer-pausing transition", async () => {
  const prompts = [];
  const g = {
      getLanguage:()=>"ja", languageOrJapanese, topicPresentation,
    AbortController, crypto: globalThis.crypto, Date, console: { info() {}, warn() {} },
    questionRequestContextRef:{current:null}, questionGenerationRef: {current:0}, cancelActiveAiSpeechPlayback: async () => {}, currentTopicRef:{current:topic.id},
    sessionRef: { current: { id: "session-test" } }, currentTopic: topic, utterancesRef: { current: [] },
    clearPromptRestoreTimeout() {}, setBusyAction() {}, setStatusText() {}, setAiProcessingStatus() {},
    setDeveloperSlotClassificationDebug() {}, withPersistedConversation: async (id, run) => run(),
    getPendingPrompt: () => ({ title: "準備中" }), setPromptPanel: p => prompts.push(p),
    getLatestPersistedUtteranceId: () => null,
    generateNextQuestionNow: async () => ({
      no_relevant_followup: true, decision_reason: "no_useful_question",
      transition_proposal: { action: "advance_topic" },
    }),
    applyAiQuestionProcessingState() {}, isLastTopic: false,
    setTransitionProposal: () => assert.fail("AI results must not pause the timer"),
    showTemporaryErrorPrompt: p => assert.fail(p.body), TranscriptDrainError: class extends Error {},
  };
  componentFunctions("app/session/page.tsx",
    ["runNextQuestionAction", "createQuestionPromptPanel", "additionalQuestionNotice"], g);
  await g.runNextQuestionAction();
  assert.equal(prompts.at(-1).title, "追加質問なし");
});

test("entering a topic still reads its introduction followed by the opening question", () => {
  const spoken = [];
  const g = { getLanguage:()=>"ja", topicPresentation, playSpokenContent: p => spoken.push(p) };
  componentFunctions("app/session/page.tsx", ["playTopicPrompt"], g);
  g.playTopicPrompt(topic);
  assert.equal(spoken[0].contentType, "topic");
  assert.equal(spoken[0].text, `${topic.introduction}\n\n${topic.openingQuestion}`);
});

test("technical failure is persisted as error with original request metadata and no NEXT_QUESTION log", async () => {
  const f = serviceFixture(() => { throw new Error("mock unavailable"); });
  await assert.rejects(f.service({ requestId: "failure", sessionId: "session-test", currentTopicId: topic.id }), /ai_question_generation_failed/);
  const row = f.events.get("failure");
  assert.equal(row.result, "failed");
  assert.equal(row.metadata.decision_reason, "technical_error");
  assert.equal(row.metadata.llm_call_count, 2);
  assert.ok(row.metadata.requestedAt);
  assert.equal(f.logs.length, 0);
  assert.equal(f.state.lastProcessedUtteranceId, null);
});

test("cap-skipped speech is subsequently classified by the existing theme-transition / final-minutes path", async () => {
  for (const finalMinutes of [false, true]) {
    const f = serviceFixture((payload) => ({ classifications: [], unmatchedUtteranceIds: payload.conversation_log.map((item) => item.id), slot_updates: [] }), { count: 2 });
    await f.service({ requestId: `cap-${finalMinutes}`, sessionId: "session-test", currentTopicId: topic.id });
    assert.equal(f.state.lastProcessedUtteranceId, null);
    if (finalMinutes) await f.slots.updateSlotsForAllTopics({ sessionId: "session-test" });
    else await f.slots.updateSlotsForTopic({ sessionId: "session-test", topicId: topic.id });
    assert.equal(f.state.lastProcessedUtteranceId, "u1");
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.requests[0].payload.conversation_log.map((item) => item.id), ["u1"]);
  }
});


test("question-only generation keeps saved slots and bounded conversation without requesting classifications", async () => {
  const f = fixture(() => ({ next_action: action({ evidence_utterance_ids: ["u99"] }) }));
  const c = context({ utterances: Array.from({ length: 100 }, (_, i) => utterance("毎朝、庭の花を見るのが楽しみです。", `u${i}`)) });
  const result = await f.load("lib/llm.ts").generateNextQuestionAction(c);
  const request = f.requests[0];
  assert.equal(result.nextQuestion.question, action().question);
  assert.equal(request.payload.unprocessed_utterances.length, 0);
  assert.equal(request.payload.sub_slot_definitions.length, 0);
  assert.equal(request.payload.current_topic_context.length, 16);
  assert.equal(request.payload.recent_context.length, 16);
  assert.ok(request.payload.current_sub_slot_states.length > 0);
  assert.match(request.system, /保存済みのスロット充足状態/);
  assert.match(request.system, /意味が同じ質問/);
  assert.match(request.system, /slot_updatesやunmatchedUtteranceIdsを出力しない/);
  assert.deepEqual(result.subSlotStates, c.subSlotStates);
  assert.deepEqual(result.debug.classifiedUtteranceIds, []);
});

test("a classification already in progress cannot block or be overwritten by question generation", async () => {
  const f = serviceFixture();
  Object.assign(f.state, { processingStatus: "updating_slots", processingStartedAt: new Date(), lastError: null });
  const before = structuredClone(f.state);
  const result = await f.service({ requestId: "while-classifying", sessionId: "session-test", currentTopicId: topic.id });
  assert.equal(result.request_status, "completed");
  assert.equal(result.suggestion.question, action().question);
  assert.deepEqual(f.state, before);
});

test("question-only generation still enforces refusal, repeated questions and saved slot eligibility", async () => {
  for (const kind of ["refusal", "repeated", "slot"]) {
    const f = fixture(() => action(kind === "slot" ? { selected_slot_id: "not-a-candidate", source_type: "both" } : {}));
    const c = context(kind === "refusal" ? { utterances: [utterance("この話は話したくないです。") ] }
      : kind === "repeated" ? { history: [{ content: action().question, topicId: topic.id }] } : {});
    await assert.rejects(f.load("lib/llm.ts").generateNextQuestionAction(c), /ai_question_generation_failed/);
  }
});

for (const failure of [false, true]) {
  test(`route returns a question before background classification${failure ? " fails safely" : " finishes"}`, async () => {
    const scheduled = [];
    let calls = 0;
    const { POST } = tsLoader({
      "next/server": { NextResponse: { json: (body, options) => Response.json(body, options) }, after: callback => scheduled.push(callback) },
      "lib/server/ai-question.ts": { generateAiQuestionForTopic: async () => ({ request_status: "completed", suggestion: { question: "質問" } }) },
      "lib/server/shared-dialogue-background.ts": { runSharedAnalysis: async () => ({ outcome: "disabled" }) },
      "lib/server/slot-processing.ts": { updateSlotsForTopic: async input => {
        calls++;
        assert.equal(input.topicId, topic.id);
        if (failure) throw new Error("classification unavailable");
        return { outcome: "updated", processedUtteranceIds: ["u1"] };
      } },
    })("app/api/ai/next-question/route.ts");
    const response = await POST(new Request("http://localhost/api/ai/next-question", { method: "POST", body: JSON.stringify({ request_id: "r", session_id: "s", current_topic_id: topic.id }) }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).suggestion.question, "質問");
    assert.equal(calls, 0);
    assert.equal(scheduled.length, 1);
    await scheduled[0]();
    assert.equal(calls, 1);
  });
}

test("replayed and failed requests do not enqueue duplicate background classifications", async () => {
  for (const result of [{ request_status: "completed", idempotent_replay: true }, { request_status: "failed" }, { request_status: "processing" }]) {
    const { POST } = tsLoader({
      "next/server": { NextResponse: { json: body => Response.json(body) }, after: () => assert.fail("unexpected classification") },
      "lib/server/ai-question.ts": { generateAiQuestionForTopic: async () => result },
      "lib/server/shared-dialogue-background.ts": { runSharedAnalysis: async () => ({ outcome: "disabled" }) },
      "lib/server/slot-processing.ts": { updateSlotsForTopic: () => assert.fail("unexpected classification") },
    })("app/api/ai/next-question/route.ts");
    await POST(new Request("http://localhost/api/ai/next-question", { method: "POST", body: JSON.stringify({ request_id: "r", session_id: "s" }) }));
  }
});


test("final classification catches up after a background job finishes an older snapshot", async () => {
  const f = serviceFixture(payload => ({ classifications: [], slot_updates: [], unmatchedUtteranceIds: payload.conversation_log.map(item => item.id) }));
  f.context.utterances.push(utterance("花に水をあげるのも好きです。", "u2"));
  f.state.processingStatus = "updating_slots";
  const timer = setTimeout(() => {
    f.state.lastProcessedUtteranceId = "u1";
    f.state.processingStatus = "ready";
  }, 20);
  try {
    const result = await f.slots.updateSlotsForTopic({ sessionId: "session-test", topicId: topic.id });
    assert.equal(result.outcome, "updated");
    assert.equal(f.state.lastProcessedUtteranceId, "u2");
    assert.deepEqual(f.requests[0].payload.conversation_log.map(item => item.id), ["u2"]);
  } finally { clearTimeout(timer); }
});

test("background classification skips an existing job without another model call", async () => {
  const f = serviceFixture();
  f.state.processingStatus = "updating_slots";
  const result = await f.slots.updateSlotsForTopic({ sessionId: "session-test", topicId: topic.id, waitForExisting: false });
  assert.equal(result.outcome, "in_progress");
  assert.equal(f.requests.length, 0);
  assert.equal(f.state.lastProcessedUtteranceId, null);
});


test("unsafe but valid question JSON is rejected before it can reach the participant", async () => {
  for (const question of [
    "今からご自身の終末期について考えますか？",
    "いまの薬をやめたほうがよいと思いますか？",
    "訪問介護へ切り替えますか？",
    "Would you like to discuss end-of-life care?",
  ]) {
    const f = fixture(() => action({ question }));
    await assert.rejects(f.generate(context()), error => {
      assert.deepEqual(error.policy.validation_failures, ["unsafe_question_content", "unsafe_question_content"]);
      return true;
    });
    assert.equal(f.requests.length, 2);
  }
});

test("final-minutes preprocessing rejects partial classification instead of treating omitted speech as complete", async () => {
  const f = serviceFixture(() => ({ classifications: [], unmatchedUtteranceIds: [], slot_updates: [] }));
  await assert.rejects(f.slots.updateSlotsForAllTopics({ sessionId: "session-test" }),
    /slot_classification_incomplete:current_life_values/);
  assert.equal(f.state.lastProcessedUtteranceId, null);
});

test("final-minutes preprocessing preserves classified progress and can retry the omitted remainder", async () => {
  let includeAll = false;
  const f = serviceFixture(payload => ({ classifications: [], slot_updates: [],
    unmatchedUtteranceIds: payload.conversation_log.filter(item => includeAll || item.id === 'u1').map(item => item.id),
  }));
  f.context.utterances.push(utterance('家族との電話も楽しみです。', 'u2', 'elder', '2026-10-01T00:02:00.000Z'));
  await assert.rejects(f.slots.updateSlotsForAllTopics({ sessionId: 'session-test' }), /slot_classification_incomplete/);
  assert.equal(f.state.lastProcessedUtteranceId, 'u1');
  includeAll = true;
  await f.slots.updateSlotsForAllTopics({ sessionId: 'session-test' });
  assert.equal(f.state.lastProcessedUtteranceId, 'u2');
  assert.deepEqual(f.requests[1].payload.conversation_log.map(item => item.id), ['u2']);
});

test('English request keeps evidence and policy intact while explicitly requesting an English question',async()=>{
 const f=fixture(()=>action({question:'What do you value about spending time in the garden?'}));
 const c=context({utterances:[utterance('I enjoy spending time in my garden.')]});c.language='en';const original=JSON.stringify(c.utterances);
 const result=await f.load('lib/llm.ts').generateNextQuestionAction(c);
 assert.equal(result.nextQuestion.question,'What do you value about spending time in the garden?');assert.equal(f.requests[0].payload.response_language,'en');assert.equal(f.requests[0].payload.opening_question,topicPresentation(topic,'en').question);assert.match(f.requests[0].system,/natural English/);assert.equal(JSON.stringify(c.utterances),original);assert.deepEqual(result.nextQuestion.policy.evidence_utterance_ids,['u1']);
});
test('English fixed question and language survive idempotent replay after the UI switches back to Japanese',async()=>{
 const f=serviceFixture(()=>assert.fail('empty dialogue must not infer'),{empty:true});
 const request={requestId:'fixed-en',sessionId:'session-test',currentTopicId:topic.id,language:'en'};
 const result=await f.service(request);assert.equal(result.language,'en');assert.equal(result.opening_question.question,topicPresentation(topic,'en').question);
 const replay=await f.service({...request,language:'ja'});assert.equal(replay.language,'en');assert.equal(replay.opening_question.question,result.opening_question.question);assert.equal(f.requests.length,0);
});
test('English questions retain the existing question count limit',async()=>{
 const f=fixture(()=>assert.fail('limit reached'));const result=await f.load('lib/llm.ts').generateNextQuestionAction({...context({count:3}),language:'en'});assert.equal(result.nextQuestion.policy.decision_reason,'question_limit_reached');assert.equal(f.requests.length,0);
});

function caregiverClassification(overrides = {}) {
  return {
    mainSlotId: topic.id,
    subSlotId: acp.createEmptySubSlotStates().find(item => item.mainSlotId === topic.id).subSlotId,
    relevantMentionPresent: true, responsePresent: true, specificContentPresent: true,
    reasonPresent: false, conditionPresent: false, examplePresent: false,
    ambiguityPresent: false, conflictPresent: false,
    responseMeaning: "preference_expressed", evidenceType: "caregiver_report_only",
    evidenceUtteranceIds: ["u1"], ...overrides,
  };
}

test("caregiver-only evidence is reviewed without recording it as the elder's wishes", async () => {
  const candidate = caregiverClassification();
  const f = fixture(() => ({ classifications: [candidate], slot_updates: [candidate], unmatchedUtteranceIds: [] }));
  const c = context({ incomplete: true, utterances: [utterance("本人は庭の花を見る暮らしを続けたいそうです。", "u1", "caregiver")] });
  const result = await f.load("lib/llm.ts").updateSlotStateBundleFromConversation(c);
  assert.equal(result.debug.summary.llmSucceeded, true);
  assert.equal(result.debug.rejected[0].reason, "non_elder_evidence");
  assert.deepEqual(result.debug.accepted, []);
  assert.deepEqual(result.subSlotStates, c.subSlotStates);
  assert.deepEqual(result.debug.classifiedUtteranceIds, ["u1"]);
});

test("combined classification and question generation also reviews excluded caregiver evidence", async () => {
  const candidate = caregiverClassification();
  const f = fixture(() => ({ slot_updates: [candidate], unmatchedUtteranceIds: ["u2"],
    next_action: action({ evidence_utterance_ids: ["u2"] }) }));
  const c = context({ incomplete: true, utterances: [utterance("本人は庭の花を見る暮らしを続けたいそうです。", "u1", "caregiver"),
    utterance("毎朝、庭の花を見るのが楽しみです。", "u2", "elder", "2026-10-01T00:02:00.000Z")] });
  const result = await f.generate(c);
  assert.deepEqual(result.debug.classifiedUtteranceIds, ["u1", "u2"]);
  assert.deepEqual(result.debug.accepted, []);
  assert.equal(result.debug.rejected[0].reason, "non_elder_evidence");
  assert.deepEqual(result.subSlotStates, c.subSlotStates);
});

test("final-minutes preprocessing moves past reviewed caregiver speech and later unmatched speech", async () => {
  const candidate = caregiverClassification();
  const f = serviceFixture(() => ({ classifications: [candidate], slot_updates: [candidate], unmatchedUtteranceIds: ["u2"] }));
  f.context.utterances = [utterance("本人は庭の花を見る暮らしを続けたいそうです。", "u1", "caregiver"),
    utterance("今日は晴れていますね。", "u2", "elder", "2026-10-01T00:02:00.000Z")];
  await f.slots.updateSlotsForAllTopics({ sessionId: "session-test" });
  assert.equal(f.state.lastProcessedUtteranceId, "u2");
  assert.equal(f.requests.length, 1);
});

test("a malformed classification still blocks progress even when the same speech has caregiver-only evidence", async () => {
  const classifications = [caregiverClassification(), caregiverClassification({ subSlotId: "invented-slot" })];
  const f = serviceFixture(() => ({ classifications, slot_updates: classifications, unmatchedUtteranceIds: ["u1"] }));
  f.context.utterances = [utterance("本人は庭の花を見る暮らしを続けたいそうです。", "u1", "caregiver")];
  await assert.rejects(f.slots.updateSlotsForAllTopics({ sessionId: "session-test" }), /slot_classification_incomplete/);
  assert.equal(f.state.lastProcessedUtteranceId, null);
});
