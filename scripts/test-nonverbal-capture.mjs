import test from "node:test";
import assert from "node:assert/strict";
import { tsLoader } from "./test-helpers/load-ts.mjs";
let worker;
class FakeWorker {
  messages = []; terminated = false;
  postMessage(message) { this.messages.push(message); if (message.type === "init") queueMicrotask(() => this.onmessage?.({ data: { type: "ready" } })); }
  terminate() { this.terminated = true; }
}
const load = tsLoader({ "lib/client/nonverbal/worker-factory.ts": { createNonverbalWorker: () => worker = new FakeWorker() } });
const { NonverbalCapture } = load("lib/client/nonverbal/capture.ts");
let releaseCamera, track, video, callbacks, images, errors, stages;
function setup(onMetrics = () => {}) {
  callbacks = []; images = []; errors = []; stages = [];
  track = { stopped: false, stop() { this.stopped = true; }, getSettings: () => ({ width: 1280, height: 720, frameRate: 30 }) };
  video = { srcObject: null, readyState: 2, currentTime: 0, videoWidth: 1280, videoHeight: 720, play: async () => {}, requestVideoFrameCallback: fn => { callbacks.push(fn); return callbacks.length; }, cancelVideoFrameCallback: () => {} };
  global.window = { isSecureContext: true, Worker: FakeWorker, createImageBitmap: true };
  global.location = { origin: "http://127.0.0.1:3012" };
  Object.defineProperty(global, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia: () => new Promise(resolve => { releaseCamera = () => resolve({ getTracks: () => [track], getVideoTracks: () => [track] }); }) } } });
  global.createImageBitmap = async () => { const image = { closed: false, close() { this.closed = true; } }; images.push(image); return image; };
  return new NonverbalCapture({ onStage: stage => stages.push(stage), onFrame() {}, onMetrics, onError: error => errors.push(error) });
}
const tick = () => new Promise(resolve => setImmediate(resolve));
test("model-only mode never requests a camera and terminates its worker", async () => {
  const capture = setup(); let requested = false; navigator.mediaDevices.getUserMedia = async () => { requested = true; throw new Error("unexpected"); };
  await capture.start(video, undefined, true); assert.equal(requested, false); assert.equal(worker.terminated, true);
});
test("stop during camera permission closes a late stream and cannot restart video", async () => {
  const capture = setup(), starting = capture.start(video); await tick(); capture.stop(); await starting; releaseCamera(); await tick();
  assert.equal(track.stopped, true); assert.equal(video.srcObject, null); assert.equal(worker.terminated, true);
});
test("capture requests no audio; stop and device mute release all tracks", async () => {
  const capture = setup(); let constraints;
  const getUserMedia = navigator.mediaDevices.getUserMedia;
  navigator.mediaDevices.getUserMedia = input => { constraints = input; return getUserMedia(input); };
  const starting = capture.start(video); await tick(); releaseCamera(); await starting; await tick();
  assert.equal(constraints.audio, false); assert.equal(worker.messages.filter(m => m.type === "frame").length, 1);
  track.onmute(); assert.equal(track.stopped, true); assert.equal(video.srcObject, null); assert.equal(worker.terminated, true); assert.equal(errors.length, 1);
});
test("a bitmap arriving after stop is closed without transfer", async () => {
  const capture = setup(); let releaseImage;
  global.createImageBitmap = () => new Promise(resolve => { releaseImage = resolve; });
  const starting = capture.start(video); await tick(); releaseCamera(); await starting;
  capture.stop(); const image = { closed: false, close() { this.closed = true; } }; releaseImage(image); await tick();
  assert.equal(image.closed, true); assert.equal(worker.messages.filter(m => m.type === "frame").length, 0); assert.equal(track.stopped, true);
});

test("slow inference drops frames without queuing and reports observed camera frequency separately", async () => {
  const original = global.performance; let now = 1000, measurement;
  Object.defineProperty(global, "performance", { configurable: true, value: { now: () => now } });
  const capture = setup(value => measurement = value);
  try {
    const starting = capture.start(video); await tick(); releaseCamera(); await starting; await tick();
    assert.equal(worker.messages.filter(m => m.type === "frame").length, 1);
    now = 1110; await callbacks.shift()(now, { mediaTime: 1 });
    assert.equal(worker.messages.filter(m => m.type === "frame").length, 1);
    worker.onmessage({ data: { type: "frame", seq: 0, capturedAt: 1000, inferenceMs: 110, faces: [] } });
    assert.equal(measurement.dropped, 1); assert.equal(measurement.processed, 1); assert.ok(measurement.observedCaptureHz > measurement.analysisHz);
  } finally { capture.stop(); Object.defineProperty(global, "performance", { configurable: true, value: original }); }
});

test("a source that stops delivering frames is stopped by an independent watchdog", async t => {
  const original = global.performance; let now = 1000;
  Object.defineProperty(global, "performance", { configurable: true, value: { now: () => now } });
  t.mock.timers.enable({ apis: ["setInterval"] });
  const capture = setup();
  try {
    const starting = capture.start(video); await tick(); releaseCamera(); await starting;
    now = 4000; t.mock.timers.tick(500);
    assert.equal(track.stopped, true); assert.equal(worker.terminated, true); assert.equal(video.srcObject, null); assert.equal(errors.length, 1);
  } finally { capture.stop(); Object.defineProperty(global, "performance", { configurable: true, value: original }); }
});

test("unanswered camera permission times out, terminates the worker, and releases a late stream", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const capture = setup(), starting = capture.start(video);
  await tick(); assert.deepEqual(stages, ["model", "permission"]);
  const rejected = assert.rejects(starting, /30秒/);
  t.mock.timers.tick(30000); await rejected;
  assert.equal(worker.terminated, true); assert.equal(video.srcObject, null);
  releaseCamera(); await tick(); assert.equal(track.stopped, true);
});

test("video playback that never starts times out and closes its camera", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const capture = setup(); let releasePlayback;
  video.play = () => new Promise(resolve => { releasePlayback = resolve; });
  const starting = capture.start(video); await tick(); releaseCamera(); await tick();
  assert.deepEqual(stages, ["model", "permission", "video"]);
  const rejected = assert.rejects(starting, /映像を再生できません/);
  t.mock.timers.tick(15000); await rejected;
  assert.equal(track.stopped, true); assert.equal(worker.terminated, true); assert.equal(video.srcObject, null);
  releasePlayback(); await tick(); assert.equal(video.srcObject, null);
});

test("analysis maintains the 10Hz target when camera frame intervals are slightly below 1/30 second", async () => {
  const original = global.performance; let now = 1000;
  Object.defineProperty(global, "performance", { configurable: true, value: { now: () => now } });
  const capture = setup();
  try {
    const starting = capture.start(video); await tick(); releaseCamera(); await starting; await tick();
    let answered = 0;
    const reply = () => {
      const frames = worker.messages.filter(m => m.type === "frame");
      if (frames.length > answered) { const message = frames.at(-1); worker.onmessage({ data: { type: "frame", seq: message.seq, capturedAt: message.capturedAt, inferenceMs: 10, faces: [] } }); answered = frames.length; }
    };
    reply();
    for (let index=1; index<=30; index++) { now = 1000 + index * 33.2; await callbacks.shift()(now, { mediaTime: index * .0332 }); reply(); }
    assert.equal(answered, 10); // Ten samples in [0, 996]ms, without bursts.
    assert.equal(worker.messages.filter(m => m.type === "frame").length, 10);
  } finally { capture.stop(); Object.defineProperty(global, "performance", { configurable: true, value: original }); }
});

test("compact video keeps acquiring decoded frames when compositor callbacks do not arrive",async t=>{
  const original=global.performance;let now=1000;
  Object.defineProperty(global,"performance",{configurable:true,value:{now:()=>now}});
  t.mock.timers.enable({apis:["setTimeout"]});
  const capture=setup();
  try{
    const starting=capture.start(video);await tick();releaseCamera();await starting;await tick();
    worker.onmessage({data:{type:"frame",seq:0,capturedAt:1000,inferenceMs:20,faces:[]}});
    now=1100;video.currentTime=.1;t.mock.timers.tick(100);await tick();
    assert.equal(worker.messages.filter(m=>m.type==="frame").length,2);
    worker.onmessage({data:{type:"frame",seq:1,capturedAt:1100,inferenceMs:20,faces:[]}});
    now=1200;video.currentTime=.2;t.mock.timers.tick(100);await tick();
    assert.equal(worker.messages.filter(m=>m.type==="frame").length,3);
    capture.stop();now=1300;video.currentTime=.3;t.mock.timers.tick(100);await tick();
    assert.equal(worker.messages.filter(m=>m.type==="frame").length,3);
  }finally{capture.stop();Object.defineProperty(global,"performance",{configurable:true,value:original});}
});

test('capture accumulates the whole activation and resets timing statistics on restart', async()=>{
 const original=global.performance;let now=1000,measurement;
 Object.defineProperty(global,'performance',{configurable:true,value:{now:()=>now}});
 const capture=setup(value=>measurement=value);
 try{
  const starting=capture.start(video);await tick();releaseCamera();await starting;await tick();
  for(let i=0;i<650;i++){
   if(i){now+=100;await callbacks.shift()(now,{mediaTime:i/10});await tick();}
   worker.onmessage({data:{type:'frame',seq:i,capturedAt:now,inferenceMs:i<50?100.2:10.2,faces:[]}});
  }
  assert.equal(measurement.inferenceP95,10.2);assert.equal(measurement.inferenceDistribution.p95UpperMs,101);assert.equal(measurement.inferenceDistribution.sampleCount,650);
  capture.stop();callbacks=[];
  const restarting=capture.start(video);await tick();releaseCamera();await restarting;await tick();
  worker.onmessage({data:{type:'frame',seq:0,capturedAt:now,inferenceMs:2.1,faces:[]}});
  assert.equal(measurement.inferenceDistribution.sampleCount,1);assert.equal(measurement.inferenceDistribution.p95UpperMs,3);
 }finally{capture.stop();Object.defineProperty(global,'performance',{configurable:true,value:original});}
});
