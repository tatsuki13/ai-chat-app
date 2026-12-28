import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tsLoader } from './test-helpers/load-ts.mjs';
import { componentFunctions } from './test-helpers/component-functions.mjs';

const { UtteranceEdits } = tsLoader()('lib/client/utterance-edits.ts');
const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const page = 'app/session/page.tsx';

function pageFixture() {
 let row = { id: 'u', speaker: 'elder', text: '訂正前', updated_at: '2026-12-28T00:00:01Z' }, visible = [row];
 const operations = [];
 const g = {
  utteranceEditsRef: { current: new UtteranceEdits() }, sessionRef: { current: { id: 's' } }, completionState: 'active',
  isUnpersistedUtteranceId: () => false, setStatusText() {}, setUtterances: run => { visible = run(visible); }, syncUtterancesRef: rows => rows,
  getAudioAwareSavedStatus: () => '', stereoInputRef: { current: null }, voiceInputServiceRef: { current: null }, pendingVoiceChunksRef: { current: new Set() },
  commitLocalPendingUtterances: async () => { operations.push('commit'); }, withTranscriptDrain: async ({ run }) => run(),
  refreshPersistedConversation: async () => { operations.push('refresh'); visible = [row]; },
  TranscriptDrainError: class extends Error {}, compareUtterancesByTime: (a, b) => a.id.localeCompare(b.id),
  updateUtterance: async (_, text) => { operations.push('save'); row = { ...row, text, updated_at: '2026-12-28T00:00:02Z' }; return row; },
  session: { id: 's' }, busyAction: null, currentTopic: { id: 't', slot_name: 'topic', title: 'topic' }, currentTopicIndex: 0,
  clearPromptRestoreTimeout() {}, isRestorablePrompt: () => false, restorablePromptPanelRef: { current: null }, promptPanel: null,
  setBusyAction() {}, setPromptPanel() {}, getPendingPrompt: () => ({}), setDeveloperSlotClassificationDebug() {},
  cancelActiveAiSpeechPlayback: async () => {}, setDeveloperSlotStates() {}, setDeveloperSlotControl() {},
  postJson: async () => { operations.push(`check:${row.text}`); return { slot_states: [], slot_control: {} }; },
  decideConversationAction: () => ({ type: 'continue', reason: 'check' }), showTemporaryErrorPrompt: prompt => { operations.push(prompt.body); },
 };
 componentFunctions(page, ['handleUpdateUtterance', 'withPersistedConversation', 'waitForUtteranceEdits', 'mergeUtterances', 'handleAction'], g);
 return { g, operations, row: () => row, visible: () => visible };
}
for (const action of ['question', 'topic', 'minutes']) test(`${action} waits for an in-flight text correction before reading the conversation`, async () => {
 const f = pageFixture(), gate = deferred(), save = f.g.updateUtterance;
 f.g.updateUtterance = async (...args) => { await gate.promise; return save(...args); };
 const edit = f.g.handleUpdateUtterance('u', '訂正後');
 let observed;
 const run = f.g.withPersistedConversation('s', async () => { observed = f.row().text; f.operations.push(action); });
 await tick(); assert.deepEqual(f.operations, []); assert.equal(observed, undefined);
 gate.resolve(); await Promise.all([edit, run]);
 assert.equal(observed, '訂正後'); assert.deepEqual(f.operations, ['save', 'commit', 'refresh', action]);
 assert.equal(f.visible()[0].text, '訂正後');
});
test('end checks also wait for edits and show the retry instruction after a failed save', async () => {
 const f = pageFixture(), gate = deferred(), save = f.g.updateUtterance;
 f.g.updateUtterance = async (...args) => { await gate.promise; return save(...args); };
 const edit = f.g.handleUpdateUtterance('u', '訂正後'), check = f.g.handleAction('check_end');
 await tick(); assert.deepEqual(f.operations, []);
 gate.resolve(); await Promise.all([edit, check]); assert.deepEqual(f.operations, ['save', 'check:訂正後']);
 f.operations.length = 0; f.g.updateUtterance = async () => { throw new Error('failed'); };
 await assert.rejects(f.g.handleUpdateUtterance('u', '次の訂正'));
 await f.g.handleAction('check_end'); assert.equal(f.operations.length, 1); assert.match(f.operations[0], /保存を再試行/);
});
test('failed edits block dependent actions even after settling, then a successful retry releases the barrier', async () => {
 const f = pageFixture(), save = f.g.updateUtterance;
 f.g.updateUtterance = async () => { throw new Error('synthetic write failure'); };
 await assert.rejects(f.g.handleUpdateUtterance('u', '訂正後'), /write failure/);
 for (let attempt = 0; attempt < 2; attempt++) {
  await assert.rejects(f.g.withPersistedConversation('s', async () => assert.fail('must not generate with unsaved edits')), /保存を再試行/);
 }
 assert.equal(f.row().text, '訂正前'); assert.deepEqual(f.operations, []);
 f.g.updateUtterance = save; await f.g.handleUpdateUtterance('u', '訂正後');
 await f.g.withPersistedConversation('s', async () => assert.equal(f.row().text, '訂正後'));
});
test('edits started while transcript draining are also awaited before the final refresh', async () => {
 const f = pageFixture(), drain = deferred(), saving = deferred(), save = f.g.updateUtterance;
 f.g.withTranscriptDrain = async ({ run }) => { await drain.promise; return run(); };
 const run = f.g.withPersistedConversation('s', async () => f.operations.push('question'));
 await tick();
 f.g.updateUtterance = async (...args) => { await saving.promise; return save(...args); };
 const edit = f.g.handleUpdateUtterance('u', '訂正後'); drain.resolve(); await tick();
 assert.deepEqual(f.operations, ['commit']);
 saving.resolve(); await Promise.all([run, edit]);
 assert.deepEqual(f.operations, ['commit', 'save', 'refresh', 'question']);
});
test('pending or failed saves in another session do not block the current session', async () => {
 const edits = new UtteranceEdits(), gate = deferred();
 const old = edits.save('old', 'u', () => gate.promise);
 await edits.wait('new'); gate.resolve(); await old;
 await assert.rejects(edits.save('old', 'u', async () => { throw new Error('old failure'); }), /old failure/);
 await edits.wait('new');
 const f = pageFixture(), pending = deferred();
 const saved = f.g.utteranceEditsRef.current.save('s', 'u', () => pending.promise);
 const waiting = f.g.withPersistedConversation('s', async () => assert.fail('session changed'));
 await tick(); f.g.sessionRef.current = { id: 'new' }; pending.resolve(); await saved;
 await assert.rejects(waiting, /セッションが切り替わりました/);
});
test('successive edits of one utterance serialize and the barrier includes queued retries', async () => {
 const edits = new UtteranceEdits(), gate = deferred(), writes = [];
 const first = edits.save('s', 'u', async () => { writes.push('first'); await gate.promise; });
 const second = edits.save('s', 'u', async () => { writes.push('second'); });
 let done = false; const waiting = edits.wait('s').then(() => { done = true; });
 await tick(); assert.deepEqual(writes, ['first']); assert.equal(done, false);
 gate.resolve(); await Promise.all([first, second, waiting]); assert.deepEqual(writes, ['first', 'second']); assert.equal(done, true);
});
test('cancellation only clears the chosen settled failure and cannot bypass an in-flight save', async () => {
 const edits = new UtteranceEdits();
 for (const [session, id] of [['s', 'u'], ['s', 'v'], ['other', 'u']]) {
  await assert.rejects(edits.save(session, id, async () => { throw new Error(`${session}:${id}`); }));
 }
 edits.cancel('s', 'u');
 await assert.rejects(edits.wait('s'), /s:v/);
 await assert.rejects(edits.wait('other'), /other:u/);
 edits.cancel('s', 'v'); await edits.wait('s');
 const gate = deferred();
 const saving = edits.save('s', 'u', async () => { await gate.promise; throw new Error('pending failure'); });
 edits.cancel('s', 'u'); gate.resolve();
 await assert.rejects(saving, /pending failure/);
 await assert.rejects(edits.wait('s'), /pending failure/);
 edits.cancel('s', 'u'); await edits.wait('s');
});
test('old polls cannot revert an edited utterance, including missing incoming timestamps and source-group deduplication', () => {
 const f = pageFixture();
 const edited = { ...f.row(), text: '訂正後', source_group_id: 'group', updated_at: '2026-12-28T00:00:03Z' };
 for (const updated_at of ['2026-12-28T00:00:01Z', undefined, 'invalid']) {
  const merged = f.g.mergeUtterances([edited], [{ ...edited, text: '訂正前', updated_at }]);
  assert.equal(merged.length, 1); assert.equal(merged[0].text, '訂正後'); assert.equal(merged[0].updated_at, edited.updated_at);
 }
 const newest = { ...edited, text: '別画面からの新しい訂正', updated_at: '2026-12-28T00:00:04Z' };
 assert.equal(f.g.mergeUtterances([edited], [newest])[0].text, newest.text);
 const local = { id: 'local-u', text: '未保存', persisted: false, source_group_id: 'group' };
 const persisted = f.g.mergeUtterances([local], [edited]); assert.equal(persisted.length, 1); assert.equal(persisted[0].id, edited.id);
});

// Real route + real classification reset, backed by a transactional in-memory adapter.
// Reads/writes outside the transaction and any nonverbal model access fail immediately.
function transactionFixture(failAt) {
 const original = {
  utterance: { id: 'u', sessionId: 's', speaker: 'elder', text: 'before', startMs: 10, endMs: 20, source: 'local_voice', createdAt: new Date(0), updatedAt: new Date(0) },
  states: [{ id: 'only', evidenceUtteranceIds: ['u'], completion: 'filled' }, { id: 'other', evidenceUtteranceIds: ['u', 'v'], completion: 'filled' }],
  ai: { lastProcessedUtteranceId: 'u', processingStatus: 'ready' }, slot: { lastProcessedUtteranceId: 'u', processingStatus: 'ready' }, job: { status: 'ready' },
 };
 let committed = structuredClone(original), working; const operations = [];
 const check = step => { operations.push(step); if (step === failAt) throw new Error(`synthetic ${step} failure`); };
 const tx = {
  $queryRaw: async () => [], session: { findUnique: async () => ({ endedAt: null }) },
  sessionUtterance: {
   update: async ({ data }) => { check('text'); return working.utterance = { ...working.utterance, ...data, updatedAt: new Date(1000) }; },
   delete: async () => { check('delete'); const row = working.utterance; working.utterance = null; return row; },
  },
  slotSubState: {
   findMany: async () => structuredClone(working.states),
   update: async ({ where, data }) => { check('evidence'); Object.assign(working.states.find(row => row.id === where.id), data); },
  },
  aIProcessingState: { updateMany: async ({ data }) => { check('ai cursor'); Object.assign(working.ai, data); } },
  slotProcessingState: { updateMany: async ({ data }) => { check('slot cursor'); Object.assign(working.slot, data); } },
 };
 const prisma = new Proxy({
  sessionUtterance: { findUnique: async () => structuredClone(committed.utterance) },
  $transaction: async run => { working = structuredClone(committed); const result = await run(tx); committed = working; return result; },
 }, { get(target, name) { if (!(name in target)) assert.fail(`unexpected root database access: ${String(name)}`); return target[name]; } });
 const route = tsLoader({
  'lib/prisma.ts': { prisma }, 'lib/ai/session-profile.ts': {},
  'lib/server/shared-dialogue-background.ts': {
   markSharedAnalysisPending: async (_, client) => { assert.equal(client, tx); check('shared job'); working.job.status = 'pending'; },
   scheduleSharedAnalysis: async () => { operations.push('schedule'); },
  },
 })('app/api/utterance/[id]/route.ts');
 return { original, committed: () => committed, operations, async run(method = 'PATCH') {
  return route[method](new Request('http://localhost/api/utterance/u', { method, ...(method === 'PATCH' ? { body: JSON.stringify({ text: 'after' }) } : {}) }), { params: Promise.resolve({ id: 'u' }) });
 } };
}
for (const method of ['PATCH', 'DELETE']) for (const stage of ['evidence', 'ai cursor', 'slot cursor', 'shared job']) test(`${method} rolls back the text and all text-analysis state when ${stage} fails`, async () => {
 const f = transactionFixture(stage), error = console.error; console.error = () => {};
 try { assert.equal((await f.run(method)).status, 500); } finally { console.error = error; }
 assert.deepEqual(f.committed(), f.original); assert.ok(!f.operations.includes('schedule'));
});
test('text and every classification invalidation commit together before background analysis is scheduled', async () => {
 const f = transactionFixture(); assert.equal((await f.run()).status, 200);
 const result = f.committed(); assert.equal(result.utterance.text, 'after'); assert.equal(result.utterance.startMs, 10); assert.equal(result.utterance.endMs, 20);
 assert.deepEqual(result.states[0].evidenceUtteranceIds, []); assert.equal(result.states[0].completion, 'none');
 assert.deepEqual(result.states[1].evidenceUtteranceIds, ['v']);
 assert.equal(result.ai.lastProcessedUtteranceId, null); assert.equal(result.slot.lastProcessedUtteranceId, null); assert.equal(result.job.status, 'pending');
 assert.equal(f.operations.at(-1), 'schedule');
});
