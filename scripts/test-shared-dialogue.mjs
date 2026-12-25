import assert from "node:assert/strict";
import { before, beforeEach, after, test } from "node:test";
import { sharedDialogueDatabase } from "./test-helpers/shared-dialogue-db.mjs";

let f, definitions;
before(async () => {
  f = await sharedDialogueDatabase();
  definitions = f.load("lib/acp-mvp.ts").getSubSlotDefinitions();
});
beforeEach(async () => { await f.reset(); });
after(async () => { await f?.close(); });
const config = { promptVersion: "extract-test-v1", model: { name: "mock-model", digest: "test-digest" } };
const slot = theme => {
  const definition = definitions.find(item => item.mainSlotId === theme);
  return { mainSlotId: theme, subSlotId: definition.id };
};
const pair = (context = "u1", evidence = "u2") => ({ contextUtteranceIds: [context], evidenceUtteranceIds: [evidence],
  startUtteranceId: context, endUtteranceId: evidence });
const information = () => ({ content: "落ち着いて過ごすために庭の手入れを続けたい。", subjectSpeaker: "elder",
  relationType: "initial", previousRevisionId: null,
  slotAssignments: [slot("current_life_values"), slot("future_life_continuity")],
  evidencePairs: [pair(), pair("u3", "u4")],
});
const input = async (updates = [information()], sessionId = "s") => ({
  ...await f.store.captureSharedDialogueInput(sessionId), analysisConfig: config, information: updates,
});
const save = async (updates = [information()]) => f.store.saveSharedDialogueAnalysis(await input(updates));
const snapshot = (revision, sessionId = "s") => f.store.readSharedDialogueSnapshot(sessionId, revision);
const code = expected => error => error?.code === expected;

test("preserves two distinct context/evidence pairs, spans, original text, subject and multiple theme assignments", async () => {
  const result = await save();
  assert.equal(result.version.revision, 1); assert.equal(result.version.sourceCount, 5);
  assert.equal(result.version.processedThroughUtteranceId, "u5");
  const resultSnapshot = await snapshot();
  const item = resultSnapshot.current[0];
  assert.equal(item.subjectSpeaker, "elder"); assert.equal(item.slotAssignments.length, 2);
  assert.equal(item.evidencePairs.length, 2);
  assert.deepEqual(item.evidencePairs.map(pair => pair.context.map(u => u.id)), [["u1"], ["u3"]]);
  assert.deepEqual(item.evidencePairs.map(pair => pair.evidence.map(u => u.id)), [["u2"], ["u4"]]);
  assert.deepEqual(item.evidencePairs[1].dialogue.map(u => u.id), ["u3", "u4"]);
  assert.equal(item.evidencePairs[0].context[0].speaker, "caregiver");
  assert.equal(item.evidencePairs[0].evidence[0].text, "庭の手入れです。");
  assert.equal(resultSnapshot.usableInformation.length, 1);
});

test("continuous dialogue range preserves intervening speech without classifying it as evidence", async () => {
  const item = information(); item.evidencePairs = [{ ...pair("u1", "u4"), evidenceUtteranceIds: ["u4"] }];
  await save([item]);
  const p = (await snapshot()).current[0].evidencePairs[0];
  assert.deepEqual(p.dialogue.map(u => u.id), ["u1", "u2", "u3", "u4"]);
  assert.deepEqual(p.evidence.map(u => u.id), ["u4"]);
});

test("supplement, correction, changed intention and unresolved contradiction retain immutable revision history", async () => {
  await save();
  const first = (await snapshot()).current[0];
  for (const [index, relationType] of ["supplements", "corrects", "changes", "unresolved"].entries()) {
    const previous = (await snapshot()).current[0];
    await save([{ ...information(), relationType, previousRevisionId: previous.id,
      content: `${relationType}として保存する新しい内容`, evidencePairs: [pair("u3", "u4")] }]);
    const latest = await snapshot();
    assert.equal(latest.current[0].revision, index + 2);
    assert.equal(latest.current[0].informationId, first.informationId);
    assert.equal(latest.current[0].previousRevisionId, previous.id);
    assert.equal(latest.history[0].content, first.content);
  }
  assert.equal((await snapshot()).history.length, 5);
  assert.equal((await snapshot(1)).current[0].content, first.content);
  assert.equal((await snapshot(1)).history.length, 1);
});

test("idempotent replays tolerate jsonb key ordering and converge on the first saved response", async () => {
  const firstInput = await input();
  const first = await f.store.saveSharedDialogueAnalysis(firstInput);
  const reordered = { ...firstInput, analysisConfig: { model: { digest: "test-digest", name: "mock-model" }, promptVersion: "extract-test-v1" },
    information: [{ ...information(), content: "再試行で異なる表現になっても既存の結果を保持する" }] };
  const replay = await f.store.saveSharedDialogueAnalysis(reordered);
  assert.equal(replay.replayed, true); assert.equal(replay.version.id, first.version.id);
  assert.equal((await snapshot()).history.length, 1);
  assert.equal((await snapshot()).history[0].content, firstInput.information[0].content);
});

test("simultaneous identical saves produce one version and one information revision", async () => {
  const captured = await input();
  const results = await Promise.all([f.store.saveSharedDialogueAnalysis(captured), f.store.saveSharedDialogueAnalysis(captured)]);
  assert.equal(new Set(results.map(result => result.version.id)).size, 1);
  assert.equal(results.filter(result => result.replayed).length, 1);
  assert.equal(await f.prisma.sharedDialogueVersion.count(), 1);
  assert.equal(await f.prisma.sharedInformationRevision.count(), 1);
});

test("stale base version cannot overwrite another analysis", async () => {
  const captured = await input(); await f.store.saveSharedDialogueAnalysis(captured);
  await assert.rejects(f.store.saveSharedDialogueAnalysis({ ...captured, analysisConfig: { promptVersion: "different-v2" } }), code("shared_revision_conflict"));
  assert.equal(await f.prisma.sharedDialogueVersion.count(), 1);
});

test("nested SQL failure rolls back the information, evidence, assignments and processed cursor together", async () => {
  await f.db.exec(`ALTER TABLE shared_slot_assignments ADD CONSTRAINT injected_failure CHECK (main_slot_id <> 'care_support')`);
  try {
    await assert.rejects(save([information(), { ...information(), slotAssignments: [slot("care_support")] }]));
    assert.equal(await f.prisma.sharedDialogueVersion.count(), 0);
    assert.equal(await f.prisma.sharedInformationRevision.count(), 0);
    assert.equal(await f.prisma.sharedEvidencePair.count(), 0);
    assert.equal(await f.prisma.sharedSlotAssignment.count(), 0);
    assert.equal((await f.store.captureSharedDialogueInput("s")).basedOnRevision, 0);
  } finally { await f.db.exec(`ALTER TABLE shared_slot_assignments DROP CONSTRAINT injected_failure`); }
});

for (const change of ["edit", "delete"]) {
  test(`${change} during analysis rejects the stale source snapshot`, async () => {
    const captured = await input();
    await f.db.exec(change === "edit" ? `UPDATE utterances SET text = '変更後の発話', updated_at = '2026-01-02' WHERE id = 'u2'`
      : `DELETE FROM utterances WHERE id = 'u2'`);
    await assert.rejects(f.store.saveSharedDialogueAnalysis(captured), code("shared_sources_changed"));
    assert.equal(await f.prisma.sharedDialogueVersion.count(), 0);
  });
}

test("newly appended speech remains unprocessed while an unchanged captured prefix can commit", async () => {
  const captured = await input();
  await f.db.exec(`INSERT INTO utterances (id, session_id, speaker, text, created_at, updated_at)
    VALUES ('u6', 's', 'elder', '後から加わった希望', '2026-01-01T00:00:06', '2026-01-01T00:00:06')`);
  await f.store.saveSharedDialogueAnalysis(captured);
  const next = await f.store.captureSharedDialogueInput("s");
  assert.equal(next.processedThroughUtteranceId, "u5"); assert.equal(next.sources.length, 6);
  assert.equal(next.sourceChanged, false);
  await save([]); assert.equal((await snapshot()).version.processedThroughUtteranceId, "u6");
  assert.equal((await snapshot()).usableInformation.length, 1);
});

test("edits invalidate affected current information but historical snapshots retain original text after deletion", async () => {
  await save();
  await f.db.exec(`UPDATE utterances SET text = '庭仕事をやめたい', updated_at = '2026-01-02' WHERE id = 'u2'`);
  const captured = await input([]);
  assert.equal(captured.sourceChanged, true);
  await assert.rejects(f.store.saveSharedDialogueAnalysis({ ...captured, sources: captured.sources.slice(0, 2) }), code("shared_incomplete_reanalysis"));
  await f.store.saveSharedDialogueAnalysis(captured);
  assert.equal((await snapshot()).current[0].sourceStale, true);
  assert.equal((await snapshot()).usableInformation.length, 0);
  await f.db.exec(`DELETE FROM utterances WHERE id = 'u2'`);
  const original = await snapshot(1);
  assert.equal(original.current[0].evidencePairs[0].evidence[0].text, "庭の手入れです。");
  assert.equal(original.current[0].sourceStale, false);
});

test("processed prefix cannot regress", async () => {
  const captured = await input([]);
  await f.store.saveSharedDialogueAnalysis({ ...captured, sources: captured.sources.slice(0, 2) });
  const next = await input([]);
  await assert.rejects(f.store.saveSharedDialogueAnalysis({ ...next, sources: next.sources.slice(0, 1) }), code("shared_incomplete_reanalysis"));
  await f.store.saveSharedDialogueAnalysis({ ...next, sources: next.sources.slice(0, 3) });
  assert.equal((await snapshot()).version.processedThroughUtteranceId, "u3");
});

test("rejects unknown slots, cross-theme subslots, invalid evidence ranges and duplicate revision updates", async () => {
  const wrongSlot = slot("selfhood");
  const cases = [
    item => { item.slotAssignments = [{ mainSlotId: "invented", subSlotId: "invented" }]; },
    item => { item.slotAssignments = [{ ...wrongSlot, mainSlotId: "care_support" }]; },
    item => { item.slotAssignments.push(item.slotAssignments[0]); },
    item => { item.evidencePairs[0].evidenceUtteranceIds = ["x1"]; },
    item => { item.evidencePairs[0].evidenceUtteranceIds = ["u2", "u2"]; },
    item => { item.evidencePairs[0].evidenceUtteranceIds = []; },
    item => { item.evidencePairs[0].startUtteranceId = "u4"; },
    item => { item.evidencePairs[0].evidenceUtteranceIds = ["u5"]; },
    item => { item.evidencePairs = []; },
    item => { item.subjectSpeaker = "inferred-person"; },
    item => { item.relationType = "corrects"; },
  ];
  for (const mutate of cases) {
    const item = information(); mutate(item);
    await assert.rejects(async () => f.store.saveSharedDialogueAnalysis(await input([item])), error => error.name === "SharedDialogueError");
  }
  assert.equal(await f.prisma.sharedDialogueVersion.count(), 0);
  await save(); const old = (await snapshot()).current[0];
  const update = { ...information(), relationType: "supplements", previousRevisionId: old.id };
  await assert.rejects(async () => f.store.saveSharedDialogueAnalysis(await input([update, update])), code("shared_duplicate_revision_update"));
});

test("cross-session and outdated information revision references are rejected", async () => {
  await save(); const original = (await snapshot()).current[0];
  const foreign = await input([], "other");
  foreign.information = [{ ...information(), relationType: "changes", previousRevisionId: original.id,
    evidencePairs: [{ contextUtteranceIds: [], evidenceUtteranceIds: ["x1"], startUtteranceId: "x1", endUtteranceId: "x1" }] }];
  await assert.rejects(f.store.saveSharedDialogueAnalysis(foreign), code("shared_previous_revision_not_found"));
  await save([{ ...information(), relationType: "changes", previousRevisionId: original.id }]);
  await assert.rejects(async () => f.store.saveSharedDialogueAnalysis(await input([{ ...information(), relationType: "corrects", previousRevisionId: original.id }])), code("shared_information_revision_conflict"));
  assert.equal((await snapshot()).history.length, 2);
});

test("storage never changes question completion, declined or deferred state", async () => {
  const before = await f.db.query(`SELECT * FROM slot_states UNION ALL SELECT * FROM slot_sub_states ORDER BY id`);
  await save();
  assert.deepEqual((await f.db.query(`SELECT * FROM slot_states UNION ALL SELECT * FROM slot_sub_states ORDER BY id`)).rows, before.rows);
});

test("SQL constraints reject cross-session versions and invalid processed cursors; session deletion cascades", async () => {
  const { version } = await save();
  await assert.rejects(f.prisma.sharedInformationRevision.create({ data: {
    sessionId: "other", versionId: version.id, informationId: "cross-session", revision: 1,
    content: "別対話", subjectSpeaker: "unknown", relationType: "initial",
  } }));
  const { id, createdAt, ...fields } = version;
  await assert.rejects(f.prisma.sharedDialogueVersion.create({ data: { ...fields,
    id: "bad-cursor", inputKey: "bad-cursor", revision: 2, basedOnRevision: 1, processedThroughUtteranceId: "u1",
  } }));
  await f.db.exec(`DELETE FROM sessions WHERE id = 's'`);
  for (const table of [f.prisma.sharedDialogueVersion, f.prisma.sharedInformationRevision, f.prisma.sharedEvidencePair, f.prisma.sharedSlotAssignment]) {
    assert.equal(await table.count(), 0);
  }
});

test("empty dialogue snapshots and missing sessions/revisions are handled explicitly", async () => {
  assert.equal(await snapshot(), null);
  await assert.rejects(f.store.captureSharedDialogueInput("missing"), code("shared_session_not_found"));
  await assert.rejects(snapshot(2), code("shared_revision_not_found"));
  await f.db.exec(`DELETE FROM utterances WHERE session_id = 's'`);
  await save([]);
  const result = await snapshot();
  assert.equal(result.version.sourceCount, 0); assert.equal(result.version.processedThroughUtteranceId, null);
  assert.deepEqual(result.history, []);
});
