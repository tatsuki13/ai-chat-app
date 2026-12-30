CREATE TABLE "nonverbal_videos" (
  "run_id" TEXT PRIMARY KEY REFERENCES "nonverbal_runs"("id") ON DELETE CASCADE,
  "status" TEXT NOT NULL DEFAULT 'recording' CHECK ("status" IN ('recording', 'completed', 'interrupted', 'failed')),
  "mime_type" TEXT NOT NULL,
  "t_start_ms" INTEGER NOT NULL CHECK ("t_start_ms" >= 0),
  "t_end_ms" INTEGER,
  "start_uncertainty_ms" DOUBLE PRECISION,
  "chunk_count" INTEGER NOT NULL DEFAULT 0 CHECK ("chunk_count" >= 0),
  "byte_length" BIGINT NOT NULL DEFAULT 0 CHECK ("byte_length" >= 0),
  "stop_reason" TEXT,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CHECK ("t_end_ms" IS NULL OR "t_end_ms" >= "t_start_ms")
);
CREATE TABLE "nonverbal_video_chunks" (
  "run_id" TEXT NOT NULL REFERENCES "nonverbal_videos"("run_id") ON DELETE CASCADE,
  "sequence" INTEGER NOT NULL CHECK ("sequence" >= 0),
  "byte_length" INTEGER NOT NULL CHECK ("byte_length" > 0),
  "payload_hash" TEXT NOT NULL,
  PRIMARY KEY ("run_id", "sequence")
);
