ALTER TABLE response_streams ADD COLUMN execution_fence bigint;

-- Presentation writes have their own failure boundary. Run and checkpoint
-- commits must succeed independently of stream reconciliation.
DROP TRIGGER reconcile_run_streams ON workflow_runs;
DROP TRIGGER reconcile_checkpoint_streams ON langgraph_checkpoints;
DROP FUNCTION reconcile_run_streams();
DROP FUNCTION reconcile_checkpoint_streams();

-- Retain a payload-free watermark so even cursors older than the stream text
-- retention period can be told that their cached presentation was removed.
CREATE TABLE response_stream_prunes (
  run_id text PRIMARY KEY REFERENCES workflow_runs(id) ON DELETE CASCADE,
  revision bigint NOT NULL
);

CREATE FUNCTION note_response_stream_prune() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO response_stream_prunes (run_id,revision)
  SELECT run_id,nextval('response_stream_revision') FROM (SELECT DISTINCT run_id FROM removed_streams) runs
  ON CONFLICT (run_id) DO UPDATE SET revision=GREATEST(response_stream_prunes.revision,EXCLUDED.revision);
  RETURN NULL;
END;
$$;

CREATE TRIGGER note_response_stream_prune AFTER DELETE ON response_streams
  REFERENCING OLD TABLE AS removed_streams FOR EACH STATEMENT EXECUTE FUNCTION note_response_stream_prune();
