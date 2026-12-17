// RNNoise 2025.1.5: 480-sample frames and 960-sample algorithmic delay at 48kHz.
// Each channel owns all denoiser, filter, noise estimate and gain state.
export const PROCESSING_RATE = 48000;
export const RNN_FRAME = 480;
export const RNN_DELAY = 960;
// Internal model scale only. Restore the aligned frame's level before mixing or AGC.
export const MODEL_INPUT_GAIN = 4;

function rms(samples) {
  let sum = 0;
  for (const value of samples) sum += value * value;
  return Math.sqrt(sum / Math.max(1, samples.length));
}

class ChannelEnhancer {
  constructor(model, options) {
    this.state = model.createDenoiseState();
    this.options = options;
    this.history = [];
    this.previousX = 0; this.previousY = 0;
    this.gain = 1; this.hold = 0;
  }
  process(input, firstFrame, validLength) {
    const filtered = new Float32Array(RNN_FRAME);
    const pcm16 = new Float32Array(RNN_FRAME);
    const pole = Math.exp(-2 * Math.PI * 60 / PROCESSING_RATE);
    for (let i = 0; i < RNN_FRAME; i++) {
      const y = input[i] - this.previousX + pole * this.previousY;
      this.previousX = input[i]; this.previousY = y;
      filtered[i] = y;
    }
    let modelPeak = 0;
    for (const value of filtered) modelPeak = Math.max(modelPeak, Math.abs(value));
    // Leave headroom for ordinary/loud speech; never clip to obtain the model scale.
    const modelGain = this.options.noiseSuppression ? Math.max(1, Math.min(this.options.modelInputGain ?? 1, .9 / Math.max(.000001, modelPeak))) : 1;
    for (let i = 0; i < RNN_FRAME; i++) pcm16[i] = filtered[i] * 32768 * modelGain;
    const speechProbability = this.state.processFrame(pcm16);
    this.history.push({ raw: input.slice(), filtered, firstFrame, validLength, modelGain });
    if (this.history.length <= RNN_DELAY / RNN_FRAME) return null;
    const delayed = this.history.shift();
    const mixed = new Float32Array(RNN_FRAME);
    for (let i = 0; i < RNN_FRAME; i++) {
      const strength = this.options.noiseSuppression ? this.options.strength : 0;
      // Keep an aligned dry component so uncertain/quiet syllables are never hard-gated.
      mixed[i] = pcm16[i] / 32768 / delayed.modelGain * strength + delayed.filtered[i] * (1 - strength);
    }
    const inputRms = rms(delayed.filtered), outputRms = rms(mixed);
    const retainedSpeech = rms(pcm16) / 32768 / delayed.modelGain / Math.max(.000001, inputRms);
    // A VAD score alone can be high for steady noise. Do not amplify the protected dry residual.
    if (speechProbability >= .25 && retainedSpeech >= .2) this.hold = 25; // 250ms; no other channel influences this decision.
    else this.hold = Math.max(0, this.hold - 1);
    let target = 1;
    if (this.options.autoGain && this.hold && outputRms > .0001) {
      target = Math.max(10 ** (-18 / 20), Math.min(10 ** (this.options.maxGainDb / 20), 10 ** (-23 / 20) / outputRms));
    }
    let peak = 0;
    for (const value of mixed) peak = Math.max(peak, Math.abs(value));
    const ceiling = peak ? .92 / peak : 1000;
    if (this.options.autoGain) {
      const time = target > this.gain ? (this.hold ? .12 : .8) : .04;
      target = this.gain + (target - this.gain) * (1 - Math.exp(-.01 / time));
    }
    target = Math.min(target, ceiling);
    const startGain = Math.min(this.options.autoGain ? this.gain : 1, ceiling);
    const output = new Float32Array(RNN_FRAME);
    for (let i = 0; i < RNN_FRAME; i++) output[i] = mixed[i] * (startGain + (target - startGain) * (i + 1) / RNN_FRAME);
    this.gain = this.options.autoGain ? target : 1;
    return { ...delayed, output, gainDb: 20 * Math.log10(Math.max(.000001, target)), speechProbability };
  }
  destroy() { this.state.destroy(); }
}

export class StereoEnhancementEngine {
  constructor(model, options, onFrame) {
    if (model.frameSize !== RNN_FRAME) throw new Error('Unsupported RNNoise frame size');
    if (!Number.isFinite(options.strength) || options.strength < 0 || options.strength > .95 ||
        ![0, 6, 12, 18, 24].includes(options.maxGainDb) ||
        Object.values(options.maxGainDbByChannel ?? {}).some(value => ![0, 6, 12, 18, 24].includes(value))) throw new Error('Invalid enhancement settings');
    this.model = model; this.options = { ...options }; this.onFrame = onFrame;
    this.closed = false; this.expectedFrame = undefined;
    this.reset();
  }
  reset() {
    const allocated = [];
    const create = (channel, modelInputGain) => {
      const enhancer = new ChannelEnhancer(this.model, { ...this.options, modelInputGain,
        maxGainDb: this.options.maxGainDbByChannel?.[channel] ?? this.options.maxGainDb });
      allocated.push(enhancer); return enhancer;
    };
    try {
      // Detection/live levels always use the original path. The second path is recognition-only.
      this.channels = { left: create('left', 1), right: create('right', 1) };
      this.quietChannels = this.options.noiseSuppression && this.options.strength > 0 ? { left: create('left', MODEL_INPUT_GAIN), right: create('right', MODEL_INPUT_GAIN) } : undefined;
    } catch (error) { for (const channel of allocated) channel.destroy(); throw error; }
    this.input = { left: new Float32Array(RNN_FRAME), right: new Float32Array(RNN_FRAME) };
    this.inputCount = 0; this.inputFirstFrame = 0;
    this.outputCount = 0; this.outputFirstFrame = 0;
    this.output = this.allocateOutput();
    this.lastMetrics = {};
  }
  allocateOutput() { return { left: new Float32Array(2048), right: new Float32Array(2048), rawLeft: new Float32Array(2048), rawRight: new Float32Array(2048), ...(this.quietChannels ? { quietLeft: new Float32Array(2048), quietRight: new Float32Array(2048) } : {}) }; }
  push(frame) {
    if (this.closed) return;
    if (frame.sampleRate !== PROCESSING_RATE || frame.left.length !== frame.right.length ||
        !Number.isSafeInteger(frame.firstFrame) || frame.firstFrame < 0) throw new Error('補正処理には48kHzの独立した2ch PCMが必要です。');
    if (!frame.left.length) return;
    if (this.expectedFrame !== undefined && frame.firstFrame < this.expectedFrame) throw new Error('PCM clock moved backwards');
    if (this.expectedFrame !== undefined && frame.firstFrame !== this.expectedFrame) { this.drain(); this.destroyChannels(); this.reset(); }
    this.expectedFrame = frame.firstFrame + frame.left.length;
    let offset = 0;
    while (offset < frame.left.length) {
      if (!this.inputCount) this.inputFirstFrame = frame.firstFrame + offset;
      const count = Math.min(RNN_FRAME - this.inputCount, frame.left.length - offset);
      this.input.left.set(frame.left.subarray(offset, offset + count), this.inputCount);
      this.input.right.set(frame.right.subarray(offset, offset + count), this.inputCount);
      this.inputCount += count; offset += count;
      if (this.inputCount === RNN_FRAME) { this.processBlock(RNN_FRAME); this.inputCount = 0; }
    }
  }
  processBlock(validLength) {
    const left = this.channels.left.process(this.input.left, this.inputFirstFrame, validLength);
    const right = this.channels.right.process(this.input.right, this.inputFirstFrame, validLength);
    const quietLeft = this.quietChannels?.left.process(this.input.left, this.inputFirstFrame, validLength);
    const quietRight = this.quietChannels?.right.process(this.input.right, this.inputFirstFrame, validLength);
    if (!left || !right || !left.validLength) return;
    this.lastMetrics = { left: { gainDb: left.gainDb, speechProbability: left.speechProbability },
      right: { gainDb: right.gainDb, speechProbability: right.speechProbability } };
    let offset = 0;
    while (offset < left.validLength) {
      if (!this.outputCount) this.outputFirstFrame = left.firstFrame + offset;
      const count = Math.min(2048 - this.outputCount, left.validLength - offset);
      for (const [key, samples] of [['left', left.output], ['right', right.output], ['rawLeft', left.raw], ['rawRight', right.raw], ...(quietLeft && quietRight ? [['quietLeft', quietLeft.output], ['quietRight', quietRight.output]] : [])]) {
        this.output[key].set(samples.subarray(offset, offset + count), this.outputCount);
      }
      this.outputCount += count; offset += count;
      if (this.outputCount === 2048) this.emit();
    }
  }
  emit() {
    if (!this.outputCount) return;
    const data = Object.fromEntries(Object.entries(this.output).map(([key, value]) => [key, value.slice(0, this.outputCount)]));
    const metrics = {};
    for (const [channel, raw] of [['left', 'rawLeft'], ['right', 'rawRight']]) {
      let peak = 0;
      for (const value of data[channel]) peak = Math.max(peak, Math.abs(value));
      metrics[channel] = { ...this.lastMetrics[channel], inputRms: rms(data[raw]), outputRms: rms(data[channel]), peak };
    }
    this.onFrame({ ...data, firstFrame: this.outputFirstFrame, sampleRate: PROCESSING_RATE, enhancement: metrics });
    this.outputCount = 0; this.output = this.allocateOutput();
  }
  drain() {
    if (this.inputCount) {
      this.input.left.fill(0, this.inputCount); this.input.right.fill(0, this.inputCount);
      this.processBlock(this.inputCount); this.inputCount = 0;
    }
    for (let i = 0; i < RNN_DELAY / RNN_FRAME; i++) {
      this.input.left.fill(0); this.input.right.fill(0); this.processBlock(0);
    }
    this.emit();
  }
  destroyChannels() { this.channels.left.destroy(); this.channels.right.destroy(); this.quietChannels?.left.destroy(); this.quietChannels?.right.destroy(); }
  finish() {
    if (this.closed) return;
    this.drain(); this.destroyChannels(); this.closed = true;
  }
}
