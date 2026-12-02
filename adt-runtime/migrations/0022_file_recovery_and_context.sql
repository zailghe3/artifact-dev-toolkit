-- Fences for unpublished uploads and recovery. Existing leases remain eligible at their recorded deadlines.
ALTER TABLE file_versions ADD COLUMN operation_token uuid;
ALTER TABLE files ADD COLUMN deletion_token uuid;
ALTER TABLE files ADD COLUMN deletion_expires_at timestamptz;

-- A retired attempt key is never assigned to a newer upload or published version.
CREATE TABLE file_retired_objects (
  object_key text PRIMARY KEY,
  repository_id bigint NOT NULL,
  eligible_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  operation_token uuid,
  operation_expires_at timestamptz,
  failure text
);
CREATE INDEX file_retired_objects_recovery ON file_retired_objects(repository_id, eligible_at);

ALTER TABLE file_versions DROP CONSTRAINT file_versions_extracted_text_check;
ALTER TABLE file_versions ADD CHECK (octet_length(extracted_text) <= 131072);

ALTER TABLE file_execution_inputs DROP CONSTRAINT file_execution_inputs_text_bytes_check;
ALTER TABLE file_execution_inputs ADD CHECK (text_bytes BETWEEN 1 AND 98304);
ALTER TABLE file_execution_inputs ADD COLUMN requested_excerpt boolean NOT NULL DEFAULT false;
ALTER TABLE file_execution_inputs ADD COLUMN text_start integer CHECK (text_start BETWEEN 0 AND 131071);
ALTER TABLE file_execution_inputs ADD COLUMN extracted_bytes integer CHECK (extracted_bytes BETWEEN 1 AND 131072);
ALTER TABLE file_execution_inputs ADD COLUMN extraction_revision integer;
ALTER TABLE file_execution_inputs ADD COLUMN context_budget integer;
ALTER TABLE file_execution_inputs ADD COLUMN text_sha256 text CHECK (text_sha256 ~ '^[a-f0-9]{64}$');
ALTER TABLE file_execution_inputs ADD CHECK (
  text_start IS NULL OR (
    mode = 'document' AND extracted_bytes IS NOT NULL AND text_start + text_bytes <= extracted_bytes
    AND extraction_revision IS NOT NULL AND context_budget IS NOT NULL AND text_sha256 IS NOT NULL
  )
);
