import { isAgentToolAllowed } from "../adt-runtime/src/agent-contract.ts";
import type { RunFileAuthority } from "../adt-runtime/src/file-contract.ts";
import {
  CODEX_RESOURCES_VERSION, parseCodexResources, resourceBytes, type CodexResources, type CodexToolCall, type CodexInvocationIdentity,
} from "../codex-runner/src/agent-resources-contract.ts";
import { ToolPermissionStore } from "./tool-permission-store.ts";
import { AgentJournal, agentDigest } from "./agent-journal.ts";
import { RunnerGatewayError, type CodexRunnerWorkflowGateway, type RunnerJob } from "./codex-runner-workflow-gateway.ts";
import { assertInitialSkillPolicy, skillsForNode } from "./skill-admission.ts";
import { GitHubSkillRepository } from "./skill-repository.ts";
import type { AdmittedFile } from "./file-execution.ts";
import { workflowAgentToolContext } from "./workflow-agent-execution.ts";
import type { AgentProviderAdapter } from "./workflow-adapter.ts";
import { recordedPostgresFailureCause } from "../adt-runtime/src/provider-execution.ts";

type ToolContextInput = Parameters<typeof workflowAgentToolContext>[0];
type Observation = Awaited<ReturnType<AgentProviderAdapter["check"]>>;
export type WorkflowCodexIntegration = {
  prepare(): Promise<CodexResources>;
  observe(gateway: CodexRunnerWorkflowGateway, job: RunnerJob): Promise<Observation | undefined>;
};

export function workflowCodexIntegration(input: ToolContextInput & {
  attachments: AdmittedFile[];
  fileService?: Pick<import("../adt-runtime/src/file-service.ts").FileService,"originalsForCodex"|"registerCodexDeliverable">;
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
  const journalContext = { journal, id, initialize: true };
  const pending = (providerState: string, outputText?: string): Observation => ({state:"pending", pollAfterMs:3000, providerState, outputText});

  async function checkActive() {
    const current = await storage.getRun(scope.runId);
    if (!current || current.run.workflowGeneration !== scope.workflowGeneration || current.run.cancelRequestedAt ||
        current.run.failureCode || !["running", "waiting_approval"].includes(current.run.status))
      throw new Error("run_not_active");
    return current;
  }

  async function availableTools(external?: { identity?: CodexInvocationIdentity; proposal?: { id: string; name: string; arguments: Record<string, unknown> }; verify: () => Promise<void> }) {
    return workflowAgentToolContext(input, journalContext, external ?? {verify:async()=>{await checkActive()}});
  }

  async function observeTool(gateway: CodexRunnerWorkflowGateway, job: RunnerJob, call: CodexToolCall) {
    const proposal = { id: agentDigest([job.jobId,call.threadId,call.turnId,call.callId]), name: call.tool, arguments: call.arguments };
    const identity={jobId:job.jobId,threadId:call.threadId,turnId:call.turnId,callId:call.callId};
    const execution = await availableTools({ identity, proposal, verify: async () => {
      const current = await checkActive();
      const bound = current.attempts.find(item => item.stepId === scope.nodeId && item.iteration === scope.iteration &&
        item.attempt === scope.attempt && item.graphActivationId === scope.activationId);
      if (bound?.status !== "waiting_provider" || bound.providerTaskId !== job.jobId ||
          agentDigest(await gateway.toolCall(job.jobId)) !== agentDigest(call)) throw new Error("tool_call_unavailable");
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
    return pending(outcome.state === "pending" && outcome.waiting ? "codex_tool_waiting" : "codex_tool_proposed");
  }

  return {
    async prepare() {
      try {
        await checkActive();
        const { tools, restrictions, limits } = await availableTools();
        const frozen = skillsForNode(detail.run,scope.nodeId);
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
        return parseCodexResources({version:CODEX_RESOURCES_VERSION,skills,inputs,deliverables,limits:{activeMs:limits.activeMs,totalTokens:limits.totalTokens},
          tools:tools.filter(tool=>isAgentToolAllowed(tool.key,restrictions.allowlist)).map(tool =>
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
      if (job.state === "running" && agent.tools?.length) {
        try {
          const call = await gateway.toolCall(job.jobId);
          if (call) return await observeTool(gateway,job,call);
        } catch(error) {
          if (error instanceof RunnerGatewayError) return pending("codex_tool_status_unavailable");
          throw error;
        }
      }
      if (job.state === "completed" && deliverables) {
        try {
          const delivery = await gateway.delivery(job.jobId);
          if (delivery.status === "collection_failed") {
            await storage.persistProviderProgress(scope.runId,scope.nodeId,scope.iteration,scope.attempt,"codex_collection_failed",3000);
          } else {
            for (const file of delivery.files) {
              await checkActive();
              await input.fileService!.registerCodexDeliverable(fileAuthority,{
                activationId, iteration:scope.iteration, attempt:scope.attempt, jobId:job.jobId,
              },file);
            }
            await storage.persistProviderProgress(scope.runId,scope.nodeId,scope.iteration,scope.attempt,"codex_collection_complete",3000);
          }
        } catch(error) {
          const code=error&&typeof error==="object"&&"code" in error?error.code:undefined;
          if(code==="file_size_limit"||code==="file_checksum_mismatch"){
            await storage.persistProviderProgress(scope.runId,scope.nodeId,scope.iteration,scope.attempt,"codex_collection_failed",3000);
          }else return pending("codex_collection_pending",job.outputText);
        }
      }
    },
  };
}
