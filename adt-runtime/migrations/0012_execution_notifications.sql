ALTER TABLE workflow_runs ADD COLUMN initiator_id bigint CHECK (initiator_id > 0);

CREATE TABLE execution_notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id text NOT NULL,
  repository_id bigint NOT NULL,
  generation integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('succeeded','failed','cancelled','rejected','human-review','tool-review')),
  subject_id text NOT NULL DEFAULT '',
  recipient_id bigint,
  reviewers_json json NOT NULL DEFAULT '[]',
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((kind='tool-review' AND recipient_id IS NULL) OR (kind<>'tool-review' AND recipient_id IS NOT NULL)),
  UNIQUE (run_id,generation,kind,subject_id),
  FOREIGN KEY (run_id,repository_id) REFERENCES workflow_runs (id,repository_id)
);
CREATE INDEX execution_notifications_recipient ON execution_notifications (repository_id,recipient_id,id DESC);
CREATE INDEX execution_notifications_retention ON execution_notifications (created_at);

CREATE TABLE execution_notification_reads (
  notification_id bigint NOT NULL REFERENCES execution_notifications (id) ON DELETE CASCADE,
  user_id bigint NOT NULL,
  PRIMARY KEY (notification_id,user_id)
);

CREATE FUNCTION record_run_notification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO execution_notifications (run_id,repository_id,generation,kind,recipient_id)
  VALUES (NEW.id,NEW.repository_id,NEW.workflow_generation,NEW.status,NEW.initiator_id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER record_run_notification AFTER UPDATE OF status ON workflow_runs FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.initiator_id IS NOT NULL AND NEW.status IN ('succeeded','failed','cancelled','rejected'))
  EXECUTE FUNCTION record_run_notification();

CREATE FUNCTION record_human_notification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO execution_notifications (run_id,repository_id,generation,kind,subject_id,recipient_id)
  SELECT r.id,r.repository_id,NEW.workflow_generation,'human-review',NEW.request_id,r.initiator_id FROM workflow_runs r
  WHERE r.id=NEW.run_id AND r.initiator_id IS NOT NULL ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER record_human_notification AFTER INSERT ON workflow_approvals FOR EACH ROW
  WHEN (NEW.status='pending') EXECUTE FUNCTION record_human_notification();

CREATE FUNCTION record_tool_notification() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO execution_notifications (run_id,repository_id,generation,kind,subject_id,reviewers_json)
  SELECT r.id,r.repository_id,c.generation,'tool-review',NEW.id,NEW.reviewers_json
  FROM agent_tool_invocations i JOIN agent_continuations c ON c.id=i.continuation_id
  JOIN workflow_runs r ON r.id=c.run_id WHERE i.id=NEW.invocation_id ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER record_tool_notification AFTER INSERT ON agent_tool_approvals FOR EACH ROW
  WHEN (NEW.status='pending') EXECUTE FUNCTION record_tool_notification();
