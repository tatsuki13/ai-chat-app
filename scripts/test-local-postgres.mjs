import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { NextResponse } from "next/server.js";
import { Client } from "pg";
import { tsLoader } from "./test-helpers/load-ts.mjs";
import { testDatabaseConfig, verifyTestDatabase } from "./test-helpers/local-postgres.mjs";

const config = testDatabaseConfig();
await verifyTestDatabase(config);

test("PG17 has the complete migration history and rejects incorrect credentials", async () => {
  const client = new Client({ connectionString: config.connectionString, connectionTimeoutMillis: 3000 });
  await client.connect();
  try {
    const { rows } = await client.query('SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL');
    assert.deepEqual(rows.map(row => row.migration_name).sort(),
      readdirSync("prisma/migrations", { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort());
  } finally {
    await client.end();
  }
  const badURL = new URL(config.connectionString);
  badURL.password = randomUUID();
  // Deliberately provide a cloud default to prove the authentication failure uses the selected local endpoint.
  const badConfig = testDatabaseConfig({ ...process.env, LOCAL_DATABASE_URL: badURL.toString(),
    DATABASE_URL: "postgresql://unused:unused@never-connect.invalid/acp_test" });
  const rejected = new Client({ connectionString: badConfig.connectionString, connectionTimeoutMillis: 3000 });
  try {
    await assert.rejects(rejected.connect(), { code: "28P01" });
  } finally {
    await rejected.end();
  }
});

test("real PostgreSQL persists Japanese speech, questions, slot progress and minutes through ACP handlers", async () => {
  const usesOllama = existsSync("lib/ai/provider.ts");
  Object.assign(process.env, {
    OPENAI_API_KEY: "fixture-no-network", LLM_PROVIDER: usesOllama ? "ollama" : "openai",
    LLM_DIALOGUE_PROVIDER: usesOllama ? "ollama" : "openai", LLM_MINUTES_PROVIDER: usesOllama ? "ollama" : "openai",
    LLM_LOCAL_ONLY: usesOllama ? "1" : "0", OLLAMA_DIALOGUE_MODEL: "qwen3.5:4b", OLLAMA_MINUTES_MODEL: "qwen3.5:9b",
    ACP_MINUTES_MODE: "single", ACP_SHARED_CONTEXT: "0",
  });
  const operations = [];
  const deferred = [];
  let utteranceId;
  let topicId;
  let evidenceText;

  function inference({ messages, schema, format }) {
    const payload = JSON.parse(messages[1].content);
    if (schema) {
      operations.push("minutes");
      const themes = Object.fromEntries(schema.properties.narratives.required.map(id => [id, {
        currentThought: null, background: null, conditions: [], uncertainties: [], tensions: [], confirmationNeeded: [],
      }]));
      const sourceId = payload.acp_minutes_input.themes.flatMap(theme => theme.aspects.flatMap(aspect => aspect.evidence.map(item => item.sourceUtteranceId))).find(Boolean);
      themes[topicId].currentThought = { text: "日常の楽しみとして庭の花を見る時間を大切にしている。", sourceUtteranceIds: [sourceId], sourceAspectIds: [] };
      return { overall_summary: { core_values: [], cross_theme_connections: [], undecided_things: [] }, narratives: themes };
    }
    if (Array.isArray(payload.conversation_log)) {
      operations.push("slots");
      // Ollama classification uses request-local aliases rather than stored IDs.
      const firstUtterance = payload.conversation_log.find(item => item.text === evidenceText);
      return {
        classifications: firstUtterance ? [{
          mainSlotId: topicId, subSlotId: "hobby_or_joy", relevantMentionPresent: true, responsePresent: true,
          specificContentPresent: true, reasonPresent: false, conditionPresent: false, examplePresent: false,
          ambiguityPresent: false, conflictPresent: false, responseMeaning: "preference_expressed",
          evidenceType: "direct_elder_statement", evidenceUtteranceIds: [firstUtterance.id],
        }] : [],
        ...(format?.properties?.unmatchedByUtteranceId
          ? { unmatchedByUtteranceId: Object.fromEntries(payload.conversation_log.map(item => [item.id, item.id !== firstUtterance?.id])) }
          : { unmatchedUtteranceIds: payload.conversation_log.filter(item => item.id !== firstUtterance?.id).map(item => item.id) }),
      };
    }
    operations.push("question");
    return {
      slot_updates: [], unmatchedUtteranceIds: (payload.unprocessed_utterances ?? []).map(item => item.id),
      next_action: {
        type: "ask_question", current_topic_id: topicId, selected_slot_id: null, question_type: "values",
        source_type: "utterance", evidence_utterance_ids: [utteranceId], support_for_utterance_id: null, transition_phrase: "",
        question: "庭の花を見る時間のどのようなところが好きですか？",
        decision_reason: "question_generated", model_reported_reason: "花を見る時間に関する本人の価値観を尋ねるため。",
      },
    };
  }

  const load = tsLoader({
    "next/server": { NextResponse, after: fn => deferred.push(fn) },
    "lib/ai/client.ts": {
      getDialogueOpenAIModel: () => "mock-dialogue", getMinutesOpenAIModel: () => "mock-minutes",
      getDefaultOpenAITimeoutMs: () => 1000,
      createOpenAIClient: () => {
        assert.equal(usesOllama, false, "Ollama must not invoke OpenAI");
        return { chat: { completions: { create: async body => ({ choices: [{ message: {
          content: JSON.stringify(inference({ messages: body.messages, schema: body.response_format.json_schema?.schema })),
        } }] }) } } };
      },
    },
    ...(usesOllama ? { "node:http": {
      Agent: class {},
      request(url, _options, receive) {
        assert.equal(url.origin, "http://127.0.0.1:11434");
        const request = new EventEmitter();
        request.end = body => {
          const data = JSON.parse(body);
          assert.match(data.model, /:local$/);
          let response;
          if (url.pathname === "/api/show") response = { model_info: { "general.architecture": "fixture" } };
          else if (url.pathname === "/api/generate") {
            assert.equal(data.keep_alive, 0);
            operations.push("unload");
            response = { done: true, done_reason: "unload" };
          } else {
            assert.equal(url.pathname, "/api/chat");
            const result = inference({
              messages: data.messages, schema: data.format?.properties?.narratives ? data.format : undefined, format: data.format,
            });
            response = { done: true, message: { content: JSON.stringify(
              data.format?.properties?.next_action && !data.format.properties.slot_updates
                ? { next_action: result.next_action } : result,
            ) } };
          }
          receive({ statusCode: 200, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify(response)); } });
        };
        return request;
      },
    } } : {}),
  });

  const { prisma } = load("lib/prisma.ts");
  const sql = new Client({ connectionString: config.connectionString, connectionTimeoutMillis: 3000 });
  let sessionId;
  const post = async (route, body) => {
    const { POST } = load(`app/api/${route}/route.ts`);
    const response = await POST(new Request(`http://localhost/api/${route}`, {
      method: "POST", body: JSON.stringify(body),
    }));
    assert.equal(response.status, 200, `${route}: ${response.status}`);
    return response.json();
  };

  try {
    await sql.connect();
    const [{ database, port }] = await prisma.$queryRaw`SELECT current_database() AS database, inet_server_port() AS port`;
    assert.deepEqual({ database, port }, { database: "acp_test", port: 55432 });
    const started = await post("session/start", { participant_code: `SYNTH-${randomUUID()}`, condition: "mvp" });
    sessionId = started.session.id;
    topicId = started.session.current_topic_id;
    evidenceText = "毎朝、庭の花を見るのが楽しみです。";
    const saved = await post("utterance", { session_id: sessionId, speaker: "elder", text: evidenceText });
    utteranceId = saved.utterance.id;
    const { GET } = load("app/api/session/[id]/route.ts");
    const detail = await GET(new Request("http://localhost"), { params: Promise.resolve({ id: sessionId }) });
    assert.equal(detail.status, 200);
    assert.equal((await detail.json()).utterances.find(item => item.id === utteranceId).text, evidenceText);

    const changedCode = `SYNTH-${randomUUID()}`;
    await sql.query("UPDATE sessions SET participant_code = $1 WHERE id = $2", [changedCode, sessionId]);
    const view = await sql.query("SELECT participant_code, text FROM session_utterances_with_participant WHERE utterance_id = $1", [utteranceId]);
    assert.deepEqual(view.rows, [{ participant_code: changedCode, text: evidenceText }]);
    const trigger = await prisma.sessionUtterance.findUnique({ where: { id: utteranceId } });
    assert.equal(trigger.participantCode, changedCode);

    const { withConversationLock } = load("lib/server/conversation-write.ts");
    await assert.rejects(withConversationLock(sessionId, async tx => {
      await assert.rejects(sql.query("SELECT id FROM sessions WHERE id = $1 FOR UPDATE NOWAIT", [sessionId]), { code: "55P03" });
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${sessionId}))`;
      const { rows: [held] } = await sql.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired", [sessionId]);
      assert.equal(held.acquired, false);
      await tx.sessionUtterance.update({ where: { id: utteranceId }, data: { text: "rolled back" } });
      throw new Error("intentional rollback");
    }), /intentional rollback/);
    const unlocked = await sql.query("SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired", [sessionId]);
    assert.equal(unlocked.rows[0].acquired, true);
    assert.equal((await prisma.sessionUtterance.findUnique({ where: { id: utteranceId } })).text, evidenceText);

    const slot = await post("ai/update-slots", { session_id: sessionId, current_topic_id: topicId });
    assert.equal(slot.processed_through_utterance_id, utteranceId);
    assert.equal(slot.slot_update_outcome, "updated");
    const storedSlot = await prisma.slotSubState.findFirst({
      where: { sessionId, mainSlotId: topicId, subSlotId: "hobby_or_joy" },
    });
    assert.equal(storedSlot.responseState, "answered");
    assert.ok(storedSlot.evidenceUtteranceIds.includes(utteranceId));
    const requestId = randomUUID();
    const body = { session_id: sessionId, current_topic_id: topicId, request_id: requestId };
    const result = await post("ai/next-question", body);
    assert.equal(result.request_status, "completed");
    assert.equal((await post("ai/next-question", body)).idempotent_replay, true);
    assert.equal(operations.filter(value => value === "question").length, 1);
    for (const work of deferred.splice(0)) await work();

    // Leave new speech to exercise slot catch-up before final minutes and, in the merged build, unloading the Ollama dialogue model.
    await post("utterance", { session_id: sessionId, speaker: "elder", text: "晴れた日は庭の椅子に座ります。" });
    const minutes = await post("ai/final-minutes", { ...body, request_id: randomUUID(), finalize: true });
    assert.equal(minutes.request_status, "completed");
    const stored = await prisma.finalMinute.findUnique({ where: { id: minutes.final_minutes.id } });
    assert.equal(stored.markdown, minutes.final_minutes.markdown);
    assert.equal(stored.json.acp_minutes_llm_meta.source, usesOllama ? "ollama" : "openai");
    assert.equal(stored.json.acp_minutes_llm_meta.narrativeGenerationStatus, "success");
    assert.equal((await prisma.session.findUnique({ where: { id: sessionId } })).endedAt instanceof Date, true);
    assert.ok(operations.indexOf("slots") < operations.indexOf("minutes"));
    if (usesOllama) assert.deepEqual(operations.slice(-3), ["slots", "unload", "minutes"]);
  } finally {
    try {
      if (sessionId) await prisma.session.delete({ where: { id: sessionId } });
    } finally {
      await Promise.all([prisma.$disconnect(), sql.end()]);
    }
  }
});
