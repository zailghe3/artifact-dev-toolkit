export function liveDelegationLineage(scope: string) {
  return `(${scope}.node_id NOT LIKE '~delegate-%' OR EXISTS (
    WITH RECURSIVE lineage AS (
      SELECT origin.* FROM agent_delegations origin
      WHERE origin.run_id=${scope}.run_id AND origin.generation=${scope}.generation AND origin.node_id=${scope}.node_id
      UNION ALL
      SELECT d.* FROM lineage l JOIN agent_continuations c ON c.id=l.parent_id
      JOIN agent_delegations d ON d.run_id=l.run_id AND d.generation=l.generation AND d.node_id=c.node_id AND d.depth=l.depth-1
    )
    SELECT 1 FROM lineage l LEFT JOIN agent_continuations c ON c.id=l.parent_id
    LEFT JOIN workflow_step_attempts s ON s.run_id=c.run_id AND s.step_id=c.node_id AND s.iteration=c.iteration AND s.attempt=c.attempt
    LEFT JOIN agent_tool_invocations i ON i.id=l.invocation_id AND i.continuation_id=c.id AND i.admission_id=l.admission_id
    HAVING COUNT(*)=MAX(l.depth) AND BOOL_AND(COALESCE(
      l.cleanup_requested_at IS NULL AND c.state='tools' AND c.codex_turn_lost_at IS NULL AND
      s.status IN ('starting','waiting_provider') AND i.state='admitted',FALSE))
  ))`;
}

export function unfinishedDelegationCleanup(run: string) {
  return `EXISTS (SELECT 1 FROM agent_delegations d WHERE d.run_id=${run}.id AND d.generation=${run}.workflow_generation
    AND (d.outcome IS NULL OR EXISTS (
      SELECT 1 FROM agent_continuations c JOIN workflow_step_attempts a
        ON a.run_id=c.run_id AND a.step_id=c.node_id AND a.iteration=c.iteration AND a.attempt=c.attempt
      WHERE c.id=d.root_id AND a.status IN ('pending','starting','waiting_provider')
    )))`;
}
