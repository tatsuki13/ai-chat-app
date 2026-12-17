import type { ChannelMapping, StereoSpeaker } from './channel-mapping';

export type StereoFrame = {
  left: Float32Array;
  right: Float32Array;
  firstFrame: number;
  sampleRate: number;
  rawLeft?: Float32Array;
  rawRight?: Float32Array;
  quietLeft?: Float32Array;
  quietRight?: Float32Array;
  enhancement?: Record<'left' | 'right', { inputRms: number; outputRms: number; peak: number; gainDb: number; speechProbability: number }>;
};

export function levels(samples: Float32Array) {
  let sum = 0, peak = 0;
  for (const sample of samples) {
    sum += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  return { rms: samples.length ? Math.sqrt(sum / samples.length) : 0, peak };
}

export function decibels(value: number) {
  return value > 0 ? Math.max(-96, 20 * Math.log10(value)) : -96;
}

/** Preserve native sample rate and channel order for listening/independence tests. */
export function encodeDiagnosticWav(channels: Float32Array[], sampleRate: number): ArrayBuffer {
  if (![1, 2].includes(channels.length) || !Number.isInteger(sampleRate) || sampleRate <= 0 ||
      channels.some(channel => channel.length !== channels[0].length)) throw new Error('Invalid WAV input');
  const count = channels[0].length, stride = channels.length * 2;
  const buffer = new ArrayBuffer(44 + count * stride);
  const view = new DataView(buffer);
  const write = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  write(0, 'RIFF'); view.setUint32(4, 36 + count * stride, true); write(8, 'WAVE');
  write(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, channels.length, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * stride, true); view.setUint16(32, stride, true); view.setUint16(34, 16, true);
  write(36, 'data'); view.setUint32(40, count * stride, true);
  for (let i = 0; i < count; i++) for (let c = 0; c < channels.length; c++) {
    const value = Math.max(-1, Math.min(1, channels[c][i]));
    view.setInt16(44 + i * stride + c * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  }
  return buffer;
}

/** Bounded, volatile recording. No persistence or network side effects. */
export class DiagnosticRecording {
  private frames: StereoFrame[] = [];
  private count = 0;
  constructor(readonly sampleRate: number, readonly maxSeconds = 30) {}
  push(frame: StereoFrame) {
    if (frame.sampleRate !== this.sampleRate || frame.left.length !== frame.right.length) throw new Error('PCM format changed');
    const remaining = Math.max(0, Math.floor(this.sampleRate * this.maxSeconds) - this.count);
    const length = Math.min(remaining, frame.left.length);
    if (length) {
      this.frames.push({ ...frame, left: frame.left.slice(0, length), right: frame.right.slice(0, length) });
      this.count += length;
    }
    return this.count >= this.sampleRate * this.maxSeconds;
  }
  get seconds() { return this.count / this.sampleRate; }
  finish() {
    if (!this.count) throw new Error('録音データがありません。入力を確認して再録音してください。');
    const left = new Float32Array(this.count), right = new Float32Array(this.count);
    let offset = 0;
    for (const frame of this.frames) { left.set(frame.left, offset); right.set(frame.right, offset); offset += frame.left.length; }
    this.frames = [];
    this.count = 0;
    return { left: encodeDiagnosticWav([left], this.sampleRate), right: encodeDiagnosticWav([right], this.sampleRate),
      stereo: encodeDiagnosticWav([left, right], this.sampleRate) };
  }
}

/** Route the two physical inputs to the existing participant meters, including swapped roles. */
export function speakerMeterLevels(input: Record<'left' | 'right', number>, mapping: ChannelMapping): Record<StereoSpeaker, number> {
  const value = (rms: number) => Math.min(1, Math.max(0, (decibels(rms) + 66) / 54));
  return { [mapping.left]: value(input.left), [mapping.right]: value(input.right) } as Record<StereoSpeaker, number>;
}
