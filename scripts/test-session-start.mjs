import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tsLoader } from './test-helpers/load-ts.mjs';

// Exercise the real route and initial slot writes against an isolated transaction adapter.
function fixture(failureStage) {
 let committed = { sessions: [], slots: [], subSlots: [] }, fail = failureStage;
 const prisma = {
  session: { findFirst: async ({ where }) => committed.sessions.find(row => row.participantCode === where.participantCode) ?? null },
  $transaction: async run => {
   const working = structuredClone(committed);
   const tx = {
    session: { create: async ({ data }) => {
     const row = { ...data, id: 's', startedAt: new Date(0) };
     working.sessions.push(row); return row;
    } },
    slotState: { upsert: async ({ create }) => {
     working.slots.push(create);
     if (fail === 'slots') throw new Error('slot initialization failed');
    } },
    slotSubState: { upsert: async ({ create }) => {
     working.subSlots.push(create);
     if (fail === 'subSlots') throw new Error('sub-slot initialization failed');
    } },
   };
   const result = await run(tx);
   committed = working;
   return result;
  },
 };
 const { POST } = tsLoader({
  'lib/prisma.ts': { prisma },
  'lib/ai/session-profile.ts': { localLlmSessionData: () => ({}) },
 })('app/api/session/start/route.ts');
 return {
  state: () => committed,
  recover: () => { fail = null; },
  start: () => POST(new Request('http://localhost/api/session/start', {
   method: 'POST', body: JSON.stringify({ participant_code: 'retry-participant' }),
  })),
 };
}

for (const stage of ['slots', 'subSlots']) test(`failed ${stage} initialization rolls back the session and allows the same participant code to retry`, async () => {
 const f = fixture(stage), log = console.error;
 console.error = () => {};
 try { assert.equal((await f.start()).status, 500); } finally { console.error = log; }
 assert.deepEqual(f.state(), { sessions: [], slots: [], subSlots: [] });
 f.recover();
 const response = await f.start(), body = await response.json();
 assert.equal(response.status, 200);
 assert.equal(body.session.participant_code, 'retry-participant');
 assert.equal(f.state().sessions.length, 1);
 assert.ok(f.state().slots.length > 0);
 assert.ok(f.state().subSlots.length > 0);
 assert.equal(body.slot_states.length, f.state().slots.length);
 assert.equal((await f.start()).status, 409);
 assert.equal(f.state().sessions.length, 1);
});
