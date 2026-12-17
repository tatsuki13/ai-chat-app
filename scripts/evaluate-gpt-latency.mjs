// Opt-in: sends only the fixed fictional text below through the configured GPT routes.
// Creates dedicated local test sessions; never reads any existing participant's transcript.
import { writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import nextEnv from '@next/env';
nextEnv.loadEnvConfig(process.cwd(), true);
const base = 'http://127.0.0.1:3000';
const script = [
  ['elder', '朝は七時に起きて、朝食の後に近くの公園を散歩しています。雨の日は家で本を読みます。'],
  ['caregiver', '夕食は家族で一緒に食べています。本人が散歩から帰ったら、お茶を飲みながら話を聞いています。'],
  ['elder', 'これからも自分のペースで散歩を続けたいです。家族と夕食を食べる時間も大切にしたいです。'],
  ['caregiver', '散歩の時間は本人の希望を聞いて決めています。出かけるときは、帰る時間を一緒に確認しています。'],
];
const results = [];
async function call(path, body, method = 'POST') {
  const started = performance.now();
  try {
    const response = await fetch(new URL(path, base), { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(190000) });
    const data = await response.json(); return { status: response.status, elapsedMs: Math.round(performance.now() - started), data };
  } catch (error) { return { status: null, elapsedMs: Math.round(performance.now() - started), error: error.message }; }
}
async function setup(round) {
  const created = await call('/api/session/start', { participant_code: `GPT-LATENCY-SYNTHETIC-${Date.now()}-${round}`, condition: 'synthetic-gpt-latency' });
  if (created.status !== 200) throw new Error('Could not create synthetic GPT test session');
  const session = created.data.session;
  const started = await call(`/api/session/${session.id}`, { start_dialogue: true }, 'PATCH');
  if (started.status !== 200) throw new Error('Could not start synthetic GPT test session');
  for (const [speaker, text] of script) {
    const saved = await call('/api/utterance', { session_id: session.id, speaker, text, source: 'manual', topicId: session.current_topic_id, topicIndex: 0 });
    if (saved.status !== 200) throw new Error('Could not save synthetic GPT test text');
  }
  return session;
}
for (let round = 1; round <= 3; round++) {
  const session = await setup(round);
  for (const kind of ['next-question', 'final-minutes']) {
    const requestId = randomUUID();
    const result = await call(`/api/ai/${kind}`, { request_id: requestId, session_id: session.id, current_topic_id: session.current_topic_id, finalize: false });
    const record = { round, kind, sessionId: session.id, requestId, status: result.status, elapsedMs: result.elapsedMs,
      success: result.status === 200 && result.data?.request_status === 'completed', error: result.error ?? result.data?.error ?? null,
      data: result.data ?? null };
    results.push(record);
    console.log(JSON.stringify({ round, kind, status: record.status, elapsedMs: record.elapsedMs, success: record.success, error: record.error }));
    await writeFile('/tmp/gpt-latency-evaluation.json', JSON.stringify({ kind: 'synthetic_configured_GPT_HTTP_latency', dialogueModel: process.env.OPENAI_DIALOGUE_MODEL || 'gpt-6.1-terra', minutesModel: process.env.OPENAI_MINUTES_MODEL || 'gpt-6.1-terra', script, results,
      limits: ['HTTP latency includes local DB and classification work', 'Three trials are exploratory, not a robust latency distribution', 'No human medical dialogue or user audio is used', 'Report does not measure OpenAI server CPU/memory or human-rated question/minutes quality'] }, null, 2) + '\n');
  }
}
