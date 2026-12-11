import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { AgentJournal } from "./agent-journal.ts";
import { recordDelegationOutcome, type DelegatedExecution } from "./agent-team-execution.ts";
import { liveDelegationLineage } from "../adt-runtime/src/agent-team-state.ts";
import { readCompletedAgentResult } from "./workflow-agent-diagnostics.ts";
import { D1WorkflowRunStorage } from "./workflow-d1-storage.ts";
import { graphStartUncertaintyMs } from "./workflow-durable-driver.ts";
import type { CancellationResult, RunDetail, StepAttempt } from "./workflow-storage.ts";

const cleanupLimitMs = 90_000;
const activeAttempt = (attempt:StepAttempt) => ["pending","starting","waiting_provider"].includes(attempt.status);
type CleanupRow = Pick<DelegatedExecution,"invocation_id"|"run_id"|"node_id"|"agent_id"|"agent_revision"> & {
  cleanup_requested_at:string|null;
};
type CancelProvider = (attempt:StepAttempt) => Promise<CancellationResult>;

export async function stopOrphanedDelegations(db:PostgresWorkflowDatabase,detail:RunDetail,cancelProvider:CancelProvider,terminal=false) {
  const {run,attempts}=detail;
  const stopTree=terminal||run.status==="cancelling"||Boolean(run.cancelRequestedAt||run.failureCode);
  const journal=new AgentJournal(db);
  const rows=await db.transaction(async tx=>{
    const unsettled=(await tx.prepare(`SELECT d.* FROM agent_delegations d
      JOIN workflow_step_attempts a ON a.run_id=d.run_id AND a.step_id=d.node_id AND a.iteration=1 AND a.attempt=1
      WHERE d.run_id=? AND d.generation=? AND d.outcome IS NULL
      AND (? OR a.status NOT IN ('pending','starting','waiting_provider') OR NOT ${liveDelegationLineage("d")})`)
      .bind(run.id,run.workflowGeneration,stopTree).all<CleanupRow>()).results;
    for(const child of unsettled){
      const scope={generation:run.workflowGeneration,nodeId:child.node_id,iteration:1,attempt:1};
      const marked=await tx.prepare(`UPDATE agent_delegations SET cleanup_requested_at=COALESCE(cleanup_requested_at,clock_timestamp())
        WHERE invocation_id=? RETURNING cleanup_requested_at`).bind(child.invocation_id).first<{cleanup_requested_at:string}>();
      child.cleanup_requested_at=marked!.cleanup_requested_at;
      await tx.batch([
        ...journal.closeCodexTurnWrites(run.id,"delegation_ended",scope),
        ...journal.closeNativeExecutionWrites(run.id,"delegation_ended",scope),
      ]);
    }
    return unsettled;
  });

  const pending=await Promise.all(rows.map(async child=>{
    const attempt=attempts.find(item=>item.stepId===child.node_id&&item.iteration===1&&item.attempt===1);
    if(!attempt)return false;
    if(activeAttempt(attempt)){
      const completed=await db.prepare(`SELECT conversation_json FROM agent_continuations
        WHERE run_id=? AND generation=? AND node_id=? AND iteration=1 AND attempt=1 AND state='completed' AND provider!='codex-runner'`)
        .bind(run.id,run.workflowGeneration,child.node_id).first<{conversation_json:string}>();
      const outcome=completed&&readCompletedAgentResult(completed.conversation_json);
      if(outcome?.state==="completed"){
        await db.transaction(async tx=>{
          await new D1WorkflowRunStorage(tx).completeStep(run.id,child.node_id,1,1,outcome.outputText);
          await recordDelegationOutcome(tx,child);
        });
        return false;
      }
    }
    const mayNeedCancellation=needsProviderCancellation(attempt,detail);
    const cancellation=mayNeedCancellation?await cancelProvider(attempt):"already_terminal";
    if(unconfirmed(cancellation)&&hasRecoveryTime(detail,attempt,child.cleanup_requested_at!))return true;
    await db.transaction(async tx=>{
      if(activeAttempt(attempt)||unconfirmed(cancellation))await settleAttempt(tx,run.id,attempt,cancellation);
      await recordDelegationOutcome(tx,child);
    });
    return false;
  }));

  if(terminal){
    const roots=(await db.prepare(`SELECT DISTINCT c.node_id,c.iteration,c.attempt FROM agent_delegations d
      JOIN agent_continuations c ON c.id=d.root_id JOIN workflow_step_attempts a
        ON a.run_id=c.run_id AND a.step_id=c.node_id AND a.iteration=c.iteration AND a.attempt=c.attempt
      WHERE d.run_id=? AND d.generation=? AND a.status IN ('pending','starting','waiting_provider')`)
      .bind(run.id,run.workflowGeneration).all<{node_id:string;iteration:number;attempt:number}>()).results;
    for(const root of roots){
      const attempt=attempts.find(item=>item.stepId===root.node_id&&item.iteration===root.iteration&&item.attempt===root.attempt);
      if(!attempt)continue;
      const scope={generation:run.workflowGeneration,nodeId:root.node_id,iteration:root.iteration,attempt:root.attempt};
      await db.batch([
        ...journal.closeCodexTurnWrites(run.id,"delegation_run_ended",scope),
        ...journal.closeNativeExecutionWrites(run.id,"delegation_run_ended",scope),
      ]);
      const cancellation=needsProviderCancellation(attempt,detail)?await cancelProvider(attempt):"already_terminal";
      if(unconfirmed(cancellation)&&run.completedAt&&hasRecoveryTime(detail,attempt,run.completedAt)){
        pending.push(true);
        continue;
      }
      await settleAttempt(db,run.id,attempt,cancellation);
    }
  }
  return !pending.some(Boolean);
}

const unconfirmed=(result:CancellationResult)=>["cancellation_pending","safe_failure","unsupported"].includes(result);

function hasRecoveryTime(detail:RunDetail,attempt:StepAttempt,startedAt:string) {
  const window=attempt.providerTaskId?cleanupLimitMs:Math.max(cleanupLimitMs,graphStartUncertaintyMs(detail,attempt));
  return Date.now()-Date.parse(startedAt)<window;
}

function needsProviderCancellation(attempt:StepAttempt,detail:RunDetail) {
  if(attempt.status==="succeeded"||attempt.status==="pending")return false;
  const codex=detail.run.connectionSnapshots[attempt.connectionKey]?.adapter==="codex-runner";
  return Boolean(attempt.providerTaskId)||codex&&
    (activeAttempt(attempt)||attempt.failureCategory==="provider_start_ambiguous"||Boolean(attempt.startedAt&&attempt.status==="cancelled"));
}

async function settleAttempt(db:PostgresWorkflowDatabase,runId:string,attempt:StepAttempt,cancellation:CancellationResult) {
  const uncertain=unconfirmed(cancellation);
  await db.prepare(`UPDATE workflow_step_attempts SET status=CASE WHEN ? THEN 'failed' ELSE 'cancelled' END,
    completed_at=COALESCE(completed_at,clock_timestamp()),retryable=0,failure_category=?,safe_failure_message=?
    WHERE run_id=? AND step_id=? AND iteration=? AND attempt=?
    AND (status IN ('pending','starting','waiting_provider') OR (? AND status IN ('failed','cancelled')))`)
    .bind(uncertain,uncertain?"provider_start_ambiguous":"cancelled",
      uncertain?"ADT could not confirm that the Agent provider stopped. Check the original provider task before taking further action.":
        "The originating Agent or Run ended.",runId,attempt.stepId,attempt.iteration,attempt.attempt,uncertain).run();
}
