-- CreateTable
CREATE TABLE "shared_dialogue_versions" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "based_on_revision" INTEGER NOT NULL,
    "input_key" TEXT NOT NULL,
    "source_fingerprint" TEXT NOT NULL,
    "source_snapshot" JSONB NOT NULL,
    "source_count" INTEGER NOT NULL,
    "processed_through_utterance_id" TEXT,
    "analysis_config" JSONB NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_dialogue_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_information_revisions" (
    "id" TEXT NOT NULL,
    "session_id" TEXT NOT NULL,
    "version_id" TEXT NOT NULL,
    "information_id" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "content" TEXT NOT NULL,
    "subject_speaker" TEXT NOT NULL,
    "relation_type" TEXT NOT NULL,
    "previous_revision_id" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "shared_information_revisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_evidence_pairs" (
    "id" TEXT NOT NULL,
    "information_revision_id" TEXT NOT NULL,
    "ordinal" INTEGER NOT NULL,
    "context_utterance_ids" JSONB NOT NULL,
    "evidence_utterance_ids" JSONB NOT NULL,
    "start_utterance_id" TEXT NOT NULL,
    "end_utterance_id" TEXT NOT NULL,

    CONSTRAINT "shared_evidence_pairs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "shared_slot_assignments" (
    "id" TEXT NOT NULL,
    "information_revision_id" TEXT NOT NULL,
    "main_slot_id" TEXT NOT NULL,
    "sub_slot_id" TEXT NOT NULL,

    CONSTRAINT "shared_slot_assignments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "shared_dialogue_versions_id_session_id_key" ON "shared_dialogue_versions"("id", "session_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_dialogue_versions_session_id_revision_key" ON "shared_dialogue_versions"("session_id", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "shared_dialogue_versions_session_id_input_key_key" ON "shared_dialogue_versions"("session_id", "input_key");

-- CreateIndex
CREATE INDEX "shared_information_revisions_session_id_version_id_idx" ON "shared_information_revisions"("session_id", "version_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_information_revisions_id_session_id_information_id_key" ON "shared_information_revisions"("id", "session_id", "information_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_information_revisions_session_id_information_id_revi_key" ON "shared_information_revisions"("session_id", "information_id", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "shared_evidence_pairs_information_revision_id_ordinal_key" ON "shared_evidence_pairs"("information_revision_id", "ordinal");

-- CreateIndex
CREATE INDEX "shared_slot_assignments_main_slot_id_sub_slot_id_idx" ON "shared_slot_assignments"("main_slot_id", "sub_slot_id");

-- CreateIndex
CREATE UNIQUE INDEX "shared_slot_assignments_information_revision_id_main_slot_i_key" ON "shared_slot_assignments"("information_revision_id", "main_slot_id", "sub_slot_id");

-- AddForeignKey
ALTER TABLE "shared_dialogue_versions" ADD CONSTRAINT "shared_dialogue_versions_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_information_revisions" ADD CONSTRAINT "shared_information_revisions_version_id_session_id_fkey" FOREIGN KEY ("version_id", "session_id") REFERENCES "shared_dialogue_versions"("id", "session_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_information_revisions" ADD CONSTRAINT "shared_information_revisions_previous_revision_id_session__fkey" FOREIGN KEY ("previous_revision_id", "session_id", "information_id") REFERENCES "shared_information_revisions"("id", "session_id", "information_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "shared_evidence_pairs" ADD CONSTRAINT "shared_evidence_pairs_information_revision_id_fkey" FOREIGN KEY ("information_revision_id") REFERENCES "shared_information_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "shared_slot_assignments" ADD CONSTRAINT "shared_slot_assignments_information_revision_id_fkey" FOREIGN KEY ("information_revision_id") REFERENCES "shared_information_revisions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Application validation additionally checks membership and ordering inside each archived range.
ALTER TABLE "shared_dialogue_versions"
  ADD CONSTRAINT "shared_version_revision_check" CHECK ("based_on_revision" >= 0 AND "revision" = "based_on_revision" + 1),
  ADD CONSTRAINT "shared_version_sources_check" CHECK (
    "source_count" >= 0 AND jsonb_typeof("source_snapshot") = 'array'
    AND jsonb_array_length("source_snapshot") = "source_count"
    AND (("source_count" = 0 AND "processed_through_utterance_id" IS NULL)
      OR ("source_count" > 0 AND "processed_through_utterance_id" IS NOT NULL
        AND COALESCE("source_snapshot"->-1->>'id' = "processed_through_utterance_id", FALSE)))
  ),
  ADD CONSTRAINT "shared_version_config_check" CHECK (jsonb_typeof("analysis_config") = 'object'
    AND COALESCE(length("analysis_config"->>'promptVersion') > 0, FALSE));
ALTER TABLE "shared_information_revisions"
  ADD CONSTRAINT "shared_information_revision_check" CHECK (
    ("relation_type" = 'initial' AND "previous_revision_id" IS NULL AND "revision" = 1)
    OR ("relation_type" IN ('supplements', 'corrects', 'changes', 'unresolved') AND "previous_revision_id" IS NOT NULL AND "revision" > 1)
  ),
  ADD CONSTRAINT "shared_information_content_check" CHECK (length(trim("content")) > 0),
  ADD CONSTRAINT "shared_information_subject_check" CHECK ("subject_speaker" IN ('elder', 'caregiver', 'unknown'));
ALTER TABLE "shared_evidence_pairs"
  ADD CONSTRAINT "shared_pair_ordinal_check" CHECK ("ordinal" >= 0),
  ADD CONSTRAINT "shared_pair_members_check" CHECK (jsonb_typeof("context_utterance_ids") = 'array'
    AND jsonb_typeof("evidence_utterance_ids") = 'array' AND jsonb_array_length("evidence_utterance_ids") > 0),
  ADD CONSTRAINT "shared_pair_range_check" CHECK (length("start_utterance_id") > 0 AND length("end_utterance_id") > 0);
ALTER TABLE "shared_slot_assignments"
  ADD CONSTRAINT "shared_assignment_ids_check" CHECK (length("main_slot_id") > 0 AND length("sub_slot_id") > 0);

