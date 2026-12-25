# Nonverbal prototype assets

- SDK and WASM: `@mediapipe/tasks-vision` 0.10.32, Google, Apache-2.0 (as declared in the npm package). Source and license: https://github.com/google-ai-edge/mediapipe and https://github.com/google-ai-edge/mediapipe/blob/master/LICENSE
- Model: Google MediaPipe Face Landmarker, float16, version 1. Original download: https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task
- Official model information and linked model card: https://developers.google.com/edge/mediapipe/solutions/vision/face_landmarker
- Model SHA-256: `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`.

Assets are obtained by an explicit setup command and are not checked into this repository. The original upstream licenses and model terms apply; this application does not relicense those files. Generated `manifest.json` records the exact SDK and asset hashes for reproducibility. The prototype never downloads assets at runtime.
