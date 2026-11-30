CREATE FUNCTION committed_workflow_proposals(target_run_id text)
RETURNS TABLE (activation_id text, node_id text, kind text, sequence integer, content text, source json)
LANGUAGE sql STABLE AS $$
  SELECT a.activation_id,a.node_id,node->>'blockType',a.sequence,result->>'output',result->'source'
  FROM committed_workflow_activities(target_run_id) a
  JOIN workflow_runs r ON r.id=target_run_id
  JOIN langgraph_checkpoint_writes w ON w.run_id=r.id AND w.checkpoint_namespace=''
    AND w.checkpoint_id=a.checkpoint_id AND w.task_id=a.activation_id AND w.channel='outputs'
  CROSS JOIN LATERAL json_array_elements(r.execution_plan_json->'nodes') AS node
  CROSS JOIN LATERAL json_array_elements(w.value_json) AS result
  WHERE node->>'id'=a.node_id AND node->>'blockVersion'='1'
    AND node->>'blockType' IN ('improvement-proposal','artifact-proposal')
    AND result->>'nodeId'=a.node_id AND result->>'activationId'=a.activation_id AND result->>'output' IS NOT NULL;
$$;

CREATE TABLE workflow_proposal_outputs (
  run_id text NOT NULL REFERENCES workflow_runs ON DELETE CASCADE,
  activation_id text NOT NULL,
  node_id text NOT NULL,
  generation integer NOT NULL,
  source_node_id text,
  source_activation_id text,
  sequence integer NOT NULL,
  original_output text NOT NULL,
  PRIMARY KEY (run_id,activation_id)
);

CREATE TABLE workflow_proposals (
  id text PRIMARY KEY,
  repository_scope text NOT NULL,
  run_id text NOT NULL,
  activation_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('improvement-proposal','artifact-proposal')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 100),
  accepted_revision integer,
  state text NOT NULL DEFAULT 'generated' CHECK (state IN (
    'generated','under-review','accepted','rejected','superseded','publishing','published','conflict','uncertain'
  )),
  publication jsonb,
  publication_request_id uuid,
  published_by bigint,
  decided_by bigint,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (run_id,activation_id) REFERENCES workflow_proposal_outputs ON DELETE CASCADE
);
CREATE INDEX workflow_proposals_repository ON workflow_proposals (repository_scope,updated_at DESC,id);
CREATE INDEX workflow_proposals_origin ON workflow_proposals (run_id);

CREATE TABLE workflow_proposal_revisions (
  proposal_id text NOT NULL REFERENCES workflow_proposals ON DELETE CASCADE,
  revision integer NOT NULL,
  document jsonb NOT NULL,
  edited_by bigint,
  decision text CHECK (decision IN ('accepted','rejected')),
  decided_by bigint,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (proposal_id,revision)
);

CREATE TABLE workflow_proposal_attempts (
  proposal_id text NOT NULL REFERENCES workflow_proposals ON DELETE CASCADE,
  request_id uuid NOT NULL,
  proposal_revision integer NOT NULL,
  run_id text NOT NULL UNIQUE REFERENCES workflow_runs,
  brief text NOT NULL,
  requested_by bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (proposal_id,request_id),
  FOREIGN KEY (proposal_id,proposal_revision) REFERENCES workflow_proposal_revisions
);

CREATE TABLE workflow_proposal_verifications (
  id uuid PRIMARY KEY,
  proposal_id text NOT NULL REFERENCES workflow_proposals ON DELETE CASCADE,
  request_id uuid,
  implementation_revision text NOT NULL,
  results jsonb NOT NULL,
  evidence jsonb NOT NULL,
  reviewed_by bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (proposal_id,request_id) REFERENCES workflow_proposal_attempts
);
CREATE INDEX workflow_proposal_verification_history ON workflow_proposal_verifications (proposal_id,created_at DESC);
