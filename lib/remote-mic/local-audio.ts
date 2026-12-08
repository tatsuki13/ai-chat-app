/** PCM capture deliberately avoids MediaRecorder/codec differences on Android 9. */
export type LocalAudioSegment = {
  transcriptId: string;
  samples: Float32Array;
  sampleRate: number;
  startedAt: number;
  endedAt: number;
};

export function createMicId() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

export class PcmUtteranceSegmenter {
  private preRoll: Float32Array[] = [];
  private frames: Float32Array[] = [];
  private sampleCount = 0;
  private voicedSamples = 0;
  private silentSamples = 0;
  private transcriptId = "";
  private startedAt = 0;
  private endedAt = 0;

  constructor(private readonly options: {
    sampleRate: number;
    onStart: (id: string, startedAt: number) => void;
    onSegment: (segment: LocalAudioSegment) => void;
    onDiscard: (id: string) => void;
    threshold?: number;
    silenceMs?: number;
    maxSegmentMs?: number;
    createId?: () => string;
  }) {}

  push(input: Float32Array, endedAt = Date.now()) {
    if (!input.length) return;
    const frame = new Float32Array(input);
    const rms = Math.sqrt(frame.reduce((total, sample) => total + sample * sample, 0) / frame.length);
    const voiced = rms >= (this.options.threshold ?? 0.012);
    if (!this.transcriptId) {
      if (!voiced) {
        this.preRoll.push(frame);
        while (this.preRoll.length > 1 && this.preRoll.reduce((n, item) => n + item.length, 0) > this.options.sampleRate * 0.25) this.preRoll.shift();
        return;
      }
      this.frames = this.preRoll;
      this.preRoll = [];
      this.sampleCount = this.frames.reduce((n, item) => n + item.length, 0);
      this.transcriptId = (this.options.createId ?? createMicId)();
      this.startedAt = endedAt - (this.sampleCount + frame.length) * 1000 / this.options.sampleRate;
      this.options.onStart(this.transcriptId, this.startedAt);
    }
    this.frames.push(frame);
    this.sampleCount += frame.length;
    this.endedAt = endedAt;
    if (voiced) {
      this.voicedSamples += frame.length;
      this.silentSamples = 0;
    } else {
      this.silentSamples += frame.length;
    }
    if (this.silentSamples >= this.options.sampleRate * (this.options.silenceMs ?? 700) / 1000 ||
        this.sampleCount >= this.options.sampleRate * (this.options.maxSegmentMs ?? 8000) / 1000) this.flush();
  }

  flush() {
    const id = this.transcriptId;
    const frames = this.frames;
    const count = this.sampleCount;
    const voiced = this.voicedSamples;
    const startedAt = this.startedAt, endedAt = this.endedAt;
    this.frames = [];
    this.preRoll = [];
    this.transcriptId = "";
    this.sampleCount = this.voicedSamples = this.silentSamples = 0;
    if (!id) return;
    if (voiced < this.options.sampleRate * 0.12) { this.options.onDiscard(id); return; }
    const samples = new Float32Array(count);
    let offset = 0;
    for (const frame of frames) { samples.set(frame, offset); offset += frame.length; }
    this.options.onSegment({ transcriptId: id, samples, sampleRate: this.options.sampleRate, startedAt, endedAt });
  }

}

/** Downsample to mono PCM16 WAV; no ffmpeg or browser-specific decoder needed. */
export function encodePcmWav(samples: Float32Array, sourceRate: number): ArrayBuffer {
  const sampleRate = 16000;
  const ratio = sourceRate / sampleRate;
  const count = Math.floor(samples.length / ratio);
  const buffer = new ArrayBuffer(44 + count * 2);
  const view = new DataView(buffer);
  const write = (offset: number, text: string) => {
    for (let index = 0; index < text.length; index++) view.setUint8(offset + index, text.charCodeAt(index));
  };
  write(0, "RIFF"); view.setUint32(4, 36 + count * 2, true); write(8, "WAVE");
  write(12, "fmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
  view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  write(36, "data"); view.setUint32(40, count * 2, true);
  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * ratio), end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let value = 0;
    if (ratio < 1) {
      const fraction = i * ratio - start;
      value = samples[start] * (1 - fraction) + samples[Math.min(samples.length - 1, start + 1)] * fraction;
    } else {
      for (let j = start; j < end; j++) value += samples[j];
      value /= Math.max(1, end - start);
    }
    value = Math.max(-1, Math.min(1, value));
    view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true);
  }
  return buffer;
}

export class LocalAudioCapture {
  private readonly source: MediaStreamAudioSourceNode;
  private readonly processor: ScriptProcessorNode;
  private readonly sink: GainNode;
  private readonly segmenter: PcmUtteranceSegmenter;
  private paused = true;
  private closed = false;

  constructor(context: AudioContext, stream: MediaStream, callbacks: {
    onStart: (id: string, startedAt: number) => void;
    onSegment: (segment: LocalAudioSegment) => void;
    onDiscard: (id: string) => void;
  }) {
    this.segmenter = new PcmUtteranceSegmenter({ sampleRate: context.sampleRate, ...callbacks });
    this.source = context.createMediaStreamSource(stream);
    // ScriptProcessor is supported by the target Android 9 browsers; AudioWorklet is not required.
    this.processor = context.createScriptProcessor(4096, 1, 1);
    this.sink = context.createGain();
    this.sink.gain.value = 0;
    this.processor.onaudioprocess = (event) => {
      if (!this.paused && !this.closed) this.segmenter.push(event.inputBuffer.getChannelData(0));
    };
    this.source.connect(this.processor);
    this.processor.connect(this.sink);
    this.sink.connect(context.destination);
  }

  get ready() { return !this.closed; }

  setPaused(paused: boolean) {
    const wasPaused = this.paused;
    this.paused = paused;
    if (paused && !wasPaused) this.segmenter.flush();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.segmenter.flush();
    this.processor.onaudioprocess = null;
    this.source.disconnect(); this.processor.disconnect(); this.sink.disconnect();
  }
}
