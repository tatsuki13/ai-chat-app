import type { Face, Pose } from "./types";

// MediaPipe's packed matrix is column-major. The display sign remains a
// calibration setting until a physical up/down movement has been checked.
export function matrixToPose(data: readonly number[]): Pose | null {
  if (data.length !== 16 || !data.every(Number.isFinite)) return null;
  const lengths = [0, 4, 8].map(i => Math.hypot(data[i], data[i + 1], data[i + 2]));
  if (lengths.some(v => v < 1e-6)) return null;
  const r = (row: number, col: number) => data[col * 4 + row] / lengths[col];
  const dot = (a: number, b: number) => [0, 1, 2].reduce((sum, row) => sum + r(row, a) * r(row, b), 0);
  if (Math.abs(dot(0, 1)) > .05 || Math.abs(dot(0, 2)) > .05 || Math.abs(dot(1, 2)) > .05) return null;
  const determinant = r(0,0)*(r(1,1)*r(2,2)-r(1,2)*r(2,1))-r(0,1)*(r(1,0)*r(2,2)-r(1,2)*r(2,0))+r(0,2)*(r(1,0)*r(2,1)-r(1,1)*r(2,0));
  if (determinant < .95) return null;
  const horizontal = Math.hypot(r(0, 0), r(1, 0));
  if (horizontal < .05) return null;
  const degrees = 180 / Math.PI;
  return { pitch: Math.atan2(r(2, 1), r(2, 2)) * degrees,
    yaw: Math.atan2(-r(2, 0), horizontal) * degrees,
    roll: Math.atan2(r(1, 0), r(0, 0)) * degrees };
}

export function faceFromLandmarks(points: readonly { x: number; y: number }[], matrix?: readonly number[]): Face | null {
  if (!points.length || points.some(p => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return null;
  const xs = points.map(p => p.x), ys = points.map(p => p.y);
  const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
  if (right <= left || bottom <= top) return null;
  return { x: (left + right) / 2, y: (top + bottom) / 2, width: right - left, height: bottom - top,
    pose: matrix ? matrixToPose(matrix) : null };
}

export function qualityReason(face: Face): string | null {
  if (!face.pose) return "pose_unavailable";
  if (face.width < .06 || face.height < .08) return "face_too_small";
  if (face.x - face.width / 2 < .01 || face.x + face.width / 2 > .99 || face.y - face.height / 2 < .01 || face.y + face.height / 2 > .99) return "frame_edge";
  if (Math.abs(face.pose.yaw) > 50 || Math.abs(face.pose.roll) > 40) return "large_rotation";
  return null;
}
