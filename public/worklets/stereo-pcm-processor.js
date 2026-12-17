/* Native input channels only: never downmix, duplicate, or route input to speakers. */
class StereoPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.left = new Float32Array(2048);
    this.right = new Float32Array(2048);
    this.offset = 0;
    this.firstFrame = 0;
    this.lastChannels = -1;
  }

  process(inputs, outputs) {
    for (const output of outputs) for (const channel of output) channel.fill(0);
    const channels = inputs[0] || [];
    if (channels.length !== this.lastChannels) {
      this.port.postMessage({ type: 'channels', count: channels.length });
      this.lastChannels = channels.length;
    }
    if (channels.length !== 2) { this.offset = 0; return true; }
    for (let i = 0; i < channels[0].length; i++) {
      if (this.offset === 0) this.firstFrame = currentFrame + i;
      this.left[this.offset] = channels[0][i];
      this.right[this.offset++] = channels[1][i];
      if (this.offset === this.left.length) {
        this.port.postMessage({ type: 'pcm', left: this.left, right: this.right,
          firstFrame: this.firstFrame, sampleRate }, [this.left.buffer, this.right.buffer]);
        this.left = new Float32Array(2048);
        this.right = new Float32Array(2048);
        this.offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('stereo-pcm-processor', StereoPcmProcessor);
