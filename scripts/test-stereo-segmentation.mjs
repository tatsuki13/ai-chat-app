import test from 'node:test';
import assert from 'node:assert/strict';
import { tsLoader } from './test-helpers/load-ts.mjs';
const load = tsLoader();
const { StereoUtteranceSegmenter, StereoNoiseCalibration, DEFAULT_DETECTION_SETTINGS, effectiveThresholds } = load('lib/client/stereo-mic/segmentation.ts');
const { DEFAULT_CHANNEL_MAPPING, swapChannelMapping } = load('lib/client/stereo-mic/channel-mapping.ts');
const { PcmUtteranceSegmenter, encodePcmWav } = load('lib/remote-mic/local-audio.ts');

function fixture({ rate = 48000, settings = {}, mapping = { ...DEFAULT_CHANNEL_MAPPING } } = {}) {
  const segments = [], activity = [], gaps = [];
  let next = 0, id = 0;
  const detector = new StereoUtteranceSegmenter({ sampleRate: rate, settings: { ...DEFAULT_DETECTION_SETTINGS, silenceMs: 600, ...settings }, mapping,
    onSegment: value => segments.push(value), onActivity: (...args) => activity.push(args), onGap: () => gaps.push(true), createId: () => String(++id) });
  const push = (left, right, milliseconds, chunkSize = 2048) => {
    const count = Math.round(milliseconds * rate / 1000), start = next;
    const make = (amplitude, offset, length) => Float32Array.from({ length }, (_, i) => amplitude * Math.sin(2 * Math.PI * (amplitude === right ? 330 : 220) * (start + offset + i) / rate));
    for (let offset = 0; offset < count; offset += chunkSize) {
      const length = Math.min(chunkSize, count - offset);
      detector.push({ left: make(left, offset, length), right: make(right, offset, length), firstFrame: next, sampleRate: rate });
      next += length;
    }
  };
  return { detector, segments, activity, gaps, push, rate, get next() { return next; }, set next(value) { next = value; } };
}
const duration = segment => (segment.endFrame - segment.firstFrame) / segment.sourceSampleRate;

test('ordinary speech vs faint bleed: only the intended channel emits, with 250ms pre-roll and silence tail', () => {
  const t = fixture();
  t.push(.0002, .0002, 1000); t.push(.12, .001, 500); t.push(0, 0, 800);
  assert.equal(t.segments.length, 1);
  const [item] = t.segments;
  assert.equal(item.channel, 'left'); assert.equal(item.speaker, 'elder'); assert.equal(item.reason, 'silence');
  assert.ok(item.startedAtMs >= 720 && item.startedAtMs <= 760);
  assert.equal(item.speechStartedAtMs, 1000); assert.equal(item.speechEndedAtMs, 1500);
  assert.equal(item.endedAtMs, 2100);
  assert.equal(new DataView(item.wav).getUint32(24, true), 16000);
});
test('quiet acknowledgements and unequal-volume simultaneous speech both survive', () => {
  const t = fixture();
  t.push(.009, .3, 140); t.push(0, 0, 800);
  assert.equal(t.segments.length, 2);
  assert.deepEqual(t.segments.map(s => s.speaker), ['elder', 'caregiver']);
  assert.equal(t.segments[0].speechStartedAtMs, t.segments[1].speechStartedAtMs);
  assert.equal(t.segments[0].speechEndedAtMs, t.segments[1].speechEndedAtMs);
});
test('silence, low steady background, and isolated clicks do not produce utterances', () => {
  const t = fixture();
  t.push(.0008, .001, 3000);
  for (let i = 0; i < 5; i++) { t.push(.8, .8, 20); t.push(0, 0, 200); }
  t.push(0, 0, 800); t.detector.close();
  assert.equal(t.segments.length, 0);
});
test('lowered onset threshold admits quieter speech; start/end hysteresis keeps quiet endings', () => {
  const defaultRun = fixture(); defaultRun.push(.003, 0, 400); defaultRun.detector.close(); assert.equal(defaultRun.segments.length, 0);
  const quietRun = fixture({ settings: { thresholdDb: { left: -60, right: -48 } } });
  quietRun.push(.003, 0, 400); quietRun.detector.close(); assert.equal(quietRun.segments.length, 1);
  const ending = fixture(); ending.push(.04, 0, 200); ending.push(.004, 0, 300); ending.push(0, 0, 800);
  assert.equal(ending.segments.length, 1); assert.equal(ending.segments[0].speechEndedAtMs, 500);
});
test('explicit silence calibration sets independent noise floors and can be reset; mapping swaps are immutable', () => {
  const calibration = new StereoNoiseCalibration(16000);
  const frame = { left: new Float32Array(16000).fill(.001), right: new Float32Array(16000).fill(.002), firstFrame: 0, sampleRate: 16000 };
  assert.equal(calibration.push(frame), null);
  const noiseDb = calibration.push(frame);
  assert.ok(Math.abs(noiseDb.left + 60) < .001); assert.ok(Math.abs(noiseDb.right + 53.9794) < .001);
  assert.equal(calibration.seconds, 2);
  const calibrated = effectiveThresholds({ ...DEFAULT_DETECTION_SETTINGS, noiseDb });
  assert.equal(calibrated.left, -48); assert.ok(calibrated.right > -44 && calibrated.right < -43);
  assert.deepEqual(effectiveThresholds(DEFAULT_DETECTION_SETTINGS), { left: -48, right: -48 });
  assert.deepEqual(swapChannelMapping(DEFAULT_CHANNEL_MAPPING), { left: 'caregiver', right: 'elder' });
  assert.deepEqual(DEFAULT_CHANNEL_MAPPING, { left: 'elder', right: 'caregiver' });
});
test('speech clocks/order follow source frames despite different completion order and irregular delivery', () => {
  const mapping = { left: 'caregiver', right: 'elder' };
  const t = fixture({ mapping });
  t.next = 480000;
  t.push(.1, 0, 1000, 733); t.push(.1, .02, 300, 733); t.push(.1, 0, 800, 733); t.push(0, 0, 800, 733);
  assert.deepEqual(t.segments.map(s => s.channel), ['right', 'left']);
  const sorted = [...t.segments].sort((a, b) => a.startedAtMs - b.startedAtMs);
  assert.equal(sorted[0].channel, 'left'); assert.equal(sorted[0].startedAtMs, 0);
  assert.equal(sorted[1].speechStartedAtMs, 1000);
  assert.equal(sorted[0].firstFrame, 480000);
  assert.equal(sorted[0].endedAtMs, 2700);
});
test('long speech is split continuously; a short final continuation is retained', () => {
  const t = fixture({ settings: { maxDurationMs: 2000 } });
  t.push(.03, .02, 4040, 733); t.detector.close();
  for (const channel of ['left', 'right']) {
    const segments = t.segments.filter(s => s.channel === channel);
    assert.equal(segments.length, 3);
    assert.equal(segments[0].reason, 'max-duration'); assert.equal(segments[2].reason, 'stop');
    assert.equal(segments[0].endFrame, segments[1].firstFrame);
    assert.equal(segments[1].endFrame, segments[2].firstFrame);
    assert.ok(segments.every(s => duration(s) <= 2));
    assert.equal(segments.reduce((count, s) => count + s.endFrame - s.firstFrame, 0), t.next);
  }
});
test('stop/disconnect flushes partial windows exactly once, clears pre-roll and ignores late PCM', () => {
  for (const reason of ['stop', 'disconnect']) {
    const t = fixture();
    t.push(.05, .02, 137, 733); t.detector.close(reason); t.detector.close(reason);
    assert.equal(t.segments.length, 2);
    assert.ok(t.segments.every(s => s.reason === reason && s.endFrame === t.next));
    t.push(.1, .1, 1000); assert.equal(t.segments.length, 2);
  }
});
test('forward gaps split utterances and preserve true time; backward clocks and malformed PCM are rejected', () => {
  const t = fixture(); t.push(.1, 0, 400); t.next += t.rate; t.push(.1, 0, 400); t.detector.close();
  assert.equal(t.gaps.length, 1); assert.equal(t.segments.length, 2);
  assert.equal(t.segments[0].reason, 'gap'); assert.equal(t.segments[1].startedAtMs, 1400);
  const f = fixture(); f.push(.1, 0, 200); f.next = 0;
  assert.throws(() => f.push(.1, 0, 200), /逆行/);
  assert.throws(() => f.detector.push({ firstFrame: 1, left: new Float32Array(4), right: new Float32Array(3), sampleRate: f.rate }), /形式/);
});
test('speaker labels are captured at construction, and settings reject invalid mappings/durations', () => {
  const mapping = { ...DEFAULT_CHANNEL_MAPPING };
  const t = fixture({ mapping }); mapping.left = 'caregiver';
  t.push(.1, 0, 200); t.detector.close(); assert.equal(t.segments[0].speaker, 'elder');
  assert.throws(() => fixture({ mapping: { left: 'elder', right: 'elder' } }));
  assert.throws(() => fixture({ settings: { maxDurationMs: Infinity } }));
});
test('reused PCM16 encoder preserves duration, polarity, amplitude and a speech-like envelope at 44.1/48kHz', () => {
  for (const rate of [44100, 48000]) {
    const samples = Float32Array.from({ length: rate }, (_, i) => {
      const envelope = i < rate / 4 ? .02 : i < rate * .75 ? .3 : .008;
      return envelope * Math.sin(2 * Math.PI * 220 * i / rate);
    });
    const view = new DataView(encodePcmWav(samples, rate));
    assert.equal(view.byteLength, 32044); assert.equal(view.getUint16(22, true), 1); assert.equal(view.getUint32(24, true), 16000);
    const decoded = Array.from({ length: 16000 }, (_, i) => view.getInt16(44 + i * 2, true) / 32768);
    for (const [start, end, amplitude] of [[0, 4000, .02], [4000, 12000, .3], [12000, 16000, .008]]) {
      const rms = Math.sqrt(decoded.slice(start, end).reduce((n, x) => n + x * x, 0) / (end - start));
      assert.ok(Math.abs(rms - amplitude / Math.sqrt(2)) < .001);
      assert.ok(decoded.slice(start, end).some(x => x > 0) && decoded.slice(start, end).some(x => x < 0));
    }
    const t = fixture({ rate }); t.push(.02, .03, 333, 733); t.detector.close();
    assert.equal(new DataView(t.segments[0].wav).getUint32(40, true), Math.floor(t.next / (rate / 16000)) * 2);
  }
});
test('legacy segmenter evaluation: starts on a single frame and uses a fixed threshold without onset confirmation', () => {
  const starts = [], segments = [], discarded = [];
  const legacy = new PcmUtteranceSegmenter({ sampleRate: 16000, onStart: id => starts.push(id), onSegment: x => segments.push(x), onDiscard: id => discarded.push(id), createId: () => 'legacy' });
  legacy.push(new Float32Array(320).fill(.02), 20);
  assert.equal(starts.length, 1);
  legacy.flush(); assert.equal(segments.length, 0); assert.deepEqual(discarded, ['legacy']);
  // Existing class remains unchanged; Phase 2 uses the independent detector above.
});


const { protectQuietOnset } = load('lib/client/stereo-mic/quiet-onset.ts');
test('quiet recognition prefix crossfades back without changing ordinary, faint, or continuation audio', () => {
  const samples = new Float32Array(48000).fill(.02), alternative = new Float32Array(48000).fill(.06);
  const options = { samples, alternative, raw: new Float32Array(48000).fill(.004), sampleRate: 48000, speechStart: 4800, speechEnd: 24000, eligible: true };
  const quiet = protectQuietOnset(options);
  assert.equal(quiet.enhanced, true); assert.equal(quiet.samples.length, samples.length);
  assert.ok(quiet.samples[4800] > samples[4800]);
  assert.deepEqual(quiet.samples.slice(24000), samples.slice(24000));
  for (const rms of [.0005, .04]) assert.equal(protectQuietOnset({ ...options, raw: new Float32Array(48000).fill(rms) }).samples, samples);
  assert.equal(protectQuietOnset({ ...options, eligible: false }).samples, samples);
  assert.equal(protectQuietOnset({ ...options, alternative: undefined }).samples, samples);
  const slow = new Float32Array(48000); slow.fill(.03, 4800, 9600);
  assert.equal(protectQuietOnset({ ...options, raw: slow, speechEnd: 48000 }).samples, samples, 'Ordinary short syllables with long pauses must stay original');
});
test('quiet alternate PCM affects recognition onset only; detection, raw WAV and ordinary simultaneous voice are identical', () => {
  function run(enhanced) {
    const segments = [];
    const detector = new StereoUtteranceSegmenter({ sampleRate: 48000, mapping: DEFAULT_CHANNEL_MAPPING, settings: DEFAULT_DETECTION_SETTINGS, onSegment: item => segments.push(item) });
    const length = 48000 * 3;
    for (let offset = 0; offset < length; offset += 733) {
      const count = Math.min(733, length - offset);
      const wave = amplitude => Float32Array.from({ length: count }, (_, i) => offset+i>=9600 && offset+i<48000 ? amplitude*Math.sin((offset+i)*Math.PI*440/48000) : 0);
      detector.push({ firstFrame: offset, sampleRate: 48000, left: wave(.04), right: wave(.04), rawLeft: wave(.004), rawRight: wave(.04),
        ...(enhanced ? { quietLeft: wave(.08), quietRight: wave(.08) } : {}) });
    }
    detector.close(); return segments;
  }
  const before = run(false), after = run(true);
  assert.equal(before.length, 2); assert.equal(after.length, 2);
  for (let i = 0; i < 2; i++) {
    for (const key of ['firstFrame','endFrame','speechStartedAtMs','speechEndedAtMs','speaker','channel','reason']) assert.equal(after[i][key], before[i][key]);
    assert.deepEqual(after[i].rawWav, before[i].rawWav);
  }
  assert.equal(after[0].onsetEnhanced, true); assert.equal(after[1].onsetEnhanced, false);
  assert.notDeepEqual(after[0].wav, before[0].wav); assert.deepEqual(after[1].wav, before[1].wav);
  assert.deepEqual(after[0].wav.slice(44 + 16000 * 2), before[0].wav.slice(44 + 16000 * 2));
});
test('quiet onset is applied only to the first chunk of a long utterance', () => {
  const segments = [], detector = new StereoUtteranceSegmenter({ sampleRate: 48000, mapping: DEFAULT_CHANNEL_MAPPING,
    settings: { ...DEFAULT_DETECTION_SETTINGS, maxDurationMs: 2000 }, onSegment: item => segments.push(item) });
  for (let offset = 0; offset < 48000 * 3; offset += 960) {
    const wave = amplitude => Float32Array.from({ length: 960 }, (_, i) => amplitude * Math.sin((offset+i)*Math.PI*440/48000));
    detector.push({ firstFrame: offset, sampleRate: 48000, left: wave(.04), right: wave(0), rawLeft: wave(.004), rawRight: wave(0), quietLeft: wave(.08), quietRight: wave(0) });
  }
  detector.close(); assert.equal(segments.length, 2);
  assert.equal(segments[0].onsetEnhanced, true); assert.equal(segments[1].onsetEnhanced, false);
  assert.equal(segments[0].utteranceId, segments[1].utteranceId); assert.equal(segments[0].endFrame, segments[1].firstFrame);
});

test('a quiet delayed onset retains earlier syllables while ordinary simultaneous PCM stays unchanged', () => {
  function run(quietPath) {
    const result = [], detector = new StereoUtteranceSegmenter({ sampleRate: 48000, mapping: DEFAULT_CHANNEL_MAPPING,
      settings: DEFAULT_DETECTION_SETTINGS, onSegment: item => result.push(item) });
    const length = 48000 * 4;
    for (let offset = 0; offset < length; offset += 733) {
      const count = Math.min(733, length - offset);
      const wave = getLevel => Float32Array.from({ length: count }, (_, i) => getLevel((offset+i)/48000)*Math.sin((offset+i)*Math.PI*440/48000));
      const voice = amplitude => time => time>=1 && time<2 ? amplitude : 0;
      detector.push({firstFrame:offset,sampleRate:48000,
        left:wave(time=>time>=1 && time<1.45?.002:time>=1.45 && time<2?.04:0),right:wave(voice(.04)),
        rawLeft:wave(voice(.004)),rawRight:wave(voice(.04)),
        ...(quietPath?{quietLeft:wave(voice(.08)),quietRight:wave(voice(.08))}:{})});
    }
    detector.close(); return result;
  }
  const before = run(false), after = run(true);
  const leftBefore = before.find(item=>item.channel==='left'), leftAfter = after.find(item=>item.channel==='left');
  const rightBefore = before.find(item=>item.channel==='right'), rightAfter = after.find(item=>item.channel==='right');
  assert.equal(leftBefore.speechStartedAtMs,leftAfter.speechStartedAtMs);
  assert.ok(leftBefore.firstFrame>48000,'Short baseline pre-roll misses initial quiet audio');
  assert.ok(leftAfter.firstFrame<48000,'Quiet history covers the physical speech start');
  assert.equal(rightBefore.firstFrame,rightAfter.firstFrame); assert.deepEqual(rightBefore.wav,rightAfter.wav);
  assert.equal(before.length,2); assert.equal(after.length,2);
});

test('quiet history does not prepend silence or a short noise prefix when the ordinary context suffices', () => {
  function run(quietPath, delay) {
    const result = [], detector = new StereoUtteranceSegmenter({ sampleRate: 48000, mapping: DEFAULT_CHANNEL_MAPPING,
      settings: DEFAULT_DETECTION_SETTINGS, onSegment: item => result.push(item) });
    for (let offset = 0; offset < 48000 * 4; offset += 960) {
      const wave = getLevel => Float32Array.from({ length: 960 }, (_, i) => getLevel((offset+i)/48000) * Math.sin((offset+i)*Math.PI*440/48000));
      const quiet = time => time >= 1 && time < 2 ? .004 : .0003;
      const speech = time => time >= 1+delay && time < 2 ? .04 : .002;
      detector.push({ firstFrame: offset, sampleRate: 48000, left: wave(speech), right: wave(() => 0), rawLeft: wave(quiet), rawRight: wave(() => 0),
        ...(quietPath ? {quietLeft: wave(() => .08), quietRight: wave(() => 0)} : {}) });
    }
    detector.close(); return result;
  }
  for (const delay of [.1, .3]) {
    const [before] = run(false, delay), [after] = run(true, delay);
    assert.equal(after.firstFrame, before.firstFrame);
    assert.equal(after.speechStartedAtMs, before.speechStartedAtMs);
    assert.deepEqual(after.rawWav, before.rawWav);
    assert.equal(after.onsetEnhanced, true);
  }
});
