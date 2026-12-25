export type Role = "elder" | "caregiver";
export type Pose = { pitch: number; yaw: number; roll: number };
export type Face = { x: number; y: number; width: number; height: number; pose: Pose | null };
export type Observation = { role: Role; faceIndex?: number | null; face: Face | null; valid: boolean; reason: string | null };
export type FrameResult = { type: "frame"; seq: number; capturedAt: number; inferenceMs: number; faces: Face[] };
export type WorkerReply = FrameResult | { type: "ready" } | { type: "error"; message: string };
export type WorkerRequest = { type: "init"; origin: string } | { type: "frame"; seq: number; capturedAt: number; image: ImageBitmap };
