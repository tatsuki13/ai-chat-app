import assert from "node:assert/strict";
import { before, beforeEach, after, test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { sharedDialogueDatabase } from "./test-helpers/shared-dialogue-db.mjs";

let database, acp, view;
const oldMode = process.env.ACP_MINUTES_MODE;
before(async () => {
  database = await sharedDialogueDatabase();
  acp = database.load("lib/acp-mvp.ts"); view = database.load("lib/ai/shared-dialogue-view.ts");
});
beforeEach(async () => { await database.reset(); process.env.ACP_MINUTES_MODE = "theme"; });
after(async () => {
  await database?.close();
  if (oldMode === undefined) delete process.env.ACP_MINUTES_MODE; else process.env.ACP_MINUTES_MODE = oldMode;
});
const assignments = () => ["current_life_values", "future_life_continuity"].map(mainSlotId => ({ mainSlotId,
  subSlotId: acp.getSubSlotDefinitions().find(item => item.mainSlotId === mainSlotId).id }));
const info = (id = "u2", previousRevisionId = null) => ({
  content: previousRevisionId ? "水やりは手助けを受けたい。" : "庭の手入れを大切にしている。",
  subjectSpeaker: "elder", relationType: previousRevisionId ? "changes" : "initial", previousRevisionId,
  slotAssignments: assignments(), evidencePairs: [{ contextUtteranceIds: [], evidenceUtteranceIds: [id], startUtteranceId: id, endUtteranceId: id }],
});
async function save(information) {
  const captured = await database.store.captureSharedDialogueInput("s");
  return database.store.saveSharedDialogueAnalysis({ ...captured, analysisConfig: { promptVersion: "memory-test", inputTextVersion: "raw-text-v1" }, information });
}
async function memory() {
  const captured = await database.store.captureSharedDialogueInput("s");
  return view.sharedMemoryFromSnapshot(await database.store.readSharedDialogueSnapshot("s"), captured.sources);
}
async function changedMemory() {
  await save([info()]);
  const previous = (await database.store.readSharedDialogueSnapshot("s")).current[0].id;
  await save([info("u5", previous)]);
  return memory();
}
function context(sharedDialogue) {
  return { sessionId: "s", slotStates: acp.createEmptySlotStates(), subSlotStates: [], sharedDialogue,
    utterances: sharedDialogue.history.flatMap(item => item.evidencePairs.flatMap(pair => pair.evidence)).map(source => ({
      id: source.id, speaker: source.speaker, text: source.text, topic_id: source.topicId, created_at: source.createdAt,
    })) };
}

test("question memory preserves all pending speech when analysis lags", async () => {
  const captured = await database.store.captureSharedDialogueInput("s");
  await database.store.saveSharedDialogueAnalysis({ ...captured, sources: captured.sources.slice(0, 2),
    analysisConfig: { promptVersion: "memory-test" }, information: [info()] });
  const result = await memory();
  assert.equal(result.version.revision, 1);
  assert.deepEqual(result.pendingUtterances.map(source => source.id), ["u3", "u4", "u5"]);
  assert.equal(result.information.length, 1); assert.equal(result.sourceChanged, false);
});

test("session context attaches the pinned shared view only when the shared mode is enabled", async () => {
  await save([info()]);
  const rows = await database.prisma.sessionUtterance.findMany({ where: { sessionId: "s" },
    select: { id: true, speaker: true, text: true, createdAt: true, updatedAt: true, topicId: true, topicIndex: true, startMs: true, endMs: true } });
  let reads = 0;
  const load = tsLoader({
    "lib/prisma.ts": { prisma: { session: { findUnique: async () => ({ id: "s", participantCode: null, utterances: rows,
      slotStates: [], subSlotStates: [], aiActionEvents: [] }) } } },
    "lib/ai/session-profile.ts": { assertSessionLlmProfile() {}, LLM_PROFILE_ACTION: "profile" },
    "lib/server/shared-dialogue-store.ts": { readSharedDialogueSnapshot: async id => { reads++; return database.store.readSharedDialogueSnapshot(id); } },
  });
  const oldFlag = process.env.ACP_SHARED_CONTEXT;
  try {
    process.env.ACP_SHARED_CONTEXT = "1";
    const result = await load("lib/acp-store.ts").getSessionContext("s");
    assert.equal(result.sharedDialogue.version.revision, 1);
    assert.equal(result.sharedDialogue.information.length, 1); assert.deepEqual(result.sharedDialogue.pendingUtterances, []);
    const version = await database.prisma.sharedDialogueVersion.findFirst({ where: { sessionId: "s" } });
    await database.prisma.sharedDialogueVersion.update({ where: { id: version.id },
      data: { analysisConfig: { promptVersion: "old-masked-analysis" } } });
    const outdated = await load("lib/acp-store.ts").getSessionContext("s");
    assert.equal(outdated.sharedDialogue.sourceChanged, true);
    assert.deepEqual(outdated.sharedDialogue.information, []);
    assert.deepEqual(outdated.sharedDialogue.history, []);
    assert.equal(outdated.sharedDialogue.pendingUtterances.length, 5);
    process.env.ACP_SHARED_CONTEXT = "0";
    assert.equal((await load("lib/acp-store.ts").getSessionContext("s")).sharedDialogue, undefined);
    assert.equal(reads, 2);
  } finally { if (oldFlag === undefined) delete process.env.ACP_SHARED_CONTEXT; else process.env.ACP_SHARED_CONTEXT = oldFlag; }
});

test("live edits discard stale context for questions while preserving the new raw text", async () => {
  await save([info()]);
  await database.db.exec(`UPDATE utterances SET text='変更した内容', updated_at='2026-01-02' WHERE id='u2'`);
  const result = await memory();
  assert.equal(result.sourceChanged, true); assert.deepEqual(result.information, []); assert.deepEqual(result.history, []);
  assert.equal(result.pendingUtterances.find(source => source.id === "u2").text, "変更した内容");
});

test("a newer analysis snapshot cannot leak future utterances into an older question snapshot", async () => {
  await save([info()]);
  const captured = await database.store.captureSharedDialogueInput("s");
  await database.db.exec(`INSERT INTO utterances (id, session_id, speaker, text, created_at, updated_at)
    VALUES ('u6','s','elder','後続発話','2026-01-01T00:00:06','2026-01-01T00:00:06')`);
  await save([]);
  const result = view.sharedMemoryFromSnapshot(await database.store.readSharedDialogueSnapshot("s"), captured.sources);
  assert.equal(result.sourceChanged, true); assert.equal(result.pendingUtterances.length, 5);
  assert.ok(!JSON.stringify(result).includes("後続発話"));
});

test("shared minutes separate historical evidence from current structured values and support one source in multiple themes", async () => {
  const shared = await changedMemory();
  const prompt = view.sharedMemoryPrompt(shared);
  assert.equal(prompt.information.length, 1); assert.equal(prompt.history.length, 1);
  assert.deepEqual(prompt.sourceUtterances.map(source => source.id), ["u2", "u5"]);
  assert.deepEqual(prompt.history[0].evidencePairs[0].evidenceUtteranceIds, ["u2"]);
  const input = view.sharedMinutesInput(shared);
  assert.equal(input.themes.length, 6);
  const evidence = input.themes.flatMap(theme => theme.aspects.flatMap(aspect => aspect.evidence));
  assert.ok(evidence.some(item => item.isHistorical && item.sourceUtteranceId === "u2"));
  assert.ok(evidence.some(item => !item.isHistorical && item.sourceUtteranceId === "u5"));
  const base = acp.buildACPMinutesFromStructuredInput(input);
  assert.deepEqual(base.themes.current_life_values.life_supports, ["水やりは手助けを受けたい。"]);
  const narrative = { currentThought: { text: "水やりでは周囲の手助けを希望している。", sourceUtteranceIds: ["u5"], sourceAspectIds: [] },
    background: null, conditions: [], uncertainties: [], tensions: [], confirmationNeeded: [] };
  const validated = acp.validateACPMinutes({ ...base, narratives: { current_life_values: narrative, future_life_continuity: narrative } }, input);
  assert.equal(validated.narratives.current_life_values.currentThought.text, narrative.currentThought.text);
  assert.equal(validated.narratives.future_life_continuity.currentThought.text, narrative.currentThought.text);
});

test("theme minutes persist the shared version and individual paired context without changing question states", async () => {
  const shared = await changedMemory(); const calls = [];
  const load = tsLoader({
    "lib/prisma.ts": { prisma: database.prisma },
    "lib/ai/provider.ts": { describeLlmConfiguration: () => ({ localOnly: true, minutes: { model: "mock" } }) },
    "lib/llm.ts": {
      generateFinalMinutes: () => assert.fail("must use shared theme mode"),
      generateFinalMinutesPart: async request => {
        calls.push(structuredClone(request));
        return { content: request.themeId ? { narratives: { [request.themeId]: {
          currentThought: ["current_life_values", "future_life_continuity"].includes(request.themeId)
            ? { text: "水やりでは周囲の手助けを希望している。", sourceUtteranceIds: ["u5"], sourceAspectIds: [] } : null,
          background: null, conditions: [], uncertainties: [], tensions: [], confirmationNeeded: [],
        } } } : { overall_summary: { core_values: [], cross_theme_connections: [], undecided_things: [] } },
        meta: { source: "ollama", llmSucceeded: true } };
      },
    },
  });
  const before = await database.db.query(`SELECT * FROM slot_states UNION ALL SELECT * FROM slot_sub_states ORDER BY id`);
  const generated = await load("lib/ai/final-minutes.ts").generateFinalMinutes(context(shared));
  assert.equal(generated.json.shared_dialogue.version.revision, 2);
  assert.equal(generated.json.shared_dialogue.history.length, 2);
  assert.ok(generated.json.themes.find(theme => theme.theme_id === "future_life_continuity").aspects
    .some(aspect => aspect.evidence.some(evidence => evidence.evidenceUtteranceId === "u5")));
  assert.equal(generated.json.shared_dialogue.history[0].evidencePairs[0].evidence[0].text, "庭の手入れです。");
  assert.match(generated.markdown, /水やりでは周囲の手助けを希望している/);
  assert.equal(calls.length, 7); assert.equal(await database.prisma.minutePart.count(), 7);
  const questionOnlyChange = context(shared);
  questionOnlyChange.slotStates[0].summary = "質問のためだけの補助状態が変わった";
  questionOnlyChange.subSlotStates = acp.createEmptySubSlotStates();
  const reused = await load("lib/ai/final-minutes.ts").generateFinalMinutes(questionOnlyChange);
  assert.equal(reused.json.acp_minutes_generation.inputVersion, generated.json.acp_minutes_generation.inputVersion);
  assert.equal(calls.length, 7);
  assert.deepEqual((await database.db.query(`SELECT * FROM slot_states UNION ALL SELECT * FROM slot_sub_states ORDER BY id`)).rows, before.rows);
});

test("incomplete shared analysis prevents minute generation before any checkpoint write", async () => {
  const load = tsLoader({ "lib/prisma.ts": { prisma: database.prisma } });
  const shared = { version: null, sourceChanged: false, information: [], history: [],
    pendingUtterances: [{ id: "u5", speaker: "elder", text: "未処理" }] };
  await assert.rejects(load("lib/ai/final-minutes.ts").generateFinalMinutes(context(shared)), error => error.name === "MinutesIncompleteError");
  assert.equal(await database.prisma.minutePart.count(), 0);
});
