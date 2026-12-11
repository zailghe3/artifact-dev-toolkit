ALTER TABLE codex_delivery_receipts
  ADD COLUMN runner_acknowledged_at timestamptz,
  ADD CHECK (runner_acknowledged_at IS NULL OR registered_at IS NOT NULL);

CREATE INDEX codex_delivery_acknowledgement_pending ON codex_delivery_receipts (repository_id, run_id)
  WHERE registered_at IS NOT NULL AND runner_acknowledged_at IS NULL;
