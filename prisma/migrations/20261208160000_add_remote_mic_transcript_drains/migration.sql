CREATE TABLE "remote_mic_transcript_drains" (
    "session_id" TEXT NOT NULL,
    "request_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "elder_pending" BOOLEAN NOT NULL,
    "caregiver_pending" BOOLEAN NOT NULL,
    CONSTRAINT "remote_mic_transcript_drains_pkey" PRIMARY KEY ("session_id"),
    CONSTRAINT "remote_mic_transcript_drains_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
