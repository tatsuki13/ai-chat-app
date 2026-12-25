-- CreateTable
CREATE TABLE "nonverbal_annotations" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "target_type" TEXT NOT NULL,
    "target_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "researcher_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nonverbal_annotations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "nonverbal_analyses" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "source_hash" TEXT NOT NULL,
    "algorithm_version" TEXT NOT NULL,
    "aggregation_version" TEXT NOT NULL,
    "settings" JSONB NOT NULL,
    "result" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "nonverbal_analyses_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "nonverbal_annotations_session_id_created_at_idx" ON "nonverbal_annotations"("session_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "nonverbal_annotations_session_id_target_type_target_id_revi_key" ON "nonverbal_annotations"("session_id", "target_type", "target_id", "revision");

-- CreateIndex
CREATE INDEX "nonverbal_analyses_session_id_created_at_idx" ON "nonverbal_analyses"("session_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "nonverbal_analyses_session_id_source_hash_key" ON "nonverbal_analyses"("session_id", "source_hash");

-- AddForeignKey
ALTER TABLE "nonverbal_annotations" ADD CONSTRAINT "nonverbal_annotations_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "nonverbal_analyses" ADD CONSTRAINT "nonverbal_analyses_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE nonverbal_annotations ADD CONSTRAINT nonverbal_annotation_revision CHECK (revision > 0),
 ADD CONSTRAINT nonverbal_annotation_target CHECK (target_type IN ('utterance','event','audio_window')),
 ADD CONSTRAINT nonverbal_annotation_payload CHECK (jsonb_typeof(payload)='object');
