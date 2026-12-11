ALTER TABLE agent_delegations ADD COLUMN cleanup_requested_at timestamptz;

CREATE INDEX agent_delegations_unsettled ON agent_delegations (run_id,generation) WHERE outcome IS NULL;
