import { levels } from './diagnostics';

export const QUIET_ONSET_DURATION_MS = 400;

/** Recognition-only prefix. Never changes the detector, channel routing, or the rest of the turn. */
export function protectQuietOnset(options: {
  samples: Float32Array; raw?: Float32Array; alternative?: Float32Array;
  sampleRate: number; speechStart: number; speechEnd: number; eligible: boolean;
}): { samples: Float32Array; enhanced: boolean } {
  const { samples, raw, alternative, sampleRate } = options;
  if (!options.eligible || !raw || !alternative) return { samples, enhanced: false };
  if (raw.length !== samples.length) throw new Error('小声補正と原音の長さが一致しません。');
  const start = Math.max(0, Math.min(samples.length, options.speechStart));
  const end = Math.max(start, Math.min(samples.length, options.speechEnd));
  if (end <= start) return { samples, enhanced: false };
  if (!isQuietSpeech(raw.subarray(start, end), sampleRate)) return { samples, enhanced: false };
  const fadeStart = Math.min(samples.length, start + Math.round(sampleRate * .3));
  const fadeLength = Math.round(sampleRate * .1);
  const finish = Math.min(samples.length, fadeStart + fadeLength);
  if (alternative.length < finish) throw new Error('小声補正の冒頭音声が不足しています。');
  const result = samples.slice();
  for (let i = 0; i < finish; i++) {
    const blend = i < fadeStart ? 1 : 1 - (i - fadeStart + 1) / fadeLength;
    result[i] = alternative[i] * blend + samples[i] * (1 - blend);
  }
  return { samples: result, enhanced: true };
}

/** Absolute, per-channel bounds; pauses must not make ordinary syllables appear quiet. */
export function isQuietSpeech(raw: Float32Array, sampleRate: number) {
  const speechRms = levels(raw).rms;
  if (speechRms < .002 || speechRms >= .012) return false;
  const window = Math.max(1, Math.round(sampleRate * .02));
  for (let offset = 0; offset < raw.length; offset += window) {
    if (levels(raw.subarray(offset, Math.min(raw.length, offset + window))).rms >= .025) return false;
  }
  return true;
}
