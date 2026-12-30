// Shared recording limits and playback mapping. Video time zero is the
// MediaRecorder.start() call, not a frame-exact acquisition timestamp.
export const VIDEO_MIME_TYPES = ["video/webm;codecs=vp8", "video/webm", "video/mp4"] as const;
export const VIDEO_CHUNK_BYTES = 16 * 1024 * 1024;
export const VIDEO_QUEUE_BYTES = 48 * 1024 * 1024;
export type VideoMetadata = {
  runId: string; status: "recording" | "completed" | "interrupted" | "failed";
  mimeType: string; tStartMs: number; tEndMs: number | null;
  startUncertaintyMs: number | null; chunkCount: number; byteLength: number;
  stopReason: string | null;
};
export function videoClip(video: VideoMetadata, startMs: number, endMs = startMs, paddingMs = 3000) {
  if (video.tEndMs === null || startMs < video.tStartMs || startMs >= video.tEndMs) return null;
  return {
    start: Math.max(0, startMs - paddingMs - video.tStartMs) / 1000,
    end: (Math.min(video.tEndMs, Math.max(startMs, endMs) + paddingMs) - video.tStartMs) / 1000,
  };
}
export function byteRange(header: string | null, size: number): { start: number; end: number } | null {
  if (!size) return null;
  if (!header) return { start: 0, end: size - 1 };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || !match[1] && !match[2]) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 0 && start <= end && start < size ? { start, end } : null;
}
