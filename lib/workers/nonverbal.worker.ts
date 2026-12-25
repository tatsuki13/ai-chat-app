/// <reference lib="webworker" />
import { FaceLandmarker, FilesetResolver } from "@mediapipe/tasks-vision";
import { faceFromLandmarks } from "../nonverbal/pose";
import type { WorkerReply, WorkerRequest } from "../nonverbal/types";
const scope = self as unknown as DedicatedWorkerGlobalScope;
let detector: FaceLandmarker | null = null;
const send = (message: WorkerReply) => scope.postMessage(message);
scope.onmessage = async ({ data }: MessageEvent<WorkerRequest>) => {
  if (data.type === "init") {
    try {
      if (new URL(data.origin).origin !== scope.location.origin) throw new Error("nonlocal_origin");
      const base = new URL("/nonverbal/", data.origin).href;
      const response = await fetch(`${base}manifest.json`, { cache: "no-store", redirect: "error" });
      if (!response.ok) throw new Error("assets_missing");
      const manifest = await response.json();
      if (manifest.sdk !== "0.10.32" || manifest.modelSha256 !== "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff" || !Array.isArray(manifest.files)) throw new Error("assets_invalid");
      // Verify every local asset before the SDK can execute it. Only fixed paths
      // are accepted; the manifest cannot redirect loading to another origin.
      const expected = ["face_landmarker.task", "wasm/vision_wasm_internal.js", "wasm/vision_wasm_internal.wasm", "wasm/vision_wasm_nosimd_internal.js", "wasm/vision_wasm_nosimd_internal.wasm"];
      for (const name of expected) {
        const item = manifest.files.find((entry: { name: string }) => entry.name === name);
        if (!item || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error("assets_invalid");
        const asset = await fetch(`${base}${name}`, { redirect: "error" });
        if (!asset.ok) throw new Error("assets_missing");
        const bytes = await asset.arrayBuffer();
        const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(n => n.toString(16).padStart(2, "0")).join("");
        if (hash !== item.sha256) throw new Error("assets_invalid");
      }
      const vision = await FilesetResolver.forVisionTasks(`${base}wasm`);
      detector = await FaceLandmarker.createFromOptions(vision, { baseOptions: { modelAssetPath: `${base}face_landmarker.task`, delegate: "CPU" }, runningMode: "VIDEO", numFaces: 2, outputFacialTransformationMatrixes: true, outputFaceBlendshapes: false });
      // Exercise inference once without a camera. This proves more than
      // loading a WASM file and makes the model-only check useful on headless PCs.
      const canvas = new OffscreenCanvas(256, 256);
      const context = canvas.getContext("2d");
      if (!context) throw new Error("canvas_unavailable");
      context.fillStyle = "#808080"; context.fillRect(0, 0, 256, 256);
      const image = canvas.transferToImageBitmap();
      try { detector.detectForVideo(image, 0); } finally { image.close(); }
      send({ type: "ready" });
    } catch { send({ type: "error", message: "モデルの初期化に失敗しました。ローカルアセットの準備とブラウザの対応状況を確認してください。" }); }
    return;
  }
  if (data.type === "frame") {
    try {
      if (!detector) throw new Error("not_ready");
      const started = performance.now();
      const result = detector.detectForVideo(data.image, data.capturedAt);
      const faces = result.faceLandmarks.map((points, index) => faceFromLandmarks(points, result.facialTransformationMatrixes[index]?.data)).filter((face): face is NonNullable<typeof face> => face !== null);
      send({ type: "frame", seq: data.seq, capturedAt: data.capturedAt, inferenceMs: performance.now() - started, faces });
    } catch { send({ type: "error", message: "カメラ解析を停止しました。対応ブラウザで再接続してください。" }); }
    finally { data.image.close(); }
  }
};
