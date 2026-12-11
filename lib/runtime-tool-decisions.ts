import { inspectAgentOrchestration } from "./agent-team-execution.ts";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import type { WorkflowRun } from "./workflow-storage.ts";
import type { RuntimeControlCommand } from "../adt-runtime/src/runtime-control-contract.ts";
import { executionFailureEvidenceSchema, recordedPostgresFailureCause, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { approvalInvocation, toolApprovalAuthority } from "./agent-tool-approval-authority.ts";
import { isSensitiveAdtTool } from "./adt-data-contract.ts";

export async function operateRuntimeTools(input: Pick<Parameters<typeof toolApprovalAuthority>[0], "journal" | "runId" | "repositoryId" | "repository" | "policies" | "vault"> & {
  run?: WorkflowRun;
  actor: string;
  actorId?: number;
  decision?: Extract<RuntimeControlCommand, { operation: "runs.tools" }>["decision"];
  wake(runId: string): Promise<void>;
}) {
  const { actor, actorId, decision, journal, runId, repositoryId, repository, policies, vault, wake } = input;
  const requireAuthority = (invocationId: string, choice: "approved" | "rejected") =>
    toolApprovalAuthority({ journal, runId, invocationId, decision: choice, actor, actorId,
      repositoryId, repository, policies, vault });
  if (!decision) {
    const operator = await journal.hasRole(actor, "operator", actorId);
    const tools = (await journal.inspect(runId, operator, actor, actorId)).map(tool =>
      ({ ...tool, approval: tool.approval ? { ...tool.approval, canReject: tool.approval.canDecide,
        availabilityFailure: undefined as ExecutionFailureEvidence | undefined } : undefined }));
    for (const tool of tools) {
      if (!tool.approval?.canDecide) continue;
      try { await requireAuthority(tool.id, "approved"); }
      catch(error) {
        tool.approval.canDecide = false;
        if(operator) {
          const postgres=recordedPostgresFailureCause(error);
          tool.approval.availabilityFailure=postgres?{component:"adt_runtime",cause:postgres}:
            error instanceof Error&&"executionEvidence" in error?executionFailureEvidenceSchema.safeParse(error.executionEvidence).data:undefined;
        }
      }
    }
    const orchestration = input.run && journal.db.dialect === "postgres" &&
      Object.values(input.run.agentSnapshots).some(agent=>agent.team||agent.planning)
      ? await inspectAgentOrchestration(journal.db as PostgresWorkflowDatabase,input.run) : undefined;
    const names = new Map(orchestration?.delegations.map(item=>[item.id,item]));
    return { tools:tools.map(tool=>{
      const child=names.get(tool.nodeId);
      return child?{...tool,agentName:child.name,parentActivationId:child.parentActivationId}:tool;
    }), operator, orchestration };
  }
  if (decision.action === "reconcile") {
    if (!await journal.hasRole(actor, "operator", actorId)) throw Error("permission_denied");
    await journal.reconcile({ runId, actor, actorId, ...decision });
  } else {
    if (!await journal.hasRole(actor, "approver", actorId)) throw Error("permission_denied");
    const invocationId = await approvalInvocation(journal, runId, decision.approvalId);
    const call = await journal.call(invocationId);
    if (decision.decision === "approved" && call && isSensitiveAdtTool(call.tool_key) &&
        decision.sensitiveDisclosureAcknowledged !== true) throw new Error("permission_denied");
    await journal.decide({ runId, actor, actorId, ...decision, policyAuthority: await requireAuthority(invocationId, decision.decision) });
  }
  await wake(runId);
  return { recorded: true };
}
