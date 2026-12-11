import { DELEGATION_TOOL, teamTool } from "../adt-runtime/src/agent-team-contract.ts";
import { liveDelegationLineage } from "../adt-runtime/src/agent-team-state.ts";
import { writeAgentPlan } from "./agent-team-execution.ts";
import { isAgentToolAllowed } from "../adt-runtime/src/agent-contract.ts";
import type { RunFileAuthority } from "../adt-runtime/src/file-contract.ts";
import type { CodexFileService } from "../adt-runtime/src/file-service.ts";
import {
  CODEX_RESOURCES_VERSION, ResourceContractError, codexDeliveryDigest, parseCodexResources, resourceBytes, type CodexResources, type CodexToolCall, type CodexInvocationIdentity,
} from "../codex-runner/src/agent-resources-contract.ts";
import { ToolPermissionStore } from "./tool-permission-store.ts";
import { AgentJournal, agentDigest } from "./agent-journal.ts";
import { RunnerGatewayError, type CodexRunnerWorkflowGateway, type RunnerJob } from "./codex-runner-workflow-gateway.ts";
import { assertInitialSkillPolicy, skillsForDelegation, skillsForNode } from "./skill-admission.ts";
import { GitHubSkillRepository } from "./skill-repository.ts";
import type { AdmittedFile } from "./file-execution.ts";
import { workflowAgentToolContext } from "./workflow-agent-execution.ts";
import type { AgentProviderAdapter } from "./workflow-adapter.ts";
import { recordedPostgresFailureCause } from "../adt-runtime/src/provider-execution.ts";

type ToolContextInput = Parameters<typeof workflowAgentToolContext>[0];
type Observation = Awaited<ReturnType<AgentProviderAdapter["check"]>>;
export type WorkflowCodexIntegration = {
  prepare(): Promise<CodexResources>;
  suspendedMs(): Promise<number>;
  observe(gateway: CodexRunnerWorkflowGateway, job: RunnerJob): Promise<Observation | undefined>;
};

export function workflowCodexIntegration(input: ToolContextInput & {
  attachments: AdmittedFile[];
  recordToolResult?:AgentJournal["finish"];
  fileService?: CodexFileService;
}): WorkflowCodexIntegration {
  const { scope, attempt, storage, detail, agent } = input;
  const deliverables = (agent.adapterOptions as { collectDeliverables?: boolean }).collectDeliverables === true;
  const originals = input.attachments.filter(file => file.mode === "original");
  const fileAuthority: RunFileAuthority = { runId: scope.runId, nodeId: scope.nodeId, generation: scope.workflowGeneration };
  const database = input.database!;
  const journal = new AgentJournal(database, undefined, input.env as Record<string, string>,
    detail.run.repositoryContext && database.dialect === "postgres"
      ? new ToolPermissionStore(database as import("../adt-runtime/src/workflow-database.ts").PostgresWorkflowDatabase,
        input.env as Record<string, string>, detail.run.repositoryContext.repositoryId)
      : undefined);
  const activationId = scope.activationId ?? scope.nodeId;
  const id = agentDigest([scope.runId, scope.workflowGeneration, scope.nodeId, scope.activationId, scope.iteration, scope.attempt]);
  const journalContext = { journal, id, initialize: true, recordToolResult:input.recordToolResult };
  const pending = (providerState: string, outputText?: string): Observation => ({state:"pending", pollAfterMs:3000, providerState, outputText});

  async function checkActive() {
    const current = await storage.getRun(scope.runId);
    if (!current || current.run.workflowGeneration !== scope.workflowGeneration || current.run.cancelRequestedAt ||
        current.run.failureCode || !["running", "waiting_approval"].includes(current.run.status))
      throw new Error("run_not_active");
    if(input.delegation&&database.dialect==="postgres"&&!await database.prepare(`SELECT 1 FROM agent_delegations d
      WHERE d.run_id=? AND d.generation=? AND d.node_id=? AND ${liveDelegationLineage("d")}`)
      .bind(scope.runId,scope.workflowGeneration,scope.nodeId).first())throw new Error("run_not_active");
    return current;
  }

  async function availableTools(external?: { identity?: CodexInvocationIdentity; proposal?: { id: string; name: string; arguments: Record<string, unknown> }; verify: () => Promise<void> }) {
    return workflowAgentToolContext(input, journalContext, external ?? {verify:async()=>{await checkActive()}});
  }

  async function observeTool(gateway: CodexRunnerWorkflowGateway, job: RunnerJob, call: CodexToolCall) {
    const proposal = { id: agentDigest([job.jobId,call.threadId,call.turnId,call.callId]), name: call.tool, arguments: call.arguments };
    const identity={jobId:job.jobId,threadId:call.threadId,turnId:call.turnId,callId:call.callId};
    async function approval() {
      const existing=(await journal.calls(id)).find(item=>item.provider_call_id===proposal.id);
      return existing?journal.approval(existing):undefined;
    }
    const delegated = call.tool === DELEGATION_TOOL && database.dialect === "postgres";
    async function descendantApproval() {
      if (!delegated) return undefined;
      return database.prepare(`WITH RECURSIVE descendants AS (
        SELECT d.* FROM agent_delegations d WHERE d.parent_id=? AND d.invocation_id=(
          SELECT i.id FROM agent_tool_invocations i WHERE i.continuation_id=? AND i.provider_call_id=? AND i.state='admitted')
        UNION ALL
        SELECT d.* FROM descendants p JOIN agent_continuations c ON c.run_id=p.run_id AND c.node_id=p.node_id AND c.generation=p.generation
        JOIN agent_delegations d ON d.parent_id=c.id AND d.depth=p.depth+1
      ) SELECT MIN(a.expires_at) AS expires_at FROM descendants child
        JOIN agent_continuations c ON c.run_id=child.run_id AND c.node_id=child.node_id AND c.generation=child.generation
        JOIN agent_tool_invocations i ON i.continuation_id=c.id
        JOIN agent_tool_approvals a ON a.invocation_id=i.id
        WHERE a.status='pending' AND a.expires_at>? AND ${liveDelegationLineage("child")}`)
        .bind(id,id,proposal.id,journal.now()).first<{expires_at:number|null}>();
    }
    const previous=await approval();
    const descendant=await descendantApproval();
    if (delegated && !descendant?.expires_at && previous?.status!=="pending")
      await gateway.toolApprovalWait(job.jobId,call,journal.now());
    else if(!delegated&&previous&&previous.status!=="pending")await gateway.toolApprovalWait(job.jobId,call,null);
    const execution = await availableTools({ identity, proposal, verify: async () => {
      const current = await checkActive();
      const bound = current.attempts.find(item => item.stepId === scope.nodeId && item.iteration === scope.iteration &&
        item.attempt === scope.attempt && item.graphActivationId === scope.activationId);
      if (bound?.status !== "waiting_provider" || bound.providerTaskId !== job.jobId ||
          agentDigest(await gateway.toolCall(job.jobId)) !== agentDigest(call)) throw new Error("tool_call_unavailable");
      if((await approval())?.status==="approved")await gateway.toolApprovalWait(job.jobId,call,delegated?journal.now():null);
    }});
    const outcome = await execution.execute();
    if (outcome.state === "failed") {
      await gateway.cancel(job.jobId).catch(() => undefined);
      return { state:"failed", category:outcome.failure.category, safeMessage:outcome.failure.safeMessage, retryable:false } as const;
    }
    if (outcome.state === "tool_result") {
      const { threadId, turnId, callId } = call;
      await gateway.toolResult(job.jobId,{threadId,turnId,callId,text:outcome.text,success:outcome.success});
      return pending("codex_tool_result_submitted");
    }
    const waiting=await approval();
    if(waiting?.status==="pending"&&waiting.expires_at>journal.now()){
      await gateway.toolApprovalWait(job.jobId,call,waiting.expires_at);
      return pending("codex_tool_waiting");
    }
    const childWaiting=await descendantApproval();
    if(childWaiting?.expires_at){
      await gateway.toolApprovalWait(job.jobId,call,childWaiting.expires_at);
      return pending("codex_tool_waiting");
    }
    return pending("codex_tool_proposed");
  }

  return {
    async suspendedMs(){
      const own=await journal.codexApprovalWaitMs(id);
      if(!agent.team||database.dialect!=="postgres")return own;
      const row=await database.prepare(`WITH RECURSIVE descendants AS (
        SELECT d.* FROM agent_delegations d WHERE d.parent_id=?
        UNION ALL
        SELECT d.* FROM descendants p JOIN agent_continuations c ON c.run_id=p.run_id AND c.node_id=p.node_id AND c.generation=p.generation
        JOIN agent_delegations d ON d.parent_id=c.id AND d.depth=p.depth+1
      ) SELECT COALESCE(SUM(GREATEST(0,LEAST(a.expires_at,COALESCE(a.decided_at,?))-a.created_at)),0) AS total
        FROM descendants d JOIN agent_continuations c ON c.run_id=d.run_id AND c.node_id=d.node_id AND c.generation=d.generation
        JOIN agent_tool_invocations i ON i.continuation_id=c.id JOIN agent_tool_approvals a ON a.invocation_id=i.id`)
        .bind(id,journal.now()).first<{total:number}>();
      return own+(row?.total??0);
    },
    async prepare() {
      try {
        await checkActive();
        const { tools, restrictions, limits } = await availableTools();
        const frozen = input.delegation ? skillsForDelegation(detail.run,agent.id,input.delegatedSkillAllowlist) : skillsForNode(detail.run,scope.nodeId);
        assertInitialSkillPolicy(agent, frozen.catalogue.length > 0, restrictions);
        const scopeRepository = detail.run.repositoryContext;
        const skills: CodexResources["skills"] = [];
        if (frozen.catalogue.length) {
          if (!scopeRepository || !input.repositoryCredential) throw new Error("skill_repository_unavailable");
          const repository = new GitHubSkillRepository({
            owner: scopeRepository.owner, repo: scopeRepository.repository, branch: scopeRepository.branch,
          }, capability => {
            if (capability !== "read") throw new Error("permission_denied");
            return input.repositoryCredential!(scopeRepository);
          });
          for (const grant of frozen.catalogue) {
            await checkActive();
            const skill = await repository.read(grant.id,grant.commit,grant.revision);
            skills.push({id:grant.id,revision:grant.revision,commit:grant.commit,
              mode:grant.mandatory?"mandatory":frozen.selected.includes(grant.id)?"selected":"autonomous",
              files:skill.files.map(file => ({path:file.path,executable:Boolean(file.executable),...resourceBytes(Buffer.from(file.bytes))})),
            });
          }
        }
        if ((deliverables || originals.length) && !input.fileService) throw new Error("file_service_unavailable");
        const inputs = originals.length ? await input.fileService!.originalsForCodex(fileAuthority,attempt) : [];
        if (inputs.length !== originals.length || inputs.some((file,index) => {
          const expected = originals[index];
          return expected.id !== file.id || expected.versionId !== file.versionId ||
            expected.sha256 !== file.sha256 || expected.size !== file.size || expected.filename !== file.filename;
        })) throw new Error("file_selection_unavailable");
        await checkActive();
        return parseCodexResources({version:CODEX_RESOURCES_VERSION,skills,inputs,deliverables,...(agent.planning?{planReporting:true}:{}),limits:{activeMs:limits.activeMs,totalTokens:limits.totalTokens},
          tools:tools.filter(tool=>teamTool(tool.key)||isAgentToolAllowed(tool.key,restrictions.allowlist)).map(tool =>
            ({name:tool.alias,description:tool.description,inputSchema:tool.schema})),
        });
      } catch(error) {
        if(recordedPostgresFailureCause(error))throw error;
        throw Object.assign(new Error("codex_resources_unavailable"),{
          category:"configuration_invalid",retryable:false,
          safeMessage:"ADT could not prepare the exact admitted Codex resources. Check Skill policy, package revisions, file availability and transfer limits.",
        });
      }
    },

    async observe(gateway,job) {
      if (job.state === "failed" || job.state === "cancelled") {
        await journal.closeCodexTurn(scope.runId,job.state,{generation:scope.workflowGeneration,nodeId:scope.nodeId,
          iteration:scope.iteration,attempt:scope.attempt});
      } else if (agent.planning && job.plan && database.dialect === "postgres") {
        const current = await checkActive();
        const bound = current.attempts.find(item => item.stepId === scope.nodeId && item.iteration === scope.iteration &&
          item.attempt === scope.attempt && item.graphActivationId === activationId);
        if (bound?.status === "waiting_provider" && bound.providerTaskId === job.jobId) {
          const execution = await availableTools();
          await execution.initializeJournal();
          await writeAgentPlan(database as import("../adt-runtime/src/workflow-database.ts").PostgresWorkflowDatabase,
            id,`${job.jobId}:${job.plan.revision}`,"codex",{items:job.plan.items});
        }
      }
      if (job.state === "running" && (agent.tools?.length || agent.team)) {
        try {
          const call = await gateway.toolCall(job.jobId);
          if (call) return await observeTool(gateway,job,call);
        } catch(error) {
          if (error instanceof RunnerGatewayError) return pending("codex_tool_status_unavailable");
          throw error;
        }
      }
      if (job.state === "completed" && deliverables) {
        const activation={activationId,iteration:scope.iteration,attempt:scope.attempt,jobId:job.jobId};
        const marked=await database.prepare(`UPDATE workflow_step_attempts SET codex_completed_generation=?,
          provider_state=CASE WHEN provider_state IN ('codex_collection_complete','codex_collection_lost') THEN provider_state ELSE 'codex_collection_pending' END,
          output_text=? WHERE run_id=? AND step_id=? AND graph_activation_id=? AND iteration=? AND attempt=? AND provider_task_id=?
          AND status='waiting_provider' AND EXISTS(SELECT 1 FROM workflow_runs WHERE id=? AND workflow_generation=?
            AND status IN ('running','waiting_approval') AND cancel_requested_at IS NULL AND failure_code IS NULL)`)
          .bind(scope.workflowGeneration,job.outputText,scope.runId,scope.nodeId,activationId,scope.iteration,scope.attempt,job.jobId,scope.runId,scope.workflowGeneration).run();
        if(marked.meta?.changes!==1)return pending("codex_collection_pending",job.outputText);
        try {
          const files=input.fileService!,repositoryId=detail.run.repositoryContext!.repositoryId;
          const registered=await files.registeredCodexDelivery(fileAuthority,activation,repositoryId)
            ??await files.registerCodexDelivery(fileAuthority,activation,await exactCodexDelivery(gateway,job.jobId));
          if(registered.status==="registered")
            await acknowledgeCodexRegistration({gateway,files,authority:fileAuthority,activation,repositoryId,registered});
        } catch {
          return pending("codex_collection_pending",job.outputText);
        }
      }
    },
  };
}


export async function exactCodexDelivery(gateway: CodexRunnerWorkflowGateway, jobId: string) {
  try {
    const delivery=await gateway.delivery(jobId);
    return delivery.status==="ready"?{...delivery,digest:codexDeliveryDigest(delivery)}:delivery;
  }
  catch(error) {
    if(error instanceof ResourceContractError||error instanceof RunnerGatewayError&&error.code==="not_found")
      return {status:"collection_failed" as const};
    throw error;
  }
}

export async function acknowledgeCodexRegistration(input: {
  gateway: CodexRunnerWorkflowGateway;
  files: CodexFileService;
  authority: RunFileAuthority;
  activation: Parameters<CodexFileService["registeredCodexDelivery"]>[1];
  repositoryId: number;
  registered: NonNullable<Awaited<ReturnType<CodexFileService["registeredCodexDelivery"]>>>;
}) {
  const {gateway,files,authority,activation,repositoryId,registered}=input;
  let acknowledgement=registered.acknowledgement;
  if(acknowledgement==="pending"){
    for(let attempt=0;attempt<2;attempt++){
      try {
        await gateway.acknowledgeDelivery(activation.jobId,registered.digest);
        if(await files.recordCodexDeliveryAcknowledgement(authority,activation,repositoryId,registered.digest))
          acknowledgement="confirmed";
        break;
      } catch { /* The durable receipt remains available for another exact retry. */ }
    }
  }
  return {status:registered.status,count:registered.count,acknowledgement};
}
