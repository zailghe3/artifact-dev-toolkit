ALTER TABLE workflow_step_attempts ADD COLUMN failure_diagnostics_json json;
ALTER TABLE workflow_runs ADD COLUMN cancellation_diagnostics_json json;
ALTER TABLE manual_workflow_publications ADD COLUMN failure_diagnostics_json json;

-- The optional pgvector projection may not exist until semantic indexing is enabled.
ALTER TABLE IF EXISTS knowledge_embeddings ADD COLUMN IF NOT EXISTS last_failure jsonb;
