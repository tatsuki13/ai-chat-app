import assert from "node:assert/strict";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { sharedDialogueDatabase } from "./test-helpers/shared-dialogue-db.mjs";

const real = tsLoader();
const provider = real("lib/ai/provider.ts");
const acp = real("lib/acp-mvp.ts");
const definitions = acp.getSubSlotDefinitions();
const slot = theme => ({ mainSlotId: theme, subSlotId: definitions.find(item => item.mainSlotId === theme).id });
const sources = ["何を続けたいですか。", "庭の手入れです。", "それが大切な理由は何ですか。", "気持ちが落ち着くからです。"]
  .map((text, index) => ({ id: `u${index + 1}`, ordinal: index, text, speaker: index % 2 ? "elder" : "caregiver",
    topicId: "current_life_values", topicIndex: 0, startMs: null, endMs: null,
    createdAt: `2026-01-01T00:00:0${index + 1}.000Z`, updatedAt: `2026-01-01T00:00:0${index + 1}.000Z` }));
const pair = (context = "u1", evidence = "u2") => ({ contextUtteranceIds: [context], evidenceUtteranceIds: [evidence],
  startUtteranceId: context, endUtteranceId: evidence });
const information = () => ({ content: "庭の手入れを落ち着いて過ごすための楽しみにしている。",
  subjectSpeaker: "elder", relationType: "initial", previousRevisionId: null,
  slotAssignments: [slot("current_life_values"), slot("future_life_continuity")],
  evidencePairs: [pair(), pair("u3", "u4")] });
const decisions = (ids = sources.map(source => source.id), value = "used") => Object.fromEntries(ids.map(id => [id, value]));
const result = () => ({ information: [information()], decisionsByUtteranceId: decisions() });
const input = () => ({ sources: structuredClone(sources), targetUtteranceIds: sources.map(source => source.id) });
const code = expected => error => error?.code === expected;

function fixture(response = result()) {
  const calls = [], logs = [];
  let reply = response, failure, references;
  const load = tsLoader({ "lib/ai/provider.ts": { ...provider,
    logLlmValidation: (...args) => logs.push(args),
    generateLlm: async request => {
      calls.push(request); if (failure) throw failure;
      const response = typeof reply === "function" ? reply(request, calls.length) : reply;
      const encoded = typeof response === "string" ? response : references.encode(response);
      if (encoded.decisionsByUtteranceId) encoded.decisionsByUtteranceId = Object.fromEntries(
        Object.entries(encoded.decisionsByUtteranceId).map(([id, value]) => [references.encode({ id }).id, value]));
      return { content: typeof encoded === "string" ? encoded : JSON.stringify(encoded), provider: "ollama", callId: "test-call" };
    },
  } });
  return { calls, logs, run: input => { references = real("lib/ai/reference-codec.ts").referenceCodec(input);
      return load("lib/ai/shared-dialogue-extraction.ts").extractSharedDialogueInformation(input); },
    reply(value) { reply = value; }, fail(error) { failure = error; } };
}

test("classifies one fact into all six existing themes without flattening context/evidence pairs", async () => {
  const response = result(); response.information[0].slotAssignments = acp.DISCUSSION_TOPICS.map(topic => slot(topic.id));
  const f = fixture(response); const captured = input(); const before = structuredClone(captured);
  const extracted = await f.run(captured);
  assert.equal(extracted.information[0].slotAssignments.length, 6);
  assert.deepEqual(extracted.information[0].evidencePairs, [pair(), pair("u3", "u4")]);
  assert.equal(extracted.information[0].subjectSpeaker, "elder");
  assert.deepEqual(captured, before);
  const sent = JSON.parse(f.calls[0].messages[1].content);
  assert.equal(sent.slotCatalog.slots.length, definitions.length);
  assert.equal(f.calls[0].operation, "slot_classification");
  assert.doesNotMatch(JSON.stringify(extracted), /completion|canAskAgain|isDeferred/);
});

test("compact catalog reproduces every existing definition and completion rule without changing its meaning", () => {
  const { buildSharedSlotCatalog } = real("lib/ai/shared-dialogue.ts");
  const catalog = buildSharedSlotCatalog();
  for (const slot of catalog.slots) {
    const original = definitions.find(item => item.id === slot.id && item.mainSlotId === slot.mainSlotId);
    const title = catalog.topics.find(topic => topic.id === slot.mainSlotId).title;
    const restored = Object.fromEntries(catalog.fields.map((field, index) => [field, slot.templates[index] === null ? undefined
      : catalog.templates[slot.templates[index]].split("{項目}").join(slot.label).split("{テーマ}").join(title)]));
    for (const field of catalog.fields) assert.equal(restored[field], original[field]);
    assert.deepEqual(slot.completionRule, original.completionRule);
  }
  assert.ok(JSON.stringify(catalog).length < JSON.stringify(definitions).length);
});

test("supports supplement, correction, changed intention and unresolved contradiction by explicit prior ID", async () => {
  const f = fixture();
  for (const relationType of ["supplements", "corrects", "changes", "unresolved"]) {
    const response = result(); Object.assign(response.information[0], { relationType, previousRevisionId: "current-information-revision" });
    f.reply(response);
    const extracted = await f.run({ ...input(), existingInformation: [{ id: "current-information-revision",
      content: "以前の考え", subjectSpeaker: "elder", relationType: "initial", slotAssignments: [slot("current_life_values")] }] });
    assert.equal(extracted.information[0].relationType, relationType);
    assert.equal(extracted.information[0].previousRevisionId, "current-information-revision");
  }
});

test("allows no new facts when all target speech is explicitly unmatched", async () => {
  const f = fixture({ information: [], decisionsByUtteranceId: decisions(undefined, "no_new_information") });
  assert.deepEqual(await f.run(input()), { information: [], unmatchedUtteranceIds: sources.map(source => source.id) });
  assert.equal(f.calls.length, 1);
});

test("rejects decisions that disagree with actual information references instead of silently advancing", async () => {
  const f = fixture();
  for (const response of [
    { information: [], decisionsByUtteranceId: decisions() },
    { ...result(), decisionsByUtteranceId: { ...decisions(), u1: "no_new_information" } },
    { information: [], decisionsByUtteranceId: { ...decisions(undefined, "no_new_information"), u4: "used" } },
  ]) {
    f.reply(response); await assert.rejects(f.run(input()), code("shared_extraction_incomplete_coverage"));
  }
});

test("rejects nonexistent IDs, invented fields, wrong slot tuples and reversed ranges", async () => {
  const f = fixture();
  const cases = [
    response => { response.information[0].evidencePairs[0].evidenceUtteranceIds = ["another-session-utterance"]; },
    response => { response.information[0].completion = "complete"; },
    response => { response.information[0].slotAssignments = [{ ...slot("selfhood"), mainSlotId: "care_support" }]; },
    response => { response.information[0].evidencePairs[0].startUtteranceId = "u4"; },
    response => { response.information[0].previousRevisionId = "not-current"; response.information[0].relationType = "corrects"; },
  ];
  for (const mutate of cases) {
    const response = result(); mutate(response); f.reply(response);
    await assert.rejects(f.run(input()), error => error.name === "SharedDialogueError");
  }
});

test("rejects duplicate updates to a single previous revision", async () => {
  const response = result(); Object.assign(response.information[0], { previousRevisionId: "known", relationType: "supplements" });
  response.information.push(structuredClone(response.information[0]));
  const f = fixture(response);
  await assert.rejects(f.run({ ...input(), existingInformation: [{ id: "known", content: "以前の考え",
    subjectSpeaker: "elder", relationType: "initial", slotAssignments: [slot("current_life_values")] }] }), code("shared_duplicate_revision_update"));
});

test("old context alone cannot be registered again as new information", async () => {
  const response = result(); response.information[0].evidencePairs = [pair()]; response.decisionsByUtteranceId = decisions(["u3", "u4"], "no_new_information");
  const f = fixture(response);
  await assert.rejects(f.run({ ...input(), targetUtteranceIds: ["u3", "u4"] }), code("shared_extraction_old_information_only"));
});

test("invalid target order or incomplete target suffix is rejected before inference", async () => {
  const f = fixture();
  for (const ids of [[], ["u1", "u3"], ["u3", "u2"], ["missing"], ["u1"]]) {
    await assert.rejects(f.run({ ...input(), targetUtteranceIds: ids }), code("shared_invalid_analysis_targets"));
  }
  assert.equal(f.calls.length, 0);
});

test("excessive input fails before inference without dropping target speech", async () => {
  const f = fixture();
  await assert.rejects(f.run({ ...input(), maxInputChars: 1 }), code("shared_analysis_input_budget_exceeded"));
  assert.equal(f.calls.length, 0);
});

test("invalid JSON and provider failures preserve no raw output in error or validation logs", async () => {
  const f = fixture("private-participant-marker invalid json");
  await assert.rejects(f.run(input()), code("shared_extraction_invalid_json"));
  f.fail(new Error("private-participant-marker network error"));
  await assert.rejects(f.run(input()), code("shared_extraction_request_failed"));
  assert.doesNotMatch(JSON.stringify(f.logs), /private-participant-marker/);
});

test("rejects generated treatment instructions and newly invented end-of-life content", async () => {
  const f = fixture();
  for (const text of ["服薬の量を減らしてください。", "終末期を意識している。将来の最期を自宅で迎えたい。"] ) {
    const response = result(); response.information[0].content = text; f.reply(response);
    await assert.rejects(f.run(input()), code("shared_extraction_unsafe_content"));
  }
});

test("preserves participant text and names while retaining utterance IDs needed for evidence matching", async () => {
  const response = result();
  response.information[0].content = "田中さんと佐藤さんの連絡先を共有している。";
  const f = fixture(response); const captured = input();
  captured.sources[1].text = "田中さんと佐藤さんの連絡先は090-1234-5678とprivate@example.comです。";
  const extracted = await f.run(captured);
  const sent = f.calls[0].messages[1].content;
  assert.equal(JSON.parse(sent).utterances[1].text, captured.sources[1].text);
  assert.doesNotMatch(sent, /\[氏名\]|\[電話番号\]|\[メール\]/);
  assert.deepEqual(JSON.parse(sent).targetUtteranceIds, ["u1", "u2", "u3", "u4"]);
  assert.equal(extracted.information[0].content, response.information[0].content);
});

test("extracted cross-theme information can commit through the real versioned store", async () => {
  const database = await sharedDialogueDatabase();
  try {
    await database.reset();
    const captured = await database.store.captureSharedDialogueInput("s");
    const response = result(); response.decisionsByUtteranceId.u5 = "no_new_information";
    const f = fixture(response);
    const extracted = await f.run({ sources: captured.sources, targetUtteranceIds: captured.sources.map(source => source.id) });
    await database.store.saveSharedDialogueAnalysis({ ...captured,
      analysisConfig: { promptVersion: "extraction-integration-test" }, information: extracted.information });
    const stored = await database.store.readSharedDialogueSnapshot("s");
    assert.equal(stored.current.length, 1); assert.equal(stored.current[0].evidencePairs.length, 2);
    assert.equal(stored.current[0].slotAssignments.length, 2);
    assert.equal(stored.version.processedThroughUtteranceId, "u5");
  } finally { await database.close(); }
});

test("generation schema enforces slot pairs and initial/update reference dependencies", async () => {
  const f = fixture(); await f.run(input());
  const schema = f.calls[0].format.json_schema.schema;
  const changed = () => structuredClone(result());
  let bad = changed(); bad.information[0].slotAssignments[0].mainSlotId = "proxy_decision_support";
  assert.equal(provider.matchesLlmSchema(bad, schema), false);
  for (const relationType of ["supplements", "corrects", "changes", "unresolved"]) {
    bad = changed(); bad.information[0].relationType = relationType;
    assert.equal(provider.matchesLlmSchema(bad, schema), false);
  }
  bad = changed(); bad.information[0].slotAssignments.push(structuredClone(bad.information[0].slotAssignments[0]));
  assert.equal(provider.matchesLlmSchema(bad, schema), false);
  await f.run({ ...input(), existingInformation: [{ id: "known", content: "旧情報", subjectSpeaker: "elder", relationType: "initial", slotAssignments: [] }] });
  const updateSchema = f.calls[1].format.json_schema.schema;
  bad = changed(); bad.information[0].previousRevisionId = "known";
  assert.equal(provider.matchesLlmSchema(bad, updateSchema), false);
  bad.information[0].relationType = "supplements";
  assert.equal(provider.matchesLlmSchema(bad, updateSchema), true);
  bad.information[0].previousRevisionId = "unknown";
  assert.equal(provider.matchesLlmSchema(bad, updateSchema), false);
});

test("factored generation catalog retains every rule and parent without repeating long definitions",()=>{
 const {compactSharedSlotCatalog,buildSharedSlotCatalog}=real("lib/ai/shared-dialogue.ts");const compact=compactSharedSlotCatalog(),full=buildSharedSlotCatalog();
 assert.ok(JSON.stringify(compact).length<JSON.stringify(full).length);
 for(const [i,slot] of compact.slots.entries()){
  assert.equal(compact.topics[slot.topicRef].id,full.slots[i].mainSlotId);assert.deepEqual(compact.completionRules[slot.completionRuleRef],full.slots[i].completionRule);
  assert.deepEqual(slot.templates,full.slots[i].templates);assert.equal(slot.id,full.slots[i].id);
 }
});

test("coverage repair is bounded in the use case and carries target IDs, while budget failures are not resent",async()=>{
 const f=fixture((_,attempt)=>attempt===1?{information:[],decisionsByUtteranceId:decisions()}:result());
 await f.run(input());assert.equal(f.calls.length,2);assert.equal(f.calls[1].regenerationCount,1);assert.equal(f.calls[1].disableRetries,true);
 const feedback=JSON.parse(f.calls[1].messages[1].content).retry_after_validation_failure;
 assert.deepEqual(feedback.requiredTargetIds,["u1","u2","u3","u4"]);assert.equal(feedback.reason,"shared_extraction_incomplete_coverage");
 const bad=fixture({information:[],decisionsByUtteranceId:decisions()});await assert.rejects(bad.run(input()),code("shared_extraction_incomplete_coverage"));assert.equal(bad.calls.length,2);
 const budget=fixture();budget.fail(new provider.LlmError("input_budget_exceeded"));await assert.rejects(budget.run(input()),code("shared_input_budget_exceeded"));assert.equal(budget.calls.length,1);
});

test('family preference and the elder own choice keep separate subjects and original evidence',async()=>{
 const captured=input();captured.sources=captured.sources.slice(0,2);captured.sources[0].text='父の服は私が選びたいと思っています。';captured.sources[1].text='服は自分で選びたいです。';captured.targetUtteranceIds=['u1','u2'];
 const response={information:[['caregiver','家族は本人の服を選びたいと希望している。','u1'],['elder','本人は服を自分で選びたいと希望している。','u2']].map(([subjectSpeaker,content,id])=>({content,subjectSpeaker,relationType:'initial',previousRevisionId:null,slotAssignments:[slot('selfhood')],evidencePairs:[{contextUtteranceIds:[],evidenceUtteranceIds:[id],startUtteranceId:id,endUtteranceId:id}]})),decisionsByUtteranceId:decisions(['u1','u2'])};
 const out=await fixture(response).run(captured);assert.deepEqual(out.information.map(i=>i.subjectSpeaker),['caregiver','elder']);assert.deepEqual(out.information.map(i=>i.evidencePairs[0].evidenceUtteranceIds),[['u1'],['u2']]);assert.doesNotMatch(JSON.stringify(out),/completion|canAskAgain|isDeferred/);
});

test('schema diagnostics include safe field paths in bounded repair, and feedback obeys the input guard',async()=>{
 const f=fixture((_,attempt)=>{const out=result();if(attempt===1)out.information[0].slotAssignments.push(structuredClone(out.information[0].slotAssignments[0]));return out});
 await f.run(input());const details=JSON.parse(f.calls[1].messages[1].content).retry_after_validation_failure.issues;
 assert.ok(details.some(i=>i.path.includes('slotAssignments')));assert.doesNotMatch(JSON.stringify(details),/庭の手入れ/);
 const success=fixture();await success.run(input());const chars=success.calls[0].messages.reduce((n,m)=>n+m.content.length,0);
 const limited=fixture({information:[],decisionsByUtteranceId:decisions()});await assert.rejects(limited.run({...input(),maxInputChars:chars}),code('shared_analysis_input_budget_exceeded'));assert.equal(limited.calls.length,1);
});

test("one applicable slot is sufficient and unused target speech is explicitly completed", async () => {
  const response = result();
  response.information[0].slotAssignments = [slot("current_life_values")];
  response.information[0].evidencePairs = [pair()];
  response.decisionsByUtteranceId = { u1: "used", u2: "used", u3: "no_new_information", u4: "no_new_information" };
  const extracted = await fixture(response).run(input());
  assert.equal(extracted.information[0].slotAssignments.length, 1);
  assert.deepEqual(extracted.unmatchedUtteranceIds, ["u3", "u4"]);
});

test("every target requires a decision; missing, unknown and invalid decisions cannot mean no change", async () => {
  for (const invalid of [{}, { u1: "no_new_information" }, { ...decisions(), foreign: "no_new_information" },
    { ...decisions(), u1: false }, { ...decisions(), u1: "unknown" }]) {
    const f = fixture({ information: [], decisionsByUtteranceId: invalid });
    await assert.rejects(f.run(input()), code("shared_extraction_invalid_schema"));
    assert.equal(f.calls.length, 2);
  }
  const legacy = fixture({ information: [], unmatchedUtteranceIds: [] });
  await assert.rejects(legacy.run(input()), code("shared_extraction_invalid_schema"));
});

test("required decisions use request aliases and normalized results restore original IDs", async () => {
  const captured = input();
  captured.sources.forEach((source, index) => { source.id = `stored-utterance-long-id-${index}`; });
  captured.targetUtteranceIds = captured.sources.map(source => source.id);
  const f = fixture({ information: [], decisionsByUtteranceId: decisions(captured.targetUtteranceIds, "no_new_information") });
  const extracted = await f.run(captured);
  assert.deepEqual(extracted.unmatchedUtteranceIds, captured.targetUtteranceIds);
  const aliases = JSON.parse(f.calls[0].messages[1].content).targetUtteranceIds;
  assert.ok(aliases.every(id => !captured.targetUtteranceIds.includes(id)));
  assert.deepEqual(f.calls[0].format.json_schema.schema.properties.decisionsByUtteranceId.required, aliases);
  assert.equal(Object.hasOwn(extracted, "decisionsByUtteranceId"), false);
});

test("no-change extraction persists its processed range and preserves previously registered information", async () => {
  const database = await sharedDialogueDatabase();
  try {
    await database.reset();
    let captured = await database.store.captureSharedDialogueInput("s");
    const initial = await fixture().run({ sources: captured.sources.slice(0, 4), targetUtteranceIds: ["u1", "u2", "u3", "u4"] });
    await database.store.saveSharedDialogueAnalysis({ ...captured, sources: captured.sources.slice(0, 4),
      analysisConfig: { promptVersion: "no-change-test" }, information: initial.information });
    const before = await database.store.readSharedDialogueSnapshot("s");
    captured = await database.store.captureSharedDialogueInput("s");
    const unchanged = await fixture({ information: [], decisionsByUtteranceId: { u5: "no_new_information" } })
      .run({ sources: captured.sources, targetUtteranceIds: ["u5"], existingInformation: before.current });
    await database.store.saveSharedDialogueAnalysis({ ...captured,
      analysisConfig: { promptVersion: "no-change-test" }, information: unchanged.information });
    const after = await database.store.readSharedDialogueSnapshot("s");
    assert.equal(after.version.processedThroughUtteranceId, "u5");
    assert.equal(after.version.sourceCount, 5);
    assert.equal(after.version.revision, 2);
    assert.deepEqual(after.current, before.current);
    assert.deepEqual(after.history, before.history);
  } finally { await database.close(); }
});
