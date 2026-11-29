CREATE SEQUENCE response_stream_revision;
CREATE TABLE response_streams (
  run_id text NOT NULL REFERENCES workflow_runs (id),
  generation integer NOT NULL,
  node_id text NOT NULL,
  activation_id text NOT NULL,
  iteration integer NOT NULL,
  attempt integer NOT NULL,
  model_turn integer NOT NULL,
  revision bigint NOT NULL DEFAULT nextval('response_stream_revision'),
  state text NOT NULL CHECK (state IN ('provisional','settled','discarded','interrupted','committed')),
  content text NOT NULL CHECK (octet_length(content)<=65536),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id,generation,activation_id,iteration,attempt,model_turn)
);
CREATE INDEX response_streams_expiry ON response_streams (updated_at);

CREATE FUNCTION reconcile_run_streams() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE response_streams SET state=CASE WHEN NEW.status='succeeded' THEN 'committed' ELSE 'interrupted' END,
    content=CASE WHEN NEW.status='succeeded' THEN '' ELSE content END,
    revision=nextval('response_stream_revision'),updated_at=clock_timestamp()
  WHERE run_id=NEW.id AND generation=NEW.workflow_generation AND state IN ('provisional','settled');
  RETURN NEW;
END;
$$;
CREATE TRIGGER reconcile_run_streams AFTER UPDATE OF status ON workflow_runs FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('succeeded','failed','cancelled','rejected','cancelling'))
  EXECUTE FUNCTION reconcile_run_streams();

CREATE FUNCTION reconcile_checkpoint_streams() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE response_streams s SET state='committed',content='',revision=nextval('response_stream_revision'),
    updated_at=clock_timestamp()
  WHERE s.run_id=NEW.run_id AND s.state IN ('provisional','settled')
    AND EXISTS (SELECT 1 FROM committed_workflow_displays(NEW.run_id) d WHERE d.activation_id=s.activation_id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER reconcile_checkpoint_streams AFTER INSERT ON langgraph_checkpoints FOR EACH ROW
  WHEN (NEW.checkpoint_namespace='' AND NEW.parent_checkpoint_id IS NOT NULL) EXECUTE FUNCTION reconcile_checkpoint_streams();

ALTER TABLE conversations ADD CONSTRAINT conversation_creator_positive CHECK (creator_id > 0);
ALTER TABLE conversation_preferences ADD COLUMN execution_settings json;
ALTER TABLE workflow_runs ADD COLUMN execution_overrides json;
