CREATE TABLE workflow_run_knowledge_context (
  run_id text PRIMARY KEY REFERENCES workflow_runs ON DELETE CASCADE,
  context jsonb NOT NULL
);

ALTER TABLE advisor_knowledge_proposals DROP CONSTRAINT advisor_knowledge_proposals_state_check;
ALTER TABLE advisor_knowledge_proposals ADD CONSTRAINT advisor_knowledge_proposals_state_check
  CHECK (state IN ('draft','reviewed','publishing','published','conflict','uncertain','discarded'));
