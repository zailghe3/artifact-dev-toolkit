CREATE OR REPLACE FUNCTION committed_workflow_displays(target_run_id text)
RETURNS TABLE (activation_id text, node_id text, sequence integer, label text, content text)
LANGUAGE sql STABLE AS $$
  SELECT a.activation_id, a.node_id, a.sequence, NULLIF(node->'config'->>'label', ''), result->>'output'
  FROM committed_workflow_activities(target_run_id) a
  JOIN workflow_runs r ON r.id = target_run_id
  JOIN langgraph_checkpoint_writes w ON w.run_id = r.id AND w.checkpoint_namespace = ''
    AND w.checkpoint_id = a.checkpoint_id AND w.task_id = a.activation_id AND w.channel = 'outputs'
  CROSS JOIN LATERAL json_array_elements(CASE WHEN json_typeof(r.execution_plan_json->'nodes') = 'array'
    THEN r.execution_plan_json->'nodes' ELSE '[]'::json END) AS node
  CROSS JOIN LATERAL json_array_elements(CASE WHEN json_typeof(w.value_json) = 'array'
    THEN w.value_json ELSE '[]'::json END) AS result
  WHERE node->>'id' = a.node_id AND (
    node->>'blockType' = 'display-output' AND node->>'blockVersion' IN ('1','2') OR
    node->>'blockType' = 'agent' AND node->'config'->>'responseVisibility'='visible'
  )
    AND result->>'nodeId' = a.node_id AND result->>'activationId' = a.activation_id AND result->>'output' IS NOT NULL;
$$;

CREATE TABLE writing_blocks (
  id text PRIMARY KEY,
  run_id text NOT NULL,
  repository_id bigint NOT NULL,
  activation_id text NOT NULL,
  format text NOT NULL CHECK (format IN ('markdown','plain')),
  document_type text,
  revision integer NOT NULL DEFAULT 1 CHECK (revision>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (run_id,activation_id),
  FOREIGN KEY (run_id,repository_id) REFERENCES workflow_runs (id,repository_id)
);

CREATE TABLE writing_revisions (
  block_id text NOT NULL REFERENCES writing_blocks (id),
  revision integer NOT NULL CHECK (revision>0),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  content text NOT NULL CHECK (octet_length(content)<=262144),
  author_id bigint,
  source text NOT NULL CHECK (source IN ('generated','edit','restore','assisted')),
  restored_from integer,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (block_id,revision),
  FOREIGN KEY (block_id,restored_from) REFERENCES writing_revisions (block_id,revision)
);

CREATE INDEX writing_revision_search ON writing_revisions USING gin
  (to_tsvector('simple',left(safe_conversation_search_text(title || ' ' || content),65536)));

CREATE TABLE writing_revision_requests (
  block_id text NOT NULL,
  request_id uuid NOT NULL,
  base_revision integer NOT NULL,
  run_id text NOT NULL UNIQUE REFERENCES workflow_runs (id),
  selection_json json,
  actor_id bigint NOT NULL,
  request_digest text NOT NULL,
  accepted_revision integer,
  PRIMARY KEY (block_id,request_id),
  FOREIGN KEY (block_id,base_revision) REFERENCES writing_revisions (block_id,revision),
  FOREIGN KEY (block_id,accepted_revision) REFERENCES writing_revisions (block_id,revision)
);

CREATE FUNCTION refresh_writing_blocks(target_run text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  WITH eligible AS (
    SELECT encode(sha256(convert_to(r.id || ':' || d.activation_id,'UTF8')),'hex') AS id,
      r.id AS run_id,r.repository_id,d.activation_id,d.content,COALESCE(NULLIF(btrim(d.label),''),'Writing draft') AS title,
      node->'config'->'presentation' AS presentation
    FROM workflow_runs r CROSS JOIN LATERAL committed_workflow_displays(r.id) d
    CROSS JOIN LATERAL json_array_elements(r.execution_plan_json->'nodes') node
    WHERE r.id=target_run AND node->>'id'=d.node_id AND node->>'blockVersion'='2'
      AND node->'config'->'presentation'->>'mode'='writing'
  ), added AS (
    INSERT INTO writing_blocks (id,run_id,repository_id,activation_id,format,document_type)
    SELECT id,run_id,repository_id,activation_id,presentation->>'format',presentation->>'documentType' FROM eligible
    ON CONFLICT (run_id,activation_id) DO NOTHING RETURNING id
  )
  INSERT INTO writing_revisions (block_id,revision,title,content,source)
  SELECT e.id,1,e.title,e.content,'generated' FROM eligible e JOIN added a ON a.id=e.id;
END;
$$;

CREATE FUNCTION index_writing_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO conversation_search (conversation_id,turn_id,section_id,kind,content)
  SELECT t.conversation_id,t.id,b.activation_id,field.kind,field.content
    FROM writing_blocks b JOIN conversation_turns t ON t.run_id=b.run_id
    CROSS JOIN LATERAL (VALUES ('draft-title',NEW.title),('draft',NEW.content)) field(kind,content)
    WHERE b.id=NEW.block_id
  ON CONFLICT (conversation_id,turn_id,section_id,kind) DO UPDATE SET content=EXCLUDED.content;
  RETURN NEW;
END;
$$;
CREATE TRIGGER index_writing_revision AFTER INSERT ON writing_revisions FOR EACH ROW EXECUTE FUNCTION index_writing_revision();

CREATE FUNCTION materialize_checkpoint_writing_blocks() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_writing_blocks(NEW.run_id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER materialize_checkpoint_writing_blocks AFTER INSERT ON langgraph_checkpoints
  FOR EACH ROW WHEN (NEW.checkpoint_namespace='' AND NEW.parent_checkpoint_id IS NOT NULL)
  EXECUTE FUNCTION materialize_checkpoint_writing_blocks();
