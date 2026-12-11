import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { AgentJournal } from "./agent-journal.ts";
import type { CancellationResult, RunDetail, StepAttempt } from "./workflow-storage.ts";

export async function stopOrphanedDelegations(db:PostgresWorkflowDatabase,detail:RunDetail,
  cancelProviders:(attempts:StepAttempt[])=>Promise<CancellationResult>) {
  const runId=detail.run.id;
  const rows = (await db.prepare(`WITH RECURSIVE orphaned AS (
    SELECT d.node_id,d.generation FROM agent_delegations d JOIN agent_continuations c ON c.id=d.parent_id
      JOIN workflow_step_attempts a ON a.run_id=c.run_id AND a.step_id=c.node_id AND a.iteration=c.iteration AND a.attempt=c.attempt
      WHERE d.run_id=? AND (a.status IN ('failed','cancelled','succeeded') OR c.codex_turn_lost_at IS NOT NULL OR ?)
    UNION
    SELECT d.node_id,d.generation FROM agent_delegations d JOIN agent_continuations c ON c.id=d.parent_id
      JOIN orphaned o ON o.node_id=c.node_id AND o.generation=c.generation WHERE d.run_id=?
    )
    SELECT node_id, generation FROM orphaned`).bind(runId,Boolean(detail.run.failureCode),runId)
    .all<{node_id:string;generation:number}>()).results;
  const ids=new Set(rows.filter(row=>row.generation===detail.run.workflowGeneration).map(row=>row.node_id));
  const attempts=detail.attempts.filter(attempt=>ids.has(attempt.stepId)&&["pending","starting","waiting_provider"].includes(attempt.status));
  if(!attempts.length)return true;
  const codex=attempts.filter(attempt=>detail.run.connectionSnapshots[attempt.connectionKey]?.adapter==="codex-runner"&&
    ["starting","waiting_provider"].includes(attempt.status));
  const cancellation=codex.length?await cancelProviders(codex):"already_terminal";
  if(cancellation==="cancellation_pending")return false;
  const journal=new AgentJournal(db);
  for(const attempt of attempts){
    const scope={generation:detail.run.workflowGeneration,nodeId:attempt.stepId,iteration:attempt.iteration,attempt:attempt.attempt};
    const continuations=`SELECT id FROM agent_continuations WHERE run_id=? AND generation=? AND node_id=? AND iteration=? AND attempt=?`;
    const args=[runId,scope.generation,scope.nodeId,scope.iteration,scope.attempt];
    const uncertain=codex.includes(attempt)&&(cancellation==="safe_failure"||cancellation==="unsupported");
    await db.batch([
      ...journal.closeCodexTurnWrites(runId,"delegation_parent_lost",scope),
      db.prepare(`UPDATE agent_tool_approvals SET status='cancelled',decided_at=? WHERE status='pending'
        AND invocation_id IN (SELECT id FROM agent_tool_invocations WHERE continuation_id IN (${continuations}))`).bind(journal.now(),...args),
      db.prepare(`UPDATE agent_tool_invocations SET state=CASE WHEN state='admitted' AND tool_key NOT IN ('adt_delegate','adt_report_plan')
        THEN 'unknown' ELSE 'cancelled' END,revision=revision+1 WHERE state IN ('proposed','validated','waiting','eligible','admitted')
        AND continuation_id IN (${continuations})`).bind(...args),
      db.prepare(`UPDATE agent_continuations SET state=CASE WHEN EXISTS(SELECT 1 FROM agent_tool_invocations i
        WHERE i.continuation_id=agent_continuations.id AND i.state='unknown') THEN 'reconciliation' ELSE 'cancelled' END,
        waiting_started_at=NULL,revision=revision+1,updated_at=? WHERE id IN (${continuations})
        AND state NOT IN ('completed','failed','cancelled')`).bind(journal.now(),...args),
      db.prepare(`UPDATE workflow_step_attempts SET status=?,completed_at=clock_timestamp(),retryable=0,
        failure_category=?,safe_failure_message=? WHERE run_id=? AND step_id=? AND iteration=? AND attempt=?
        AND status IN ('pending','starting','waiting_provider')`).bind(uncertain?"failed":"cancelled",uncertain?"provider_start_ambiguous":"cancelled",
        uncertain?"The delegated Codex execution could not be confirmed stopped.":"The originating Agent execution ended.",
        runId,attempt.stepId,attempt.iteration,attempt.attempt),
    ]);
  }
  return true;
}
