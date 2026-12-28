import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { tsLoader } from './test-helpers/load-ts.mjs';
import { componentFunctions } from './test-helpers/component-functions.mjs';

const page = 'app/session/page.tsx';
const { UtteranceEdits } = tsLoader()('lib/client/utterance-edits.ts');
const original = {
 id: 'utterance', sessionId: 'session', participantCode: 'synthetic', speaker: 'caregiver', text: '認識結果',
 startMs: 1200, endMs: 3400, source: 'local_voice', topicId: 'topic', topicIndex: 2,
 sourceGroupId: 'group', asrProvider: 'local_whisper', asrModel: 'model', remoteStreamId: 'stream',
 remoteTranscriptId: 'transcript', captureEpoch: 3, capturedDuringAiSpeech: false, aiPlaybackIdAtCapture: null,
 firstPartialAt: new Date(1200), finalizedAt: new Date(3500), analysisVersion: 'version',
 createdAt: new Date(3600), updatedAt: new Date(3600),
};
function apiFixture({ ended = false, missing = false } = {}) {
 let row = structuredClone(original);
 const operations = [];
 // Nonverbal records are independent of text edits. Fail on any attempted access.
 const nonverbal = {
  runs: [{ id: 'run', metrics: { processed: 42 } }],
  chunks: [{ runId: 'run', samples: [{ t_ms: 1200, pitch: 4 }] }],
  events: [{ id: 'nod', utteranceId: row.id, tStartMs: 1800, tEndMs: 2000 }],
  summaries: [{ nodCount: 1 }], annotations: [{ targetId: 'nod', revision: 1 }],
  analyses: [{ sourceHash: 'existing', result: { nodCount: 1 } }],
 };
 const tx = new Proxy({
  $queryRaw: async () => { operations.push('lock'); return []; },
  session: { findUnique: async () => ({ endedAt: ended ? new Date() : null }) },
  sessionUtterance: {
   findUnique: async () => missing ? null : structuredClone(row),
   update: async ({ where, data }) => {
    assert.equal(where.id, original.id);
    assert.deepEqual(Object.keys(data), ['text']);
    operations.push('text'); row = { ...row, ...data, updatedAt: new Date(5000) }; return structuredClone(row);
   },
  },
 }, { get(target, key) { assert.ok(!String(key).startsWith('nonverbal'), 'must not access nonverbal records'); return target[key]; } });
 const prisma = new Proxy(tx, { get(target, key) { return key === '$transaction' ? async run => run(tx) : target[key]; } });
 const { PATCH } = tsLoader({
  'lib/prisma.ts': { prisma },
  'lib/acp-store.ts': { resetSlotProcessingAfterUtteranceChange: async (sessionId, ids, transaction) => { assert.equal(sessionId, 'session'); assert.deepEqual(ids, ['utterance']); assert.equal(transaction, tx); operations.push('reset text classification'); } },
  'lib/server/shared-dialogue-background.ts': {
   markSharedAnalysisPending: async (id, transaction) => { assert.equal(id, 'session'); assert.equal(transaction, tx); operations.push('pending text analysis'); },
   scheduleSharedAnalysis: async id => { assert.equal(id, 'session'); operations.push('schedule text analysis'); },
  },
 })('app/api/utterance/[id]/route.ts');
 return { nonverbal, operations, row: () => row, patch: body => PATCH(new Request('http://localhost/api/utterance/utterance', {
  method: 'PATCH', body: JSON.stringify(body),
 }), { params: Promise.resolve({ id: 'utterance' }) }) };
}
test('text-only PATCH preserves all capture fields, identity and nonverbal records and invalidates text analysis', async () => {
 const f = apiFixture(), measurements = structuredClone(f.nonverbal);
 const response = await f.patch({ text: '  訂正した本文\n続きの文章  ' });
 assert.equal(response.status, 200);
 const { utterance } = await response.json();
 assert.equal(utterance.text, '訂正した本文\n続きの文章'); assert.equal(utterance.speaker, original.speaker);
 const { text, updatedAt, ...kept } = f.row(), { text: oldText, updatedAt: oldUpdatedAt, ...before } = original;
 assert.deepEqual(kept, before); assert.equal(text, utterance.text); assert.ok(updatedAt > oldUpdatedAt);
 assert.deepEqual(f.nonverbal, measurements);
 assert.deepEqual(f.operations, ['lock', 'text', 'reset text classification', 'pending text analysis', 'schedule text analysis']);
 // Repeated saves keep the same utterance and measurement associations.
 assert.equal((await f.patch({ text: utterance.text })).status, 200);
 assert.deepEqual(f.nonverbal, measurements); assert.equal(f.row().id, original.id);
});
for (const body of [null, [], {}, { text: '   ' }, { text: 1 }, ...['speaker', 'startMs', 'endMs', 'finalizedAt', 'source', 'topicId', 'id', 'metadata'].map(key => ({ text: '変更', [key]: 'overwrite' }))]) {
 test(`PATCH rejects non-text edits or invalid text: ${JSON.stringify(body)}`, async () => {
  const f = apiFixture(); assert.equal((await f.patch(body)).status, 400);
  assert.deepEqual(f.row(), original); assert.deepEqual(f.operations, []);
 });
}
test('ended or missing sessions cannot update the text', async () => {
 const closed = apiFixture({ ended: true }); assert.equal((await closed.patch({ text: '変更' })).status, 409);
 assert.deepEqual(closed.row(), original); assert.deepEqual(closed.operations, ['lock']);
 const missing = apiFixture({ missing: true }); assert.equal((await missing.patch({ text: '変更' })).status, 404); assert.deepEqual(missing.operations, []);
});
test('the page sends only text and merges the saved text without dropping local recording metadata', async () => {
 const before = { id: 'u', speaker: 'caregiver', text: '前', start_ms: 1200, end_ms: 3400, source_group_id: 'group', finalized_at: 'recorded-time', remote_transcript_id: 'remote', persisted: true };
 let rows = [before], request;
 const g = {
  utteranceEditsRef: { current: new UtteranceEdits() },
  completionState: 'active', sessionRef: { current: { id: 'session' } }, isUnpersistedUtteranceId: () => false,
  setStatusText() {}, setUtterances: run => { rows = run(rows); }, syncUtterancesRef: rows => rows, getAudioAwareSavedStatus: () => '保存済み',
  patchJson: async (path, body) => { request = { path, body }; return { utterance: { id: 'u', text: body.text, updated_at: 'edit-time' } }; },
 };
 componentFunctions(page, ['handleUpdateUtterance', 'updateUtterance'], g);
 await g.handleUpdateUtterance('u', '訂正');
 assert.deepEqual(JSON.parse(JSON.stringify(request)), { path: '/api/utterance/u', body: { text: '訂正' } });
 assert.deepEqual(JSON.parse(JSON.stringify(rows)), [{ ...before, text: '訂正', updated_at: 'edit-time' }]);
});

// Render the real component with controlled hooks so edit failures can be retried.
function bubbleFixture() {
 const state = [], refs = []; let cursor = 0, refCursor = 0;
 const react = {
  useState(initial) { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }]; },
  useRef(initial) { const index = refCursor++; return refs[index] ??= { current: initial }; }, useEffect() {},
 };
 const ui = tsLoader({ react, 'app/session/localized-ui.tsx': { useLocalizedUi: () => node => node } })('app/session/session-ui.tsx');
 const utterance = { id: 'u', speaker: 'caregiver', text: '認識結果', created_at: new Date(0).toISOString() };
 function render(props = {}) { cursor = 0; refCursor = 0; return ui.SpeechBubble({ utterance, editable: true, ...props }); }
 return { render, ui, utterance };
}
function nodes(tree) {
 return React.Children.toArray(tree).flatMap(node => React.isValidElement(node) ? [node, ...nodes(node.props.children)] : []);
}
function button(tree, label) { return nodes(tree).find(node => node.type === 'button' && node.props.children === label); }
test('final text can be edited, failed saves retain the draft, retries and cancellation work without speaker/delete controls', async () => {
 const f = bubbleFixture(), calls = []; let fail = true;
 const props = { onUpdate: async (...args) => { calls.push(args); if (fail) throw new Error('保存エラー'); } };
 let tree = f.render(props); assert.ok(button(tree, '編集')); button(tree, '編集').props.onClick();
 tree = f.render(props); assert.ok(!nodes(tree).some(node => node.type === 'select')); assert.equal(button(tree, '削除'), undefined);
 nodes(tree).find(node => node.type === 'textarea').props.onChange({ target: { value: '訂正した本文' } });
 tree = f.render(props); button(tree, '保存').props.onClick(); await new Promise(resolve => setImmediate(resolve));
 tree = f.render(props); assert.equal(nodes(tree).find(node => node.type === 'textarea').props.value, '訂正した本文');
 assert.ok(nodes(tree).some(node => node.props.children === '保存エラー'));
 fail = false; button(tree, '保存').props.onClick(); await new Promise(resolve => setImmediate(resolve));
 assert.deepEqual(calls, [['u', '訂正した本文'], ['u', '訂正した本文']]);
 tree = f.render(props); assert.ok(button(tree, '編集'));
 button(tree, '編集').props.onClick(); tree = f.render(props); button(tree, '取消').props.onClick();
 tree = f.render(props); button(tree, '編集').props.onClick(); tree = f.render(props);
 assert.equal(nodes(tree).find(node => node.type === 'textarea').props.value, f.utterance.text); assert.equal(calls.length, 2);
});
test('partial transcripts stay read-only and saving is blocked if editing becomes disabled', async () => {
 const f = bubbleFixture(), calls = [], onUpdate = (...args) => { calls.push(args); };
 const live = f.ui.RemoteMicConversationBubble({ editable: true, onUpdate, entry: { kind: 'live', transcript: { role: 'caregiver', status: 'partial', text: '途中' } } });
 assert.notEqual(live.type, f.ui.SpeechBubble); assert.equal(live.props.onUpdate, undefined);
 let tree = f.render({ onUpdate }); button(tree, '編集').props.onClick();
 tree = f.render({ onUpdate, editable: false }); assert.equal(button(tree, '編集'), undefined); assert.ok(!nodes(tree).some(node => node.type === 'textarea'));
 tree = f.render({ onUpdate }); nodes(tree).find(node => node.type === 'textarea').props.onChange({ target: { value: '   ' } });
 tree = f.render({ onUpdate }); assert.equal(button(tree, '保存').props.disabled, true); assert.deepEqual(calls, []);
});
test('cancelling a failed text correction releases dependent actions without saving the draft', async () => {
 const f = bubbleFixture(), edits = new UtteranceEdits();
 const g = { sessionRef: { current: { id: 's' } }, utteranceEditsRef: { current: edits } };
 componentFunctions(page, ['handleCancelUtteranceEdit'], g);
 const props = {
  onUpdate: (id) => edits.save('s', id, async () => { throw new Error('save failed'); }),
  onCancelEdit: g.handleCancelUtteranceEdit,
 };
 // Verify the callback is forwarded through the shared conversation bubble.
 const forwarded = f.ui.RemoteMicConversationBubble({ ...props, editable: true, entry: { kind: 'final', utterance: f.utterance } });
 assert.equal(forwarded.props.onCancelEdit, props.onCancelEdit);
 button(f.render(props), '編集').props.onClick();
 let tree = f.render(props);
 nodes(tree).find(node => node.type === 'textarea').props.onChange({ target: { value: 'unsaved correction' } });
 button(f.render(props), '保存').props.onClick();
 await new Promise(resolve => setImmediate(resolve));
 await assert.rejects(edits.wait('s'), /save failed/);
 button(f.render(props), '取消').props.onClick();
 await edits.wait('s');
 button(f.render(props), '編集').props.onClick();
 tree = f.render(props);
 assert.equal(nodes(tree).find(node => node.type === 'textarea').props.value, f.utterance.text);
});
test('the session page enables editing only during an active session outside blocking operations', () => {
 const source = ts.createSourceFile(page, readFileSync(page, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
 let expression;
 function walk(node) { if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === 'SharedRemoteMicConversationBubble') expression = node.attributes.properties.find(p => p.name?.text === 'editable')?.initializer.expression.getText(source); ts.forEachChild(node, walk); }
 walk(source); assert.ok(expression);
 const run = values => vm.runInNewContext(expression, values);
 const active = { session: { id: 's', ended_at: null }, completionState: 'active', busyAction: null };
 assert.equal(run(active), true);
 for (const update of [{ session: null }, { session: { id: 's', ended_at: 'ended' } }, { completionState: 'generating_minutes' }, { busyAction: 'next_question' }]) assert.equal(run({ ...active, ...update }), false);
});
