import { createNonverbalWorker } from "./worker-factory";
import type { FrameResult, WorkerReply } from "../../nonverbal/types";
import { percentile } from "../../nonverbal/clock";
import { InferenceTiming, type InferenceTimingSummary } from "../../nonverbal/inference-timing";
export type CaptureStage = "model" | "permission" | "video";
export type CameraMetrics = { width: number; height: number; captureFps: number | null; observedCaptureHz: number; analysisHz: number; inferenceP50: number | null; inferenceP95: number | null; dropped: number; processed: number; elapsedMs: number; inferenceDistribution?: InferenceTimingSummary };
export class NonverbalCapture {
  private epoch = 0;
  private worker: Worker | null = null;
  private stream: MediaStream | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private watchdog: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private callback: number | null = null;
  private rejectReady?: (error: Error) => void;
  private cancelPending?: () => void;
  private video: HTMLVideoElement | null = null;
  constructor(private options: { onFrame: (frame: FrameResult) => void; onMetrics: (metrics: CameraMetrics) => void; onError: (message: string) => void; onStage?: (stage: CaptureStage) => void }) {}
  getVideoStream() { return this.stream; }
  stop() {
    this.epoch++;
    this.cancelPending?.(); this.cancelPending = undefined;
    if (this.callback !== null) this.video?.cancelVideoFrameCallback?.(this.callback);
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearTimeout(this.watchdog);
    if (this.healthTimer) clearInterval(this.healthTimer); this.healthTimer = null;
    this.rejectReady?.(new Error("カメラの開始を中止しました。")); this.rejectReady = undefined;
    this.worker?.terminate(); this.worker = null;
    this.stream?.getTracks().forEach(track => track.stop()); this.stream = null;
    if (this.video) this.video.srcObject = null;
    this.video = null; this.callback = null; this.timer = null; this.watchdog = null;
  }
  private async waitFor<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout>, cancel: () => void;
    try {
      return await new Promise<T>((resolve, reject) => {
        cancel = () => reject(new Error("カメラの開始を中止しました。"));
        this.cancelPending = cancel;
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
        operation.then(resolve, reject);
      });
    } finally {
      clearTimeout(timer);
      if (this.cancelPending === cancel) this.cancelPending = undefined;
    }
  }
  async start(video: HTMLVideoElement, deviceId?: string, modelOnly = false): Promise<void> {
    this.stop();
    const epoch = this.epoch;
    const active = () => epoch === this.epoch;
    const fail = (message: string) => { if (active()) { this.stop(); this.options.onError(message); } };
    if (!window.isSecureContext || !window.Worker || !window.createImageBitmap) throw new Error("localhostの対応ブラウザで開いてください。");
    this.video = video;
    const worker = createNonverbalWorker();
    this.worker = worker;
    let cameraFrames = 0, processed = 0, dropped = 0, busy = false, seq = 0, nextAnalysisAt = 0, lastMediaTime = -1;
    let started = performance.now(), lastCapturedAt = started;
    const timings: number[] = [];
    const inferenceTiming = new InferenceTiming();
    worker.onerror = () => fail("解析Workerが停止しました。ブラウザの対応状況を確認してください。");
    try {
      this.options.onStage?.("model");
      await new Promise<void>((resolve, reject) => {
        this.rejectReady = reject;
        this.watchdog = setTimeout(() => { reject(new Error("モデルの初期化がタイムアウトしました。")); }, 45000);
        worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
          if (!active()) return;
          if (data.type === "ready") { if (this.watchdog) clearTimeout(this.watchdog); this.watchdog = null; this.rejectReady = undefined; resolve(); }
          else if (data.type === "error") reject(new Error(data.message));
        };
        worker.postMessage({ type: "init", origin: location.origin });
      });
      if (!active()) return;
      if (modelOnly) { this.stop(); return; }
      if (!navigator.mediaDevices?.getUserMedia) throw new Error("このブラウザではカメラを利用できません。");
      // Model initialization has completed before requesting camera permission.
      this.options.onStage?.("permission");
      const request = navigator.mediaDevices.getUserMedia({ audio: false, video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: "user" }) } }).then(stream => {
        // getUserMedia has no cancellation API. Close a stream even if the
        // permission prompt is accepted after cancellation or our timeout.
        if (!active()) stream.getTracks().forEach(track => track.stop());
        return stream;
      });
      const stream = await this.waitFor(request, 30000, "カメラの許可または接続が30秒以内に完了しませんでした。ブラウザ・OSのカメラ権限を確認してください。アプリ内ブラウザで進まない場合は、このPCの通常のブラウザで同じURLを開いてください。");
      if (!active()) { stream.getTracks().forEach(track => track.stop()); return; }
      this.stream = stream;
      const track = stream.getVideoTracks()[0];
      if (!track) throw new Error("映像トラックを取得できませんでした。");
      track.onended = () => fail("カメラの接続が終了しました。役割を確認して再接続してください。");
      track.onmute = () => fail("カメラの映像が中断しました。役割を確認して再接続してください。");
      this.options.onStage?.("video");
      video.srcObject = stream; await this.waitFor(video.play(), 15000, "カメラには接続しましたが、映像を再生できませんでした。他のアプリでのカメラ使用と、ブラウザのカメラ設定を確認してください。");
      if (!active()) return;
      started = performance.now(); lastCapturedAt = started; nextAnalysisAt = started;
      // A frozen source may never invoke requestVideoFrameCallback again.
      // An independent watchdog prevents the last valid pose staying live.
      this.healthTimer = setInterval(() => { if (active() && performance.now() - lastCapturedAt > 2000) fail("カメラから新しい映像を取得できないため停止しました。再接続してください。"); }, 500);
      worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        if (!active()) return;
        if (data.type === "error") { fail(data.message); return; }
        if (data.type !== "frame") return;
        if (this.watchdog) clearTimeout(this.watchdog); this.watchdog = null;
        busy = false; processed++; inferenceTiming.add(data.inferenceMs);
        if (Number.isFinite(data.inferenceMs) && data.inferenceMs >= 0 && data.inferenceMs <= 1e12) timings.push(data.inferenceMs);
        if (timings.length > 600) timings.shift();
        this.options.onFrame(data);
        const settings = track.getSettings(), elapsedMs = Math.max(1, performance.now() - started);
        this.options.onMetrics({ width: settings.width || video.videoWidth, height: settings.height || video.videoHeight, captureFps: settings.frameRate ?? null,
          observedCaptureHz: cameraFrames * 1000 / elapsedMs, analysisHz: processed * 1000 / elapsedMs, inferenceP50: percentile(timings, .5), inferenceP95: percentile(timings, .95), dropped, processed, elapsedMs, inferenceDistribution: inferenceTiming.summary() });
      };
      const capture = async (_now: number, metadata?: VideoFrameCallbackMetadata) => {
        if (!active()) return;
        if (this.timer) clearTimeout(this.timer); this.timer = null; this.callback = null;
        const at = performance.now();
        // A long interruption creates a new measurement instead of bridging it.
        if (at - lastCapturedAt > 2000) { fail("映像取得に中断がありました。新しい計測として再接続してください。"); return; }
        const mediaTime = metadata?.mediaTime ?? video.currentTime;
        if (video.readyState >= 2 && mediaTime !== lastMediaTime) {
          lastCapturedAt = at; lastMediaTime = mediaTime; cameraFrames++;
          if (at >= nextAnalysisAt) {
            // Keep a fixed 10Hz grid: anchoring every delay to the last camera
            // frame drifts to ~7.5Hz when three 30fps intervals are just <100ms.
            // Skip overdue slots; never send catch-up frames or queue work.
            nextAnalysisAt += (Math.floor((at - nextAnalysisAt) / 100) + 1) * 100;
            if (busy) dropped++;
            else {
              busy = true;
              try {
                // This timestamp precedes conversion, transfer, inference and DB I/O.
                const image = await createImageBitmap(video);
                if (!active()) { image.close(); return; }
                worker.postMessage({ type: "frame", seq: seq++, capturedAt: at, image }, [image]);
                this.watchdog = setTimeout(() => fail("カメラ解析が応答しません。再接続してください。"), 5000);
              } catch { fail("映像フレームを解析へ渡せませんでした。"); return; }
            }
          }
        }
        if (!active()) return;
        if (typeof video.requestVideoFrameCallback === "function") {
          this.callback = video.requestVideoFrameCallback(capture);
          // A compact research panel need not paint video. Fall back to decoded
          // video time when no compositor callback arrives; keep one schedule.
          this.timer = setTimeout(() => {
            if (this.callback !== null) video.cancelVideoFrameCallback?.(this.callback);
            this.callback = null; void capture(performance.now());
          }, 100);
        }
        else this.timer = setTimeout(() => void capture(performance.now()), 33);
      };
      void capture(performance.now());
    } catch (error) {
      if (!active()) return;
      this.stop();
      if (error instanceof DOMException && error.name === "NotAllowedError") throw new Error("カメラが許可されていません。ブラウザとOSのカメラ権限を確認してください。");
      if (error instanceof DOMException && error.name === "NotFoundError") throw new Error("カメラが見つかりません。内蔵カメラの接続を確認してください。");
      if (error instanceof DOMException && error.name === "NotReadableError") throw new Error("カメラを読み取れません。他のアプリが使用していないか、OSで使用が制限されていないか確認してください。");
      if (error instanceof DOMException && error.name === "OverconstrainedError") throw new Error("選択したカメラ設定を利用できません。カメラを選択し直して開始してください。");
      throw error;
    }
  }
}
