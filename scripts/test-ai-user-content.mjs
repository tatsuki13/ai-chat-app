import assert from "node:assert/strict";
import { test } from "node:test";
import { tsLoader } from "./test-helpers/load-ts.mjs";

const load = tsLoader();
const { buildAIUserContent, AI_INPUT_TEXT_VERSION } = load("lib/ai/user-content.ts");

test("AI payloads preserve distinct names, participant codes and nested original text", () => {
  const payload = {
    session: { id: "session-12345678", participant_code: "participant-ABC123" },
    utterances: [{ id: "utterance-12345678", text: "田中さんと佐藤さんに相談したい。", speaker: "elder",
      created_at: "2026-10-07T10:00:00.000Z", start_ms: 1234, end_ms: null }],
    recent_context: [{ text: "東京都新宿区西新宿2-8-1、090-1234-5678、taro@example.comです。" }],
    previous_ai_questions: [{ content: "田中さんと佐藤さんには、それぞれ何を伝えたいですか？" }],
    current_sub_slot_states: [{ mainSlotId: "current_life_values", evidenceUtteranceIds: ["utterance-12345678"] }],
  };
  const original = structuredClone(payload);
  assert.deepEqual(JSON.parse(buildAIUserContent(payload)), payload);
  assert.deepEqual(JSON.parse(buildAIUserContent(payload, true)), payload);
  assert.equal(buildAIUserContent(payload, true).includes("\n"), false);
  assert.equal(buildAIUserContent(payload, { compact: true }), buildAIUserContent(payload, true));
  assert.equal(buildAIUserContent(payload, { compact: false }), buildAIUserContent(payload, false));
  assert.deepEqual(payload, original);
  assert.equal(AI_INPUT_TEXT_VERSION, "raw-text-v1");
});

test("serialization preserves quotes, newlines and existing placeholder text without guessing identities", () => {
  const payload = { text: '田中さんは「佐藤さんへ」と話した。\n"quoted" \\path', old: "[氏名]さん", flags: [false, null, 0] };
  assert.deepEqual(JSON.parse(buildAIUserContent(payload)), payload);
});

test("minutes retain original names in both display evidence and structured model evidence", () => {
  const acp = load("lib/acp-mvp.ts");
  const text = "田中さんと佐藤さんと毎朝散歩するのが楽しみです。";
  const utterances = [{ id: "u1", speaker: "elder", text, topic_id: "current_life_values" }];
  const subSlots = acp.createEmptySubSlotStates();
  const selected = subSlots.find(slot => slot.mainSlotId === "current_life_values");
  Object.assign(selected, { evidenceUtteranceIds: ["u1"], completion: "complete", responseState: "answered", depth: "elaborated" });
  const minutes = acp.buildFallbackMinutes(utterances, acp.createEmptySlotStates(), { id: "s" }, subSlots);
  const display = minutes.json.themes.flatMap(theme => theme.aspects.flatMap(aspect => aspect.evidence));
  assert.ok(display.some(item => item.evidenceText === `本人: ${text}`));
  const structured = minutes.json.acp_minutes_llm_input.themes.flatMap(theme => theme.aspects.flatMap(aspect => aspect.evidence));
  assert.ok(structured.some(item => item.evidence === text));
  assert.match(minutes.markdown, /田中さんと佐藤さん/);
  assert.doesNotMatch(JSON.stringify(minutes), /\[氏名\]/);
});

test("legacy chat passes original names to the model and returns them unchanged", async () => {
  const actual = load("lib/ai/provider.ts");
  let captured;
  const reply = "田中さんと佐藤さんを頼りにされているのですね。話しやすいところから続けてください。";
  const route = tsLoader({ "lib/ai/provider.ts": { ...actual, generateLlm: async request => {
    captured = JSON.parse(request.messages[1].content);
    return { content: reply, provider: "ollama" };
  } } })("app/api/chat/route.ts");
  const body = { current_topic: { id: "current_life_values" }, intervention_reason: "manual_reflection",
    recent_transcript: ["田中さんと佐藤さんに頼りたい。"], acpSlots: [{ summary: "田中さんに相談したい。" }] };
  const response = await route.POST(new Request("http://localhost/api/chat", { method: "POST", body: JSON.stringify(body) }));
  assert.equal(response.status, 200);
  assert.deepEqual(captured.recent_transcript, body.recent_transcript);
  assert.deepEqual(captured.acpSlots, body.acpSlots);
  assert.equal((await response.json()).reply, reply);
});
