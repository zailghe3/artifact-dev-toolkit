CREATE TABLE agent_delegations (
  invocation_id text PRIMARY KEY REFERENCES agent_tool_invocations ON DELETE CASCADE,
  admission_id text NOT NULL,
  run_id text NOT NULL REFERENCES workflow_runs ON DELETE CASCADE,
  generation integer NOT NULL,
  parent_id text NOT NULL REFERENCES agent_continuations ON DELETE CASCADE,
  root_id text NOT NULL REFERENCES agent_continuations ON DELETE CASCADE,
  root_node_id text NOT NULL,
  node_id text NOT NULL,
  agent_id text NOT NULL,
  agent_revision text NOT NULL,
  depth integer NOT NULL CHECK (depth BETWEEN 1 AND 3),
  objective text NOT NULL,
  context text NOT NULL,
  file_refs jsonb NOT NULL,
  limits jsonb NOT NULL,
  outcome jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (run_id, node_id)
);
CREATE INDEX agent_delegations_tree ON agent_delegations (run_id,generation,root_id);
CREATE INDEX agent_delegations_parent ON agent_delegations (parent_id);

CREATE TABLE agent_plan_updates (
  continuation_id text NOT NULL REFERENCES agent_continuations ON DELETE CASCADE,
  source_id text NOT NULL,
  revision integer NOT NULL CHECK (revision BETWEEN 1 AND 24),
  source text NOT NULL CHECK (source IN ('native','codex')),
  items jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (continuation_id,source_id),
  UNIQUE (continuation_id,revision)
);
