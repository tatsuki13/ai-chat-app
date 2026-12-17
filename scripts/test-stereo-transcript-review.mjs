import test from 'node:test';
import assert from 'node:assert/strict';
import { tsLoader } from './test-helpers/load-ts.mjs';
const load = tsLoader();
const { groupUtteranceTranscripts, findCrosstalkCandidates } = load('lib/client/stereo-mic/transcript-review.ts');
const { StereoUtteranceSegmenter, DEFAULT_DETECTION_SETTINGS } = load('lib/client/stereo-mic/segmentation.ts');

const item = (id, options = {}) => ({ id, utteranceId: id, channel: 'left', speaker: 'elder',
  firstFrame: 0, endFrame: 32000, sourceSampleRate: 16000, startedAtMs: 0, endedAtMs: 2000,
  speechStartedAtMs: 0, speechEndedAtMs: 1500, reason: 'silence', gainDb: 0, clippedRatio: 0, inputRms: .1,
  transcript: { status: 'done', text: '家族と一緒に暮らしたいです。', attempts: 1 }, ...options });

test('long explanation keeps sub-second pauses and has a stable utterance ID across technical splits', () => {
  const segments = [];
  let next = 0, id = 0;
  const detector = new StereoUtteranceSegmenter({ sampleRate: 16000, mapping: { left: 'elder', right: 'caregiver' },
    settings: DEFAULT_DETECTION_SETTINGS, createId: () => String(++id), onSegment: s => segments.push(s) });
  function push(amplitude, milliseconds) {
    const length = milliseconds * 16;
    detector.push({ left: new Float32Array(length).fill(amplitude), right: new Float32Array(length), firstFrame: next, sampleRate: 16000 }); next += length;
  }
  push(.1, 1000); push(0, 800); push(.1, 2000); push(0, 1200); push(.1, 1000);
  assert.equal(segments.length, 0, 'Natural pauses do not finalize mid-sentence');
  push(0, 1600); assert.equal(segments.length, 1);
  assert.equal(segments[0].speechEndedAtMs, 6000); assert.equal(segments[0].reason, 'silence');
  push(.1, 62000); detector.close();
  const continued = segments.slice(1);
  assert.equal(continued.length, 3); assert.ok(continued.every(s => s.utteranceId === continued[0].utteranceId));
  assert.notEqual(segments[0].utteranceId, continued[0].utteranceId);
  assert.equal(new Set(segments.map(s => s.id)).size, segments.length);
  assert.equal(continued[0].endFrame, continued[1].firstFrame);
  assert.equal(continued[1].endFrame, continued[2].firstFrame);
});
test('summary appends only same-turn continuations in time order and reports incomplete recognition', () => {
  const later = item('b', { utteranceId: 'turn1', speechStartedAtMs: 30000, speechEndedAtMs: 60000, transcript: { status: 'done', text: '家族と過ごしたい。', attempts: 1 } });
  const first = item('a', { utteranceId: 'turn1', transcript: { status: 'done', text: '私は、', attempts: 1 } });
  const anotherSpeaker = item('c', { utteranceId: 'turn1', channel: 'right', speaker: 'caregiver', transcript: { status: 'processing', attempts: 1 } });
  const anotherTurn = item('d', { utteranceId: 'turn2', speechStartedAtMs: 62000, transcript: { status: 'error', attempts: 3 } });
  const grouped = groupUtteranceTranscripts([later, first, anotherSpeaker, anotherTurn]);
  assert.equal(grouped.length, 3); assert.equal(grouped[0].text, '私は、家族と過ごしたい。');
  assert.equal(grouped[0].count, 2); assert.deepEqual(grouped[0].ids, ['a', 'b']);
  assert.equal(grouped[1].pending, 1); assert.equal(grouped[2].errors, 1);
  assert.equal(groupUtteranceTranscripts([item('x', { utteranceId: undefined }), item('y', { utteranceId: undefined })]).length, 2);
});
test('possible bleed requires overlapping time, similar text and original level difference; both inputs remain', () => {
  const items = [item('loud'), item('quiet', { channel: 'right', speaker: 'caregiver', inputRms: .01, gainDb: 24 })];
  const candidates = findCrosstalkCandidates(items);
  assert.equal(candidates.size, 1); assert.equal(candidates.get('quiet').otherId, 'loud');
  assert.equal(candidates.get('quiet').levelDifferenceDb, 20);
  assert.equal(items.length, 2); assert.equal(items[1].transcript.text, items[0].transcript.text);
});
test('unequal simultaneous speech, short backchannels, non-overlapping repeats and missing levels are kept unflagged', () => {
  for (const options of [
    { transcript: { status: 'done', text: '私は病院で過ごしたいです。', attempts: 1 } },
    { speechStartedAtMs: 1600, speechEndedAtMs: 2300 },
    { inputRms: .08 }, { inputRms: undefined },
    { transcript: { status: 'skipped', text: '', attempts: 1 } },
  ]) assert.equal(findCrosstalkCandidates([item('a'), item('b', { channel: 'right', speaker: 'caregiver', inputRms: .01, ...options })]).size, 0);
  assert.equal(findCrosstalkCandidates([item('a', { transcript: { status: 'done', text: 'はい', attempts: 1 } }),
    item('b', { channel: 'right', inputRms: .01, transcript: { status: 'done', text: 'はい', attempts: 1 } })]).size, 0);
});
