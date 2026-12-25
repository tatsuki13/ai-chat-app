CREATE TABLE "minute_parts" (
  "id" TEXT NOT NULL,
  "session_id" TEXT NOT NULL,
  "input_version" TEXT NOT NULL,
  "part_id" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "content" JSONB,
  "last_error" TEXT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "minute_parts_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "minute_parts_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "minute_parts_status_check" CHECK ("status" IN ('succeeded', 'failed')),
  CONSTRAINT "minute_parts_content_check" CHECK ("status" <> 'succeeded' OR ("content" IS NOT NULL AND jsonb_typeof("content") = 'object'))
);
CREATE UNIQUE INDEX "minute_parts_session_id_input_version_part_id_key" ON "minute_parts"("session_id", "input_version", "part_id");
CREATE INDEX "minute_parts_session_id_updated_at_idx" ON "minute_parts"("session_id", "updated_at");
