ALTER TABLE file_execution_inputs DROP CONSTRAINT file_execution_inputs_mode_check;
ALTER TABLE file_execution_inputs ADD CHECK (mode IN ('document','image','original'));
ALTER TABLE file_execution_inputs ADD CHECK (mode <> 'original' OR (NOT shortened AND NOT requested_excerpt));

CREATE TABLE codex_deliverables (
  repository_id bigint NOT NULL,
  run_id text NOT NULL,
  node_id text NOT NULL,
  activation_id text NOT NULL,
  iteration integer NOT NULL,
  attempt integer NOT NULL,
  job_id text NOT NULL CHECK (job_id ~ '^[a-f0-9]{48}$'),
  filename text NOT NULL,
  size integer NOT NULL CHECK (size BETWEEN 0 AND 12582912),
  sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  request_id uuid NOT NULL UNIQUE,
  file_id uuid,
  version_id uuid,
  PRIMARY KEY (run_id, node_id, iteration, attempt, filename),
  FOREIGN KEY (run_id, repository_id) REFERENCES workflow_runs(id, repository_id),
  FOREIGN KEY (run_id, node_id, iteration, attempt) REFERENCES workflow_step_attempts(run_id, step_id, iteration, attempt),
  FOREIGN KEY (repository_id, file_id, version_id) REFERENCES file_versions(repository_id, file_id, id),
  CHECK ((file_id IS NULL) = (version_id IS NULL))
);
