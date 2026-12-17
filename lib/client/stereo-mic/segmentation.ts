import { protectQuietOnset, isQuietSpeech, QUIET_ONSET_DURATION_MS } from './quiet-onset';
import { applyUtteranceGain } from './gain';
import { encodePcmWav } from '../../remote-mic/local-audio';
import { decibels, levels, type StereoFrame } from './diagnostics';
import { type ChannelMapping, type InputChannel, type StereoSpeaker } from './channel-mapping';

export type DetectionSettings = {
  thresholdDb: Record<InputChannel, number>;
  noiseDb?: Record<InputChannel, number>;
  noiseMarginDb: number;
  silenceMs: number;
  maxDurationMs: number;
};
export const DEFAULT_DETECTION_SETTINGS: DetectionSettings = {
  thresholdDb: { left: -48, right: -48 }, noiseMarginDb: 10, silenceMs: 1600, maxDurationMs: 30000,
};
export type SegmentEndReason = 'silence' | 'max-duration' | 'stop' | 'disconnect' | 'gap';
export type StereoUtterance = {
  id: string; utteranceId: string; channel: InputChannel; speaker: StereoSpeaker;
  firstFrame: number; endFrame: number; sourceSampleRate: number;
  startedAtMs: number; endedAtMs: number; speechStartedAtMs: number; speechEndedAtMs: number;
  reason: SegmentEndReason; onsetEnhanced?: boolean; wav: ArrayBuffer; rawWav?: ArrayBuffer; processedRms: number; gainDb: number; clippedRatio: number; inputRms: number;
};
type Window = { samples: Float32Array; rawSamples?: Float32Array; quietSamples?: Float32Array; firstFrame: number };

/** Thresholds are per microphone; another speaker's volume never vetoes this channel. */
export function effectiveThresholds(settings: DetectionSettings): Record<InputChannel, number> {
  return Object.fromEntries((['left', 'right'] as const).map(channel => [channel,
    Math.max(settings.thresholdDb[channel], settings.noiseDb ? settings.noiseDb[channel] + settings.noiseMarginDb : -96),
  ])) as Record<InputChannel, number>;
}

/** Explicit silence measurement: never learns a quiet participant's voice as background during detection. */
export class StereoNoiseCalibration {
  private count = 0;
  private sums = { left: 0, right: 0 };
  constructor(private readonly sampleRate: number) {}
  push(frame: StereoFrame) {
    if (frame.sampleRate !== this.sampleRate || frame.left.length !== frame.right.length) throw new Error('PCM format changed');
    const length = Math.min(frame.left.length, Math.max(0, this.sampleRate * 2 - this.count));
    for (const channel of ['left', 'right'] as const) for (let i = 0; i < length; i++) this.sums[channel] += frame[channel][i] ** 2;
    this.count += length;
    if (this.count < this.sampleRate * 2) return null;
    return { left: decibels(Math.sqrt(this.sums.left / this.count)), right: decibels(Math.sqrt(this.sums.right / this.count)) };
  }
  get seconds() { return this.count / this.sampleRate; }
}

class ChannelDetector {
  private preRoll: Window[] = [];
  private preRollCount = 0;
  private frames: Window[] = [];
  private count = 0;
  private voiced = 0;
  private silent = 0;
  private onset = 0;
  private speechStart = 0;
  private speechEnd = 0;
  private active = false;
  private continuation = false;
  private readonly startLevel: number;
  private readonly endLevel: number;
  constructor(private readonly options: {
    sampleRate: number; thresholdDb: number; silenceMs: number; maxDurationMs: number;
    onActivity: (active: boolean) => void;
    onSegment: (samples: Float32Array, rawSamples: Float32Array | undefined, firstFrame: number, speechStart: number, speechEnd: number, reason: SegmentEndReason, quietSamples?: Float32Array) => void;
  }) {
    this.startLevel = 10 ** (options.thresholdDb / 20);
    this.endLevel = this.startLevel * 10 ** (-4 / 20); // Hysteresis preserves quieter syllables after onset.
  }
  push(window: Window) {
    const { sampleRate } = this.options;
    const rms = levels(window.samples).rms;
    // Keep only the possible recognition prefix, never another full 30-second PCM stream.
    if (this.active && (this.continuation || window.firstFrame >= this.speechStart + sampleRate * QUIET_ONSET_DURATION_MS / 1000)) window.quietSamples = undefined;
    if (!this.active) {
      this.preRoll.push(window); this.preRollCount += window.samples.length;
      if (rms >= this.startLevel) {
        if (!this.onset) this.speechStart = window.firstFrame;
        this.onset += window.samples.length;
      } else this.onset = 0;
      // Keep a bounded candidate history; ordinary speech is trimmed back to 250ms at confirmation.
      while (this.preRoll.length > 1 && this.preRollCount - this.preRoll[0].samples.length >= sampleRate * .81) {
        this.preRollCount -= this.preRoll.shift()!.samples.length;
      }
      if (this.onset < sampleRate * .06) return;
      const onsetFrames = this.preRoll.filter(frame => frame.firstFrame >= this.speechStart);
      const onsetRaw = new Float32Array(this.onset); let onsetOffset = 0;
      for (const frame of onsetFrames) { onsetRaw.set(frame.rawSamples ?? frame.samples, onsetOffset); onsetOffset += frame.samples.length; }
      const quietOnset = onsetFrames.some(frame => frame.quietSamples) && isQuietSpeech(onsetRaw, sampleRate);
      let ordinaryStart = 0, ordinaryCount = this.preRollCount;
      while (ordinaryStart < this.preRoll.length - 1 && ordinaryCount - this.preRoll[ordinaryStart].samples.length >= sampleRate * .31) {
        ordinaryCount -= this.preRoll[ordinaryStart++].samples.length;
      }
      // Extra silence or a tiny noise prefix can change Whisper's decoding context.
      // Extend only when the part otherwise removed contains at least 80ms of quiet candidates.
      let quietHistory = 0;
      if (quietOnset) for (let i = 0; i < ordinaryStart; i++) {
        const frame = this.preRoll[i];
        quietHistory = frame.rawSamples && isQuietSpeech(frame.rawSamples, sampleRate) ? quietHistory + frame.samples.length : 0;
        if (quietHistory >= sampleRate * .08) break;
      }
      if (quietHistory < sampleRate * .08) {
        this.preRoll.splice(0, ordinaryStart); this.preRollCount = ordinaryCount;
      }
      this.frames = this.preRoll; this.count = this.preRollCount; this.voiced = this.onset;
      this.preRoll = []; this.preRollCount = 0; this.onset = 0;
      this.speechEnd = window.firstFrame + window.samples.length;
      this.active = true; this.options.onActivity(true);
    } else {
      this.frames.push(window); this.count += window.samples.length;
      if (rms >= this.endLevel) {
        if (!this.voiced) this.speechStart = window.firstFrame;
        this.voiced += window.samples.length; this.silent = 0;
        this.speechEnd = window.firstFrame + window.samples.length;
      } else this.silent += window.samples.length;
    }
    if (this.silent >= sampleRate * this.options.silenceMs / 1000) this.flush('silence');
    else if (this.count >= sampleRate * this.options.maxDurationMs / 1000) {
      this.emit('max-duration');
      this.continuation = true;
      // Keep detection active across a split: no second onset gate or dropped continuation.
    }
  }
  private emit(reason: SegmentEndReason) {
    const frames = this.frames, count = this.count;
    this.frames = []; this.count = 0;
    if (count && (this.voiced >= this.options.sampleRate * .1 || (this.continuation && this.voiced > 0))) {
      const samples = new Float32Array(count);
      const rawSamples = frames.some(frame => frame.rawSamples) ? new Float32Array(count) : undefined;
      let quietLength = 0, position = 0;
      for (const frame of frames) { if (frame.quietSamples) quietLength = position + frame.samples.length; position += frame.samples.length; }
      const quietSamples = quietLength ? new Float32Array(quietLength) : undefined;
      let offset = 0;
      for (const frame of frames) { samples.set(frame.samples, offset); rawSamples?.set(frame.rawSamples ?? frame.samples, offset); if (quietSamples && offset < quietSamples.length) quietSamples.set((frame.quietSamples ?? frame.samples).subarray(0, quietSamples.length - offset), offset); offset += frame.samples.length; }
      this.options.onSegment(samples, rawSamples, frames[0].firstFrame, this.speechStart, this.speechEnd, reason, quietSamples);
    }
    this.voiced = 0;
  }
  flush(reason: SegmentEndReason) {
    this.emit(reason);
    this.preRoll = []; this.preRollCount = 0;
    this.onset = this.silent = 0;
    this.continuation = false;
    if (this.active) { this.active = false; this.options.onActivity(false); }
  }
}

/** Both channels share the worklet's frame clock, independent of message arrival or wall clock. */
export class StereoUtteranceSegmenter {
  private detectors: Record<InputChannel, ChannelDetector>;
  private pending: Record<InputChannel, Float32Array>;
  private pendingRaw: Record<InputChannel, Float32Array>;
  private pendingQuiet: Record<InputChannel, Float32Array>;
  private quietInput = false;
  private enhancedInput = false;
  private pendingCount = 0;
  private pendingFirstFrame = 0;
  private expectedFrame: number | undefined;
  private origin: number | undefined;
  private closed = false;
  private readonly windowSize: number;
  constructor(private readonly options: {
    sampleRate: number; mapping: ChannelMapping; settings: DetectionSettings;
    onSegment: (segment: StereoUtterance) => void;
    onActivity?: (channel: InputChannel, active: boolean) => void;
    onGap?: () => void; createId?: () => string;
    getGainDb?: (channel: InputChannel) => number;
  }) {
    const { sampleRate, settings } = options;
    const mapping = { ...options.mapping };
    const thresholds = effectiveThresholds(settings);
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
        !Number.isFinite(settings.silenceMs) || settings.silenceMs < 200 || settings.silenceMs > 5000 ||
        !Number.isFinite(settings.maxDurationMs) || settings.maxDurationMs < 2000 || settings.maxDurationMs > 30000 ||
        !Number.isFinite(settings.noiseMarginDb) || settings.noiseMarginDb < 0 || settings.noiseMarginDb > 24 ||
        Object.values(thresholds).some(db => !Number.isFinite(db) || db < -96 || db > 0) ||
        !['elder', 'caregiver'].includes(mapping.left) || !['elder', 'caregiver'].includes(mapping.right) || mapping.left === mapping.right) {
      throw new Error('発話検出の設定が不正です。');
    }
    this.windowSize = Math.round(sampleRate * .02);
    this.pending = { left: new Float32Array(this.windowSize), right: new Float32Array(this.windowSize) };
    this.pendingRaw = { left: new Float32Array(this.windowSize), right: new Float32Array(this.windowSize) };
    this.pendingQuiet = { left: new Float32Array(this.windowSize), right: new Float32Array(this.windowSize) };
    // Snapshot role and gain at utterance onset, including all continuations of a long utterance.
    this.detectors = Object.fromEntries((['left', 'right'] as const).map(channel => {
      let gainDb = 0;
      let utteranceId = '';
      let onsetEligible = true;
      const createId = () => options.createId?.() ?? crypto.randomUUID();
      return [channel, new ChannelDetector({
        sampleRate, thresholdDb: thresholds[channel], silenceMs: settings.silenceMs, maxDurationMs: settings.maxDurationMs,
        onActivity: active => {
          if (active) { gainDb = options.getGainDb?.(channel) ?? 0; utteranceId = createId(); onsetEligible = true; }
          options.onActivity?.(channel, active);
        },
        onSegment: (samples, rawSamples, firstFrame, speechStart, speechEnd, reason, quietSamples) => {
          const onset = protectQuietOnset({ samples, raw: rawSamples, alternative: quietSamples, sampleRate,
            speechStart: speechStart - firstFrame, speechEnd: speechEnd - firstFrame, eligible: onsetEligible });
          onsetEligible = false;
          const gained = applyUtteranceGain(onset.samples, gainDb);
          options.onSegment({
            id: createId(), utteranceId, channel, speaker: mapping[channel], firstFrame,
            endFrame: firstFrame + samples.length, sourceSampleRate: sampleRate,
            startedAtMs: (firstFrame - this.origin!) * 1000 / sampleRate,
            endedAtMs: (firstFrame + samples.length - this.origin!) * 1000 / sampleRate,
            speechStartedAtMs: (speechStart - this.origin!) * 1000 / sampleRate,
            speechEndedAtMs: (speechEnd - this.origin!) * 1000 / sampleRate,
            reason, onsetEnhanced: onset.enhanced, wav: encodePcmWav(gained.samples, sampleRate), gainDb, clippedRatio: gained.clippedRatio, inputRms: levels(rawSamples ?? samples).rms, processedRms: levels(gained.samples).rms,
            rawWav: rawSamples ? encodePcmWav(rawSamples, sampleRate) : undefined,
          });
        },
      })];
    })) as Record<InputChannel, ChannelDetector>;
  }
  push(frame: StereoFrame) {
    if (this.closed) return;
    if (frame.sampleRate !== this.options.sampleRate || frame.left.length !== frame.right.length ||
        !Number.isSafeInteger(frame.firstFrame) || frame.firstFrame < 0) throw new Error('PCMの形式またはクロックが変化しました。');
    if (!frame.left.length) return;
    if ((frame.rawLeft && frame.rawLeft.length !== frame.left.length) || (frame.rawRight && frame.rawRight.length !== frame.right.length)) throw new Error('原音と補正音の長さが一致しません。');
    if (Boolean(frame.quietLeft) !== Boolean(frame.quietRight) || (frame.quietLeft && frame.quietLeft.length !== frame.left.length) || (frame.quietRight && frame.quietRight.length !== frame.right.length)) throw new Error('小声補正のチャンネルまたは長さが一致しません。');
    this.quietInput = Boolean(frame.quietLeft && frame.quietRight);
    this.enhancedInput = Boolean(frame.rawLeft && frame.rawRight);
    if (this.origin === undefined) this.origin = frame.firstFrame;
    if (this.expectedFrame !== undefined && frame.firstFrame < this.expectedFrame) throw new Error('PCMクロックが逆行しました。再接続してください。');
    if (this.expectedFrame !== undefined && frame.firstFrame !== this.expectedFrame) {
      this.flushPending();
      this.detectors.left.flush('gap'); this.detectors.right.flush('gap');
      this.options.onGap?.();
    }
    this.expectedFrame = frame.firstFrame + frame.left.length;
    let offset = 0;
    while (offset < frame.left.length) {
      if (!this.pendingCount) this.pendingFirstFrame = frame.firstFrame + offset;
      const length = Math.min(this.windowSize - this.pendingCount, frame.left.length - offset);
      for (const channel of ['left', 'right'] as const) {
        this.pending[channel].set(frame[channel].subarray(offset, offset + length), this.pendingCount);
        this.pendingRaw[channel].set((channel === 'left' ? frame.rawLeft : frame.rawRight)?.subarray(offset, offset + length) ?? frame[channel].subarray(offset, offset + length), this.pendingCount);
        this.pendingQuiet[channel].set((channel === 'left' ? frame.quietLeft : frame.quietRight)?.subarray(offset, offset + length) ?? frame[channel].subarray(offset, offset + length), this.pendingCount);
      }
      this.pendingCount += length; offset += length;
      if (this.pendingCount === this.windowSize) this.flushPending();
    }
  }
  private flushPending() {
    if (!this.pendingCount) return;
    for (const channel of ['left', 'right'] as const) this.detectors[channel].push({
      samples: this.pending[channel].slice(0, this.pendingCount), rawSamples: this.enhancedInput ? this.pendingRaw[channel].slice(0, this.pendingCount) : undefined, quietSamples: this.quietInput ? this.pendingQuiet[channel].slice(0, this.pendingCount) : undefined, firstFrame: this.pendingFirstFrame,
    });
    this.pendingCount = 0;
  }
  close(reason: 'stop' | 'disconnect' = 'stop') {
    if (this.closed) return;
    this.closed = true;
    this.flushPending();
    this.detectors.left.flush(reason); this.detectors.right.flush(reason);
  }
}
