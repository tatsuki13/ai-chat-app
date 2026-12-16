// Real-model smoke test: writes only to a dedicated SYNTH-GEMMA26 session.
// Start npm run dev:gemma26 first. No model mocks and no cloud requests.
import assert from 'node:assert/strict';
import nextEnv from '@next/env';
import { randomUUID } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { Client } from 'pg';
import { tsLoader } from './test-helpers/load-ts.mjs';
nextEnv.loadEnvConfig(process.cwd(), true);
const { resolveDatabaseConfig } = tsLoader()('lib/db-config.ts');
const { DISCUSSION_TOPICS } = tsLoader()('lib/acp-mvp.ts');
const config = resolveDatabaseConfig('app', { ...process.env, DB_PROVIDER: 'local', DB_LOCAL_ONLY: '1' });
const origin = 'http://127.0.0.1:3000';
const report = { startedAt: new Date().toISOString(), database: config.target, steps: [] };
const sql = new Client({ connectionString: config.connectionString });
async function api(path, body, method = 'POST') {
  const started = Date.now();
  const response = await fetch(`${origin}/api/${path}`, { method,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(600000) });
  const result = await response.json();
  report.steps.push({ path, status: response.status, elapsedMs: Date.now() - started, result });
  console.info(path, response.status, `${Date.now() - started}ms`);
  return result;
}
try {
  await sql.connect();
  const started = await api('session/start', { participant_code: `SYNTH-GEMMA26-${randomUUID()}`, condition: 'mvp' });
  const id = report.sessionId = started.session.id;
  const first = await api('utterance', { session_id: id, speaker: 'elder', text: '毎朝、庭の花を見るのが楽しみです。', source: 'manual' });
  await api('ai/next-question', { session_id: id, request_id: randomUUID(), current_topic_id: DISCUSSION_TOPICS[0].id });
  // Wait for any background classifier through the normal update API.
  await api('ai/update-slots', { session_id: id, current_topic_id: DISCUSSION_TOPICS[0].id });
  await api(`session/${id}`, { update_current_topic: true, current_topic_id: DISCUSSION_TOPICS[1].id, current_topic_index: 1 }, 'PATCH');
  const second = await api('utterance', { session_id: id, speaker: 'elder', text: '娘と毎週電話で話しています。困ったときは娘に相談します。', source: 'manual' });
  await api(`session/${id}`, { update_current_topic: true, current_topic_id: DISCUSSION_TOPICS[0].id, current_topic_index: 0 }, 'PATCH');
  await api('ai/update-slots', { session_id: id, current_topic_id: DISCUSSION_TOPICS[1].id });
  await api('ai/final-minutes', { session_id: id, request_id: randomUUID(), finalize: false });
  const tables = ['Session', 'SessionUtterance', 'SlotState', 'SlotSubState', 'FinalMinute', 'AIActionEvent'];
  // Table names come from fixed source constants, values are always parameters.
  for (const table of tables) {
    const name = { Session: 'sessions', SessionUtterance: 'utterances', SlotState: 'slot_states', SlotSubState: 'slot_sub_states', FinalMinute: 'final_minutes', AIActionEvent: 'ai_action_events' }[table];
    report[table] = (await sql.query(`SELECT * FROM "${name}" WHERE "${table === 'Session' ? 'id' : 'session_id'}" = $1`, [id])).rows;
  }
  report.utteranceIds = [first.utterance.id, second.utterance.id];
  const question = report.steps.find(step => step.path === 'ai/next-question').result;
  assert.equal(question.question_policy.result_source, 'llm');
  assert.ok(question.suggestion.question);
  assert.equal(second.utterance.topic_id, DISCUSSION_TOPICS[1].id);
  const conflicts = report.steps.filter(step => step.status === 409);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].result.error_code, 'topic_conflict');
  for (const step of report.steps.filter(step => step !== conflicts[0])) assert.equal(step.status, 200);
  assert.equal(report.Session[0].current_topic_index, 1);
  assert.equal(report.SessionUtterance.length, 2);
  for (const utteranceId of report.utteranceIds) {
    assert.ok(report.SlotSubState.some(slot => slot.evidence_utterance_ids.includes(utteranceId)),
      `Missing stored evidence for ${utteranceId}`);
  }
  const minutes = report.FinalMinute[0];
  assert.equal(report.FinalMinute.length, 1);
  assert.equal(minutes.json.acp_minutes_llm_meta.source, 'ollama');
  assert.equal(minutes.json.acp_minutes_llm_meta.llmSucceeded, true);
  assert.equal(minutes.json.acp_minutes_llm_meta.fallbackUsed, false);
  assert.equal(minutes.markdown, report.steps.at(-1).result.final_minutes.markdown);
  report.passed = true;
} catch (error) { report.error = error.message; console.error(error.message); process.exitCode = 1; }
finally {
  await sql.end();
  report.finishedAt = new Date().toISOString();
  await mkdir('logs', { recursive: true });
  await writeFile('logs/gemma26-smoke.json', JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
  console.info('Synthetic evidence: logs/gemma26-smoke.json');
}
