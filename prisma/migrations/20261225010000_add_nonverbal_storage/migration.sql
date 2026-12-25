-- CreateTable
CREATE TABLE "nonverbal_runs" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "model_name" TEXT NOT NULL,
    "model_version" TEXT NOT NULL,
    "model_sha256" TEXT NOT NULL,
    "sdk_version" TEXT NOT NULL,
    "role_assignment" JSONB NOT NULL,
    "requested_camera" JSONB NOT NULL,
    "actual_camera" JSONB NOT NULL,
    "clock_sync" JSONB NOT NULL,
    "detector_parameters" JSONB NOT NULL,
    "payload_hash" TEXT NOT NULL,
    "started_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMP(3),
    "t_start_ms" INTEGER NOT NULL,
    "t_end_ms" INTEGER,
    "last_heartbeat_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stop_reason" TEXT,
    "metrics" JSONB,

    CONSTRAINT "nonverbal_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nonverbal_chunks" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "chunk_seq" INTEGER NOT NULL,
    "t_start_ms" INTEGER NOT NULL,
    "t_end_ms" INTEGER NOT NULL,
    "schema_version" INTEGER NOT NULL DEFAULT 1,
    "payload_hash" TEXT NOT NULL,
    "samples" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nonverbal_chunks_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nonverbal_events" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "event_type" TEXT NOT NULL,
    "role" TEXT,
    "t_start_ms" INTEGER NOT NULL,
    "t_end_ms" INTEGER,
    "utterance_id" TEXT,
    "prompt_event_id" TEXT,
    "topic_id" TEXT,
    "topic_index" INTEGER,
    "playback_id" TEXT,
    "time_method" TEXT NOT NULL,
    "timing_uncertainty_ms" DOUBLE PRECISION,
    "status" TEXT NOT NULL,
    "algorithm_version" TEXT,
    "parameters" JSONB,
    "quality" JSONB,
    "metadata" JSONB,
    "payload_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nonverbal_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nonverbal_summaries" (
    "id" TEXT NOT NULL,
    "run_id" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "scope_key" TEXT NOT NULL,
    "t_start_ms" INTEGER NOT NULL,
    "t_end_ms" INTEGER NOT NULL,
    "nod_count" INTEGER,
    "candidate_listener_ms" DOUBLE PRECISION NOT NULL,
    "valid_listener_ms" DOUBLE PRECISION NOT NULL,
    "nods_per_minute" DOUBLE PRECISION,
    "coverage_percent" DOUBLE PRECISION,
    "aggregation_version" TEXT NOT NULL,
    "analysis_revision" TEXT NOT NULL,
    "parameters" JSONB NOT NULL,
    "quality_status" TEXT NOT NULL,

    CONSTRAINT "nonverbal_summaries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "nonverbal_runs_session_id_started_at_idx" ON "nonverbal_runs"("session_id", "started_at");

-- CreateIndex
CREATE INDEX "nonverbal_runs_status_last_heartbeat_at_idx" ON "nonverbal_runs"("status", "last_heartbeat_at");

-- CreateIndex
CREATE INDEX "nonverbal_chunks_run_id_t_start_ms_idx" ON "nonverbal_chunks"("run_id", "t_start_ms");

-- CreateIndex
CREATE UNIQUE INDEX "nonverbal_chunks_run_id_role_chunk_seq_key" ON "nonverbal_chunks"("run_id", "role", "chunk_seq");

-- CreateIndex
CREATE INDEX "nonverbal_events_run_id_event_type_t_start_ms_idx" ON "nonverbal_events"("run_id", "event_type", "t_start_ms");

-- CreateIndex
CREATE INDEX "nonverbal_events_utterance_id_idx" ON "nonverbal_events"("utterance_id");

-- CreateIndex
CREATE UNIQUE INDEX "nonverbal_summaries_run_id_role_scope_key_analysis_revision_key" ON "nonverbal_summaries"("run_id", "role", "scope_key", "analysis_revision");

-- AddForeignKey
ALTER TABLE "nonverbal_runs" ADD CONSTRAINT "nonverbal_runs_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nonverbal_chunks" ADD CONSTRAINT "nonverbal_chunks_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "nonverbal_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nonverbal_events" ADD CONSTRAINT "nonverbal_events_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "nonverbal_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nonverbal_events" ADD CONSTRAINT "nonverbal_events_utterance_id_fkey" FOREIGN KEY ("utterance_id") REFERENCES "utterances"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nonverbal_summaries" ADD CONSTRAINT "nonverbal_summaries_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "nonverbal_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE nonverbal_runs ADD CONSTRAINT nonverbal_run_status CHECK (status IN ('running','completed','aborted')),
 ADD CONSTRAINT nonverbal_run_times CHECK (t_start_ms >= 0 AND (t_end_ms IS NULL OR t_end_ms >= t_start_ms));
ALTER TABLE nonverbal_chunks ADD CONSTRAINT nonverbal_chunk_role CHECK (role IN ('elder','caregiver')),
 ADD CONSTRAINT nonverbal_chunk_times CHECK (chunk_seq >= 0 AND t_start_ms >= 0 AND t_end_ms >= t_start_ms),
 ADD CONSTRAINT nonverbal_chunk_version CHECK (schema_version = 1);
ALTER TABLE nonverbal_events ADD CONSTRAINT nonverbal_event_role CHECK (role IS NULL OR role IN ('elder','caregiver')),
 ADD CONSTRAINT nonverbal_event_times CHECK (t_start_ms >= 0 AND (t_end_ms IS NULL OR t_end_ms >= t_start_ms));
ALTER TABLE nonverbal_summaries ADD CONSTRAINT nonverbal_summary_role CHECK (role IN ('elder','caregiver')),
 ADD CONSTRAINT nonverbal_summary_times CHECK (t_start_ms >= 0 AND t_end_ms >= t_start_ms),
 ADD CONSTRAINT nonverbal_summary_counts CHECK ((nod_count IS NULL OR nod_count >= 0) AND candidate_listener_ms >= 0 AND valid_listener_ms >= 0 AND valid_listener_ms <= candidate_listener_ms),
 ADD CONSTRAINT nonverbal_summary_coverage CHECK (coverage_percent IS NULL OR coverage_percent BETWEEN 0 AND 100);

CREATE FUNCTION nonverbal_samples_valid(payload JSONB, first_ms INT, last_ms INT) RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE sample JSONB; previous_ms NUMERIC := -1; current_ms NUMERIC; first_seen NUMERIC;
BEGIN
 IF jsonb_typeof(payload) <> 'array' OR jsonb_array_length(payload) NOT BETWEEN 1 AND 100 THEN RETURN FALSE; END IF;
 FOR sample IN SELECT jsonb_array_elements(payload) LOOP
  IF jsonb_typeof(sample) <> 'object' OR jsonb_typeof(sample->'t_ms') IS DISTINCT FROM 'number' OR jsonb_typeof(sample->'valid') IS DISTINCT FROM 'boolean' THEN RETURN FALSE; END IF;
  current_ms := (sample->>'t_ms')::NUMERIC;
  IF current_ms < 0 OR current_ms > 2000000000 OR trunc(current_ms) <> current_ms OR current_ms <= previous_ms THEN RETURN FALSE; END IF;
  IF first_seen IS NULL THEN first_seen := current_ms; END IF;
  previous_ms := current_ms;
  IF (sample->>'valid')::BOOLEAN THEN
   IF jsonb_typeof(sample->'pitch') IS DISTINCT FROM 'number' OR jsonb_typeof(sample->'yaw') IS DISTINCT FROM 'number' OR jsonb_typeof(sample->'roll') IS DISTINCT FROM 'number' OR sample->'reason' IS DISTINCT FROM 'null'::JSONB THEN RETURN FALSE; END IF;
   IF abs((sample->>'pitch')::NUMERIC) > 180 OR abs((sample->>'yaw')::NUMERIC) > 180 OR abs((sample->>'roll')::NUMERIC) > 180 THEN RETURN FALSE; END IF;
  ELSE
   IF sample->'pitch' IS DISTINCT FROM 'null'::JSONB OR sample->'yaw' IS DISTINCT FROM 'null'::JSONB OR sample->'roll' IS DISTINCT FROM 'null'::JSONB OR jsonb_typeof(sample->'reason') IS DISTINCT FROM 'string' OR (sample->>'reason') !~ '^[a-z_]{1,64}$' THEN RETURN FALSE; END IF;
  END IF;
 END LOOP;
 RETURN first_seen = first_ms AND previous_ms = last_ms;
EXCEPTION WHEN OTHERS THEN RETURN FALSE;
END; $$;
ALTER TABLE nonverbal_chunks ADD CONSTRAINT nonverbal_samples_check CHECK (nonverbal_samples_valid(samples, t_start_ms, t_end_ms));
