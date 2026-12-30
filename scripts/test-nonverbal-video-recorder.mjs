import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { tsLoader } from './test-helpers/load-ts.mjs';
const { CameraVideoRecorder } = tsLoader()('lib/client/nonverbal/video-recorder.ts');
async function fixture(t, { failChunks = false, failStart = false } = {}) {
  const before = { MediaRecorder: globalThis.MediaRecorder, MediaStream: globalThis.MediaStream, fetch: globalThis.fetch };
  let instance, now = 1000; const calls = [], states = [];
  class FakeRecorder {
    static isTypeSupported(type) { return type.startsWith('video/webm'); }
    state = 'inactive';
    constructor(stream) { instance = this; assert.equal(stream.getAudioTracks().length, 0); }
    start() { this.state = 'recording'; queueMicrotask(() => this.onstart?.()); }
    data(value) { this.ondataavailable?.({ data: new Blob([value]) }); }
    stop() { this.state = 'inactive'; setImmediate(() => { this.data('final'); this.onstop?.(); }); }
  }
  globalThis.MediaRecorder = FakeRecorder;
  globalThis.MediaStream = class { constructor(tracks) { this.tracks = tracks; } getAudioTracks() { return []; } };
  globalThis.fetch = async (url, options) => {
    const body = options.body instanceof Blob ? await options.body.text() : JSON.parse(options.body); calls.push({ url, body });
    if (failChunks && url.includes('/chunks') || failStart && url.endsWith('/video')) return Response.json({ error: 'synthetic disk failure' }, { status: 503 });
    return Response.json({ video: { status: body?.failed ? 'failed' : body?.reason === 'page_hidden' ? 'interrupted' : 'completed' } });
  };
  const recorder = CameraVideoRecorder.start({ runId: 'synthetic', stream: { getVideoTracks: () => [{ readyState: 'live' }] }, time: () => now, notify: value => states.push(value) });
  t.after(async () => { await recorder.close(); for (const [key, value] of Object.entries(before)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; } });
  await tick();
  return { recorder, instance, calls, states, setNow: value => now = value };
}
test('flushes final video bytes before finalizing and close is idempotent', async t => {
  const env = await fixture(t); env.instance.data('first'); env.setNow(2000);
  const first = env.recorder.close(); assert.equal(env.recorder.close(), first); await first;
  assert.deepEqual(env.calls.filter(c => c.url.includes('/chunks')).map(c => c.body), ['first', 'final']);
  const finish = env.calls.at(-1); assert.ok(finish.url.endsWith('/finish')); assert.equal(finish.body.chunkCount, 2); assert.equal(finish.body.tEndMs, 2000); assert.equal(env.states.at(-1).status, 'saved');
});
test('a failed chunk upload never reports video saved', async t => {
  const env = await fixture(t, { failChunks: true }); env.instance.data('first'); await tick(); await env.recorder.close();
  assert.equal(env.states.at(-1).status, 'failed'); assert.ok(env.states.at(-1).error); assert.equal(env.calls.at(-1).body.failed, true);
});
test('initialization failure stops the recorder and reports failure without hanging', async t => {
  const env = await fixture(t, { failStart: true }); await env.recorder.close();
  assert.equal(env.instance.state, 'inactive'); assert.equal(env.states.at(-1).status, 'failed');
});
test('hidden page saves the final bytes with interrupted status', async t => {
  const env = await fixture(t); await env.recorder.close('page_hidden');
  assert.equal(env.states.at(-1).status, 'interrupted'); assert.equal(env.calls.at(-1).body.reason, 'page_hidden');
});
