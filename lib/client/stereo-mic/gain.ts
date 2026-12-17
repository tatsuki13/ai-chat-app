/** Software gain for the next utterance; this cannot repair clipping at the microphone/ADC. */
export function applyUtteranceGain(samples: Float32Array, gainDb: number) {
  if (!Number.isFinite(gainDb) || gainDb < -12 || gainDb > 24) throw new Error('音量補正は−12〜+24dBで指定してください。');
  const multiplier = 10 ** (gainDb / 20);
  let clipped = 0, peak = 0;
  const adjusted = Float32Array.from(samples, sample => {
    const value = sample * multiplier;
    if (Math.abs(value) > 1) clipped++;
    peak = Math.max(peak, Math.abs(value));
    return Math.max(-1, Math.min(1, value));
  });
  return { samples: adjusted, clippedRatio: samples.length ? clipped / samples.length : 0, peak };
}
