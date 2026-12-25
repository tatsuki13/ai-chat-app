ALTER TABLE nonverbal_analyses ADD COLUMN sequence INTEGER;
WITH numbered AS (SELECT id, row_number() OVER (PARTITION BY session_id ORDER BY created_at, id)::INTEGER AS seq FROM nonverbal_analyses)
UPDATE nonverbal_analyses SET sequence=numbered.seq FROM numbered WHERE nonverbal_analyses.id=numbered.id;
ALTER TABLE nonverbal_analyses ALTER COLUMN sequence SET NOT NULL;
ALTER TABLE nonverbal_analyses ADD CONSTRAINT nonverbal_analysis_sequence CHECK (sequence > 0);
CREATE UNIQUE INDEX nonverbal_analyses_session_id_sequence_key ON nonverbal_analyses(session_id,sequence);
