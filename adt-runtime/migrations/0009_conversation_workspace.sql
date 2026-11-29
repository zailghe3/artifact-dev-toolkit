ALTER TABLE conversations
  ADD COLUMN creator_id bigint,
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN source_id uuid,
  ADD COLUMN source_turn_id uuid,
  ADD COLUMN source_generation integer,
  ADD COLUMN inherited_through integer,
  ADD COLUMN fork_mode text,
  ADD COLUMN lineage_depth integer NOT NULL DEFAULT 0,
  ADD CONSTRAINT conversation_source_repository FOREIGN KEY (source_id, repository_id)
    REFERENCES conversations (id, repository_id),
  ADD CONSTRAINT conversation_lineage CHECK (
    (source_id IS NULL AND source_turn_id IS NULL AND source_generation IS NULL
      AND inherited_through IS NULL AND fork_mode IS NULL AND lineage_depth = 0)
    OR
    (source_id IS NOT NULL AND source_id <> id AND source_turn_id IS NOT NULL
      AND source_generation IS NOT NULL AND source_generation > 0
      AND inherited_through IS NOT NULL AND inherited_through >= 0
      AND fork_mode IS NOT NULL AND fork_mode IN ('branch', 'edit', 'regenerate')
      AND lineage_depth BETWEEN 1 AND 32)
  );

CREATE INDEX conversation_alternatives ON conversations (source_id, source_turn_id, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE conversation_preferences (
  conversation_id uuid NOT NULL,
  repository_id bigint NOT NULL,
  user_id bigint NOT NULL,
  pinned boolean NOT NULL DEFAULT false,
  archived boolean NOT NULL DEFAULT false,
  category text CHECK (length(category) BETWEEN 1 AND 48),
  PRIMARY KEY (conversation_id, user_id),
  FOREIGN KEY (conversation_id, repository_id) REFERENCES conversations (id, repository_id)
);
CREATE INDEX conversation_preferences_user ON conversation_preferences (repository_id, user_id, archived, category);

-- The enclosing read authorises the starting conversation. Parents may be deleted:
-- their recorded prefix is still part of an authorised branch.
CREATE FUNCTION conversation_timeline(target_id uuid) RETURNS SETOF conversation_turns
LANGUAGE sql STABLE AS $$
  WITH RECURSIVE lineage AS (
    SELECT c.id, c.source_id, c.inherited_through, 2147483647 AS cutoff
    FROM conversations c WHERE c.id=$1
    UNION ALL
    SELECT c.id, c.source_id, c.inherited_through, least(l.cutoff, l.inherited_through)
    FROM lineage l JOIN conversations c ON c.id=l.source_id WHERE l.inherited_through > 0
  )
  SELECT t.* FROM lineage l JOIN conversation_turns t ON t.conversation_id=l.id
  WHERE t.ordinal <= l.cutoff;
$$;

-- Search copies only a bounded, redacted presentation. The exact Run ledger stays intact.
CREATE FUNCTION safe_conversation_search_text(content text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(regexp_replace(regexp_replace(content,
    '-----BEGIN [A-Z ]*PRIVATE KEY-----[[:space:][:print:]]*?-----END [A-Z ]*PRIVATE KEY-----','[redacted]','g'),
    '(Bearer[[:space:]]+[A-Za-z0-9_.=/+~-]{8,})|(\msk-[A-Za-z0-9_-]{12,})|(\mgh[pousr]_[A-Za-z0-9_]{16,})','[redacted]','gi'),
    '((api[_-]?key|access[_-]?token|password|credential)["'']?[[:space:]]*[:=][[:space:]]*["'']?)[^[:space:]"'',;]{8,}',
    '\1[redacted]','gi');
$$;

CREATE TABLE conversation_search (
  conversation_id uuid NOT NULL REFERENCES conversations (id),
  turn_id uuid,
  section_id text NOT NULL,
  kind text NOT NULL,
  content text NOT NULL,
  document tsvector GENERATED ALWAYS AS (to_tsvector('simple', left(content,65536))) STORED,
  UNIQUE NULLS NOT DISTINCT (conversation_id, turn_id, section_id, kind),
  FOREIGN KEY (conversation_id, turn_id) REFERENCES conversation_turns (conversation_id, id)
);
CREATE INDEX conversation_search_document ON conversation_search USING gin (document);

CREATE FUNCTION redact_conversation_projection() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.content := left(safe_conversation_search_text(NEW.content),65536);
  RETURN NEW;
END;
$$;
CREATE TRIGGER redact_conversation_projection BEFORE INSERT OR UPDATE OF content ON conversation_search
  FOR EACH ROW EXECUTE FUNCTION redact_conversation_projection();

-- The content exposed here is the same committed output available in the Run and
-- Conversation. Hidden input context, unselected options and raw evidence are absent.
CREATE FUNCTION conversation_public_run_content(target_run text)
RETURNS TABLE (section_id text, kind text, content text)
LANGUAGE sql STABLE AS $$
  WITH run AS (SELECT * FROM workflow_runs WHERE id=target_run),
  display AS (SELECT * FROM committed_workflow_displays(target_run))
  SELECT r.id || ':output','assistant',r.final_output FROM run r
    WHERE r.status='succeeded' AND r.final_output IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM display d WHERE d.node_id=r.execution_plan_json->>'terminalNodeId')
  UNION ALL
  SELECT d.activation_id,'display',d.content FROM display d
  UNION ALL
  SELECT a.id,'assistant',a.content FROM workflow_run_actions a JOIN run r ON r.id=a.run_id
    WHERE r.status='succeeded' AND a.response_section='section'
  UNION ALL
  SELECT a.request_id,part.kind,part.content
  FROM workflow_approvals a
  LEFT JOIN LATERAL (
    SELECT option FROM json_array_elements(
      CASE WHEN a.request_json->>'kind'='decision' THEN a.request_json->'options' ELSE '[]'::json END
    ) option WHERE option->>'id'=a.response_json->>'optionId'
  ) selected ON true
  CROSS JOIN LATERAL (VALUES
    ('question',a.message),
    ('explanation',a.request_json->>'message'),
    ('reviewed',COALESCE(a.request_json->>'reviewed',a.request_json->>'original',
      CASE WHEN a.request_json->>'showContext'='true' THEN a.request_json->>'sourceContext' END)),
    ('answer',COALESCE(a.response_json->>'text',a.response_json->>'values',a.response_json->>'outcome')),
    ('decision-title',selected.option->>'title'),
    ('decision-description',selected.option->>'description'),
    ('decision-value',selected.option->>'value'),
    ('guidance',COALESCE(a.response_json->>'guidance',a.response_json->>'feedback'))
  ) part(kind,content)
  WHERE a.run_id=target_run AND a.interaction_version IS NOT NULL AND part.content IS NOT NULL;
$$;

CREATE FUNCTION refresh_conversation_run_search(target_run text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO conversation_search (conversation_id,turn_id,section_id,kind,content)
    SELECT t.conversation_id,t.id,p.section_id,p.kind,p.content
    FROM conversation_turns t CROSS JOIN LATERAL conversation_public_run_content(target_run) p
    JOIN conversations c ON c.id=t.conversation_id
    WHERE t.run_id=target_run AND c.deleted_at IS NULL
    ON CONFLICT (conversation_id,turn_id,section_id,kind) DO UPDATE SET content=EXCLUDED.content
    WHERE conversation_search.content IS DISTINCT FROM EXCLUDED.content;
END;
$$;

CREATE FUNCTION sync_conversation_search() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.deleted_at IS NOT NULL THEN
    -- Source sections remain searchable through authorised descendant prefixes.
    DELETE FROM conversation_search WHERE conversation_id=NEW.id AND turn_id IS NULL;
  ELSE
    INSERT INTO conversation_search (conversation_id,section_id,kind,content)
      VALUES (NEW.id,'','title',NEW.title)
      ON CONFLICT (conversation_id,turn_id,section_id,kind) DO UPDATE SET content=EXCLUDED.content;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER sync_conversation_search AFTER INSERT OR UPDATE OF title,deleted_at ON conversations
  FOR EACH ROW EXECUTE FUNCTION sync_conversation_search();

CREATE FUNCTION index_conversation_turn() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO conversation_search (conversation_id,turn_id,section_id,kind,content)
    VALUES (NEW.conversation_id,NEW.id,'','message',NEW.message);
  RETURN NEW;
END;
$$;
CREATE TRIGGER index_conversation_turn AFTER INSERT ON conversation_turns FOR EACH ROW EXECUTE FUNCTION index_conversation_turn();

CREATE FUNCTION sync_run_conversation_search() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_conversation_run_search(CASE WHEN TG_TABLE_NAME='workflow_runs' THEN to_jsonb(NEW)->>'id'
    ELSE to_jsonb(NEW)->>'run_id' END);
  RETURN NEW;
END;
$$;
CREATE TRIGGER index_conversation_run_transition AFTER UPDATE OF status ON workflow_runs
  FOR EACH ROW WHEN (NEW.status = 'succeeded' AND OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION sync_run_conversation_search();
CREATE TRIGGER index_conversation_checkpoint AFTER INSERT ON langgraph_checkpoints
  FOR EACH ROW WHEN (NEW.checkpoint_namespace='' AND NEW.parent_checkpoint_id IS NOT NULL)
  EXECUTE FUNCTION sync_run_conversation_search();
CREATE TRIGGER index_conversation_interaction AFTER INSERT OR UPDATE OF response_json ON workflow_approvals
  FOR EACH ROW WHEN (NEW.interaction_version IS NOT NULL) EXECUTE FUNCTION sync_run_conversation_search();
CREATE TRIGGER index_conversation_action AFTER UPDATE OF response_section ON workflow_run_actions
  FOR EACH ROW WHEN (NEW.response_section IS NOT NULL) EXECUTE FUNCTION sync_run_conversation_search();

INSERT INTO conversation_search (conversation_id,turn_id,section_id,kind,content)
  SELECT id,NULL,'','title',title FROM conversations
  UNION ALL SELECT conversation_id,id,'','message',message FROM conversation_turns
  UNION ALL
  SELECT t.conversation_id,t.id,p.section_id,p.kind,p.content
  FROM conversation_turns t CROSS JOIN LATERAL conversation_public_run_content(t.run_id) p;
