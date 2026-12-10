ALTER TABLE agent_continuations ADD COLUMN codex_turn_lost_at bigint;

CREATE TABLE codex_delivery_receipts (
  repository_id bigint NOT NULL,
  run_id text NOT NULL,
  node_id text NOT NULL,
  activation_id text NOT NULL,
  generation integer NOT NULL,
  iteration integer NOT NULL,
  attempt integer NOT NULL,
  job_id text NOT NULL CHECK (job_id ~ '^[a-f0-9]{48}$'),
  manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[a-f0-9]{64}$'),
  file_count integer NOT NULL CHECK (file_count BETWEEN 0 AND 8),
  registered_at timestamptz,
  PRIMARY KEY (run_id, node_id, iteration, attempt),
  FOREIGN KEY (run_id, repository_id) REFERENCES workflow_runs (id, repository_id),
  FOREIGN KEY (run_id, node_id, iteration, attempt) REFERENCES workflow_step_attempts (run_id, step_id, iteration, attempt)
);

ALTER TABLE workflow_step_attempts ADD COLUMN codex_completed_generation integer;
