-- Retain the issued field semantics and only the choice labels needed to
-- interpret accepted values. The accepted object separately records presence.
CREATE FUNCTION conversation_form_fields(issued json, accepted json) RETURNS jsonb
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_agg(CASE WHEN f.field->>'type' IN ('select','multi-select') THEN
    (f.field - 'default' - 'options') || jsonb_build_object('selectedOptions', COALESCE((
      SELECT jsonb_agg(o.option ORDER BY o.ordinal)
      FROM jsonb_array_elements(f.field->'options') WITH ORDINALITY o(option,ordinal)
      WHERE answered.value=o.option->'id' OR answered.value @> jsonb_build_array(o.option->'id')
    ),'[]'::jsonb)) || CASE WHEN f.field->>'type'='multi-select' AND NOT jsonb_exists(f.field,'maxSelected')
      THEN jsonb_build_object('maxSelected',jsonb_array_length(f.field->'options')) ELSE '{}'::jsonb END
    ELSE f.field - 'default' END ORDER BY f.ordinal)
  FROM jsonb_array_elements(CASE WHEN json_typeof(issued)='array' THEN issued::jsonb ELSE '[]'::jsonb END)
    WITH ORDINALITY f(field,ordinal)
  CROSS JOIN LATERAL (SELECT accepted::jsonb->(f.field->>'id') AS value) answered;
$$;

-- Keep ordinary search and resource results limited to public sections and
-- answered choices. Explicit per-option quotes use the issued request itself.
CREATE OR REPLACE FUNCTION conversation_public_run_content(target_run text)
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
    ('guidance',COALESCE(a.response_json->>'guidance',a.response_json->>'feedback')),
    ('outcome',CASE a.response_json->>'outcome' WHEN 'approve' THEN 'Approved'
      WHEN 'revise' THEN 'Revision requested' WHEN 'reject' THEN 'Rejected' END),
    ('form-fields',CASE WHEN a.request_json->>'kind'='form'
      THEN conversation_form_fields(a.request_json->'fields',a.response_json->'values')::text END)
  ) part(kind,content)
  WHERE a.run_id=target_run AND a.interaction_version IS NOT NULL AND part.content IS NOT NULL;
$$;

INSERT INTO conversation_search (conversation_id,turn_id,section_id,kind,content)
  SELECT t.conversation_id,t.id,p.section_id,p.kind,p.content
  FROM conversation_turns t CROSS JOIN LATERAL conversation_public_run_content(t.run_id) p
  WHERE p.kind IN ('outcome','form-fields')
  ON CONFLICT (conversation_id,turn_id,section_id,kind) DO NOTHING;
