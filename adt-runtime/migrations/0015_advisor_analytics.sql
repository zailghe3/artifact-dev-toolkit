ALTER TABLE agent_continuations ADD COLUMN usage_reports integer NOT NULL DEFAULT 0 CHECK (usage_reports >= 0);

CREATE INDEX workflow_runs_repository_workflow_created
  ON workflow_runs (repository_id, workflow_id, created_at DESC, id DESC);
