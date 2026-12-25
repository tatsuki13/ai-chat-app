CREATE TABLE "shared_analysis_jobs" (
  "session_id" TEXT NOT NULL PRIMARY KEY REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "requested_generation" INTEGER NOT NULL DEFAULT 1,
  "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending', 'running', 'ready', 'failed')),
  "lease_owner" TEXT,
  "lease_expires_at" TIMESTAMP(3),
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "last_error" TEXT,
  "updated_at" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "shared_job_generation_check" CHECK ("requested_generation" > 0 AND "attempts" >= 0)
);
