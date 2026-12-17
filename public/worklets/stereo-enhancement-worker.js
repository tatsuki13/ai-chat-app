import { Rnnoise } from '/vendor/rnnoise/rnnoise.js';
import { StereoEnhancementEngine } from './stereo-enhancement-core.mjs';
let engine;
self.onmessage = async event => {
  const message = event.data;
  try {
    if (message.type === 'init') {
      const model = await Rnnoise.load();
      engine = new StereoEnhancementEngine(model, message.options, frame => {
        self.postMessage({ type: 'frame', frame }, [frame.left.buffer, frame.right.buffer, frame.rawLeft.buffer, frame.rawRight.buffer, ...(frame.quietLeft ? [frame.quietLeft.buffer, frame.quietRight.buffer] : [])]);
      });
      self.postMessage({ type: 'ready' });
    } else if (message.type === 'pcm') {
      if (!engine) throw new Error('補正処理を開始できていません。');
      engine.push(message.frame); self.postMessage({ type: 'accepted' });
    } else if (message.type === 'finish') {
      engine?.finish(); self.postMessage({ type: 'finished' });
    }
  } catch (error) { self.postMessage({ type: 'error', message: error instanceof Error ? error.message : '補正処理に失敗しました。' }); }
};
