import { delegatedStep } from "../adt-runtime/src/agent-team-contract.ts";
import { stopOrphanedDelegations } from "./agent-team-recovery.ts";
import { isRepositoryBrokerError, managementEvidenceSchema, RepositoryBrokerError } from "../adt-runtime/src/runtime-control-contract.ts";
import { executionFailureEvidenceSchema, type CheckpointGatewayOperation } from "../adt-runtime/src/provider-execution.ts";
import { parseWorkflowOrchestrationDiagnostic, serializeWorkflowOrchestrationDiagnostic,
  schedulerExecutionEvidenceSchema, type WorkflowSchedulerCause, type WorkflowOrchestrationDiagnostic,
  type WorkflowExecutionEvidence } from "./workflow-orchestration-diagnostics.ts";
import { workflowKnowledgeContext } from "./workflow-knowledge-context.ts";
import { isProposalBlock } from "../adt-runtime/src/advisor-proposal-contract.ts";
import { recordWorkflowProposals } from "./workflow-proposals.ts";
import { postgresFailureCause, type Pool } from "../adt-runtime/src/postgres.ts";
import { CheckpointGatewayFailure, GraphNodeGatewayFailure, advanceGenericGraph, type GraphExecutionRequest } from "../adt-runtime/src/langgraph.ts";
import { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { workflowLeases, WORKFLOW_HEARTBEAT_MS, WorkflowLeaseLost, type WorkflowLease } from "../adt-runtime/src/workflow-leases.ts";
import { D1WorkflowRunStorage, type WorkflowD1Database } from "./workflow-d1-storage.ts";
import { CheckpointStoreFailure, D1LangGraphCheckpointStore, type GraphNodeAuthorityScope } from "./langgraph-checkpoints.ts";
import { type LangGraphAdvanceRequest } from "./adt-runtime-client.ts";
import { projectExecutionPlanForRuntime, workflowJoinSourceAliases } from "./workflow-definitions.ts";
import { type D1ProviderCredentialVault } from "./provider-credential-vault.ts";
import { type RunRepositoryContext, type WorkflowRun } from "./workflow-storage.ts";
import { WorkflowInteractions } from "./workflow-interactions.ts";
import { AgentJournal } from "./agent-journal.ts";
import { checkAgentToolWait } from "./agent-tool-wait.ts";
import { cancelDelegationProvider, cancelRuntimeWorkflow, executeWorkflowGraphNode, GraphNodeAuthorityRejected, type WorkflowExecutionEnvironment } from "./workflow-worker-runtime.ts";
import { MAX_WORKFLOW_RUN_MS } from "./workflow-durable-driver.ts";
import type { RepositoryCredential } from "./github-app.ts";
import { WorkflowResponseActions } from "./workflow-response-actions.ts";
import { assertRunExecutionPolicy } from "./workflow-execution-policy.ts";
import type { GraphKnowledgeOutput } from "../adt-runtime/src/langgraph.ts";

const active = new Set(["queued", "running", "waiting_approval", "cancelling"]);
const localAuthority = "runtime-in-process-checkpoint-authority";
const localGraphUrl = "http://127.0.0.1/";
const pendingDelay = 1_000;
const waitDelay = 15_000;
const retryLimit = 6;
const maxConcurrentRuns = 3;

const schedulerMessages: Record<WorkflowSchedulerCause,string> = {
 invalid_run_snapshot:"The stored Workflow state could not be validated.",
 execution_plan_invalid:"The stored execution plan is incompatible with this Runtime.",
 workflow_output_unverified:"Runtime could not verify the committed Workflow output.",
 postgres_connection_failed:"Runtime could not connect to PostgreSQL.",
 postgres_permission_denied:"PostgreSQL denied a Workflow operation.",
 postgres_query_failed:"A Workflow storage query failed.",
 postgres_transaction_failed:"A Workflow state transaction failed.",
 postgres_timeout:"A Workflow storage operation exceeded the database deadline.",
 checkpoint_failure:"Runtime could not retrieve or persist the Workflow checkpoint.",
 graph_node_failure:"Runtime could not verify or progress the graph node.",
 lease_release_failed:"Runtime could not release the Workflow execution lease.",
 repository_credential_failed:"Runtime could not obtain scoped repository authority for the Workflow.",
 unexpected_progression_failure:"ADT Runtime encountered an unexpected error while progressing the Workflow.",
};

function postgresExecutionEvidence(error: unknown) {
 const cause = postgresFailureCause(error);
 if (!cause) return;
 const recorded = error instanceof Error && "executionEvidence" in error
  ? executionFailureEvidenceSchema.safeParse(error.executionEvidence).data : undefined;
 return { ...(recorded?.cause === cause ? recorded : {}), component: "adt_runtime" as const, cause };
}

function checkpointCallbackFailure(error: unknown, operation: CheckpointGatewayOperation | undefined) {
 const storage = postgresExecutionEvidence(error);
 if (storage) return new CheckpointGatewayFailure("checkpoint_backend_unavailable", operation, storage);
 const cause = error instanceof CheckpointStoreFailure ? error.code : "checkpoint_processing_failed";
 const code = cause === "checkpoint_authority_invalid" || cause === "checkpoint_state_invalid" || cause === "checkpoint_state_conflicting"
  ? cause : "checkpoint_unavailable";
 return new CheckpointGatewayFailure(code, operation, { cause, component: "adt_runtime" });
}

type ProgressionFailure = { cause: WorkflowSchedulerCause; execution?: WorkflowExecutionEvidence };
function progressionCause(error: unknown, releasing: boolean): ProgressionFailure | undefined {
 const storage = postgresExecutionEvidence(error);
 if (storage) return { cause: storage.cause, execution: storage };
 if (releasing) return { cause: "lease_release_failed" };
 if (error instanceof CheckpointGatewayFailure || error instanceof GraphNodeGatewayFailure) {
  const checkpoint = error instanceof CheckpointGatewayFailure;
  const execution = error.evidence && schedulerExecutionEvidenceSchema.safeParse({ ...error.evidence, gateway: error.orchestration,
   ...(checkpoint && error.checkpointOperation ? { checkpointOperation: error.checkpointOperation } : {}) }).data;
  return { cause: checkpoint ? "checkpoint_failure" : "graph_node_failure", execution };
 }
 if (isRepositoryBrokerError(error)) {
  const brokerRequestId = managementEvidenceSchema.shape.requestId.safeParse(error.requestId).data;
  const upstreamStatus = executionFailureEvidenceSchema.shape.upstreamStatus.safeParse(error.httpStatus).data;
  return { cause: "repository_credential_failed", execution: schedulerExecutionEvidenceSchema.safeParse({
   cause: error.causeCode, operation: "repository_authorization", upstreamStatus, brokerRequestId,
  }).data };
 }
 switch (error instanceof Error ? error.message : undefined) {
  case "invalid_run_snapshot": return { cause: "invalid_run_snapshot" };
  case "unsupported_workflow_topology": return { cause: "execution_plan_invalid" };
  case "workflow_output_unverified": return { cause: "workflow_output_unverified" };
 }
}

function schedulerDiagnostic(lease:WorkflowLease,{cause,execution}:ProgressionFailure):WorkflowOrchestrationDiagnostic{
 let prior:WorkflowOrchestrationDiagnostic|undefined;
 if(lease.failures&&lease.diagnostics)try{
  const diagnostic=parseWorkflowOrchestrationDiagnostic(JSON.parse(lease.diagnostics));
  if(diagnostic?.stage==="runtime_scheduler")prior=diagnostic;
 }catch{/* Historical evidence is optional. */}
 const original=prior?.originalSchedulerCause??prior?.schedulerCause;
 const firstExecution=prior?.originalExecution??prior?.execution;
 const latestExecution=execution??prior?.execution;
 return {version:1,stage:"runtime_scheduler",category:"internal_error",orchestrationCode:"execution_failed",
  schedulerCause:cause,...(original&&original!==cause?{originalSchedulerCause:original}:{}),
  ...(latestExecution?{execution:latestExecution}:{}),...(firstExecution?{originalExecution:firstExecution}:{}),
  consecutiveFailures:lease.failures+1,recoveryRetriesAllowed:retryLimit,observedAt:new Date().toISOString()};
}

export type WorkflowExecutionOptions = {
  pool: Pool;
  fileService?: import("../adt-runtime/src/file-service.ts").CodexFileService;
  fileImages?: (authority: import("../adt-runtime/src/file-contract.ts").RunFileAuthority) => Promise<import("../adt-runtime/src/file-contract.ts").ProviderImage[]>;
  env: WorkflowExecutionEnvironment;
  runnerFetcher?: typeof fetch;
  vaultFor(database: WorkflowD1Database, repositoryId: number): D1ProviderCredentialVault;
  credential(context: RunRepositoryContext): Promise<RepositoryCredential>;
  managedCredential(run: WorkflowRun, stepId: string, capability: "write" | "pull_requests"): Promise<RepositoryCredential>;
  nativeDataFor?(database: PostgresWorkflowDatabase): import("./adt-data-services.ts").NativeAdtDataAccess;
  onError?(stage: string, evidence?: { runId?: string; cause?: string; executionCause?: WorkflowExecutionEvidence["cause"] }): void;
};

export function createWorkflowCoordinator(options: WorkflowExecutionOptions) {
  const leases = workflowLeases(options.pool);
  const codexResults = new AgentJournal(new PostgresWorkflowDatabase(options.pool));
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let tick: Promise<void> | undefined;
  const running = new Set<Promise<void>>();

  async function advance(lease: WorkflowLease) {
    const database = new PostgresWorkflowDatabase(options.pool, client => leases.guard(client, lease));
    const storage = new D1WorkflowRunStorage(database);
    const journal = new AgentJournal(database);
    const approvals = new WorkflowInteractions(database);
    const detail = await storage.getRun(lease.id);
    if (!detail || detail.run.workflowGeneration !== lease.generation) return 0;
    const { run } = detail;
    const terminal = !active.has(run.status);
    const hasDelegations=detail.attempts.some(attempt=>delegatedStep(attempt.stepId));
    if(hasDelegations){
      const settled=await stopOrphanedDelegations(database,detail,attempt=>run.repositoryContext
        ?cancelDelegationProvider(options.env,detail,attempt,database,options.vaultFor(database,run.repositoryContext.repositoryId),options.runnerFetcher)
        :Promise.resolve("safe_failure"),terminal);
      if(!settled)return pendingDelay;
    }
    if(terminal)return 0;
    assertRunExecutionPolicy(run);

    if (run.cancelRequestedAt || run.status === "cancelling") {
      await journal.cancelPending(run.id);
      if (!run.repositoryContext) throw new Error("invalid_run_snapshot");
      const latest=hasDelegations?await storage.getRun(run.id):detail;
      if(!latest)return 0;
      const outcome = await cancelRuntimeWorkflow(options.env, latest, storage, options.vaultFor(database, run.repositoryContext.repositoryId), options.runnerFetcher);
      return outcome === "cancellation_pending" ? 5_000 : 0;
    }
    const suspended = await approvals.suspendedMs(run.id) + await journal.suspendedMs(run.id);
    if (Date.now() - Date.parse(run.createdAt) - suspended > MAX_WORKFLOW_RUN_MS) {
      await storage.failRun(run.id, "provider_timeout", "The workflow run exceeded its time limit.");
      if(!hasDelegations&&run.repositoryContext)await cancelRuntimeWorkflow(options.env,detail,storage,
        options.vaultFor(database,run.repositoryContext.repositoryId),options.runnerFetcher,true);
      return 0;
    }
    const waiting = await checkAgentToolWait({ runId: run.id, db: database, storage });
    if (waiting && !waiting.codex) return Math.min(waitDelay, waiting.seconds * 1_000);
    if (!run.executionPlan || !("planVersion" in run.executionPlan) || !run.repositoryContext) throw new Error("invalid_run_snapshot");
    const plan = projectExecutionPlanForRuntime(run.executionPlan);
    const actions = new WorkflowResponseActions(database);
    const recordKnowledge = (output: GraphKnowledgeOutput) => actions.record(run, output);
    const checkpoints = new D1LangGraphCheckpointStore(database);
    const vault = options.vaultFor(database, run.repositoryContext.repositoryId);
    const inProcess: typeof fetch = async (url, init) => {
      const checkpoint = String(url) === localGraphUrl + "checkpoint";
      let operation: CheckpointGatewayOperation | undefined;
      try {
        const payload: unknown = JSON.parse(String(init?.body));
        if (checkpoint) {
          const request = payload as Parameters<typeof checkpoints.execute>[1];
          operation = request.operation;
          return Response.json({ ok: true, result: await checkpoints.execute(run.id, request) });
        }
        if (String(url) !== localGraphUrl + "agent") throw new Error("invalid_graph_endpoint");
        const { inputText, ...scope } = payload as GraphNodeAuthorityScope & { inputText: string };
        const result = await executeWorkflowGraphNode(options.env, scope, inputText, {
          database, vault, nativeData: options.nativeDataFor?.(database), suspendedRunMs: suspended,
          repositoryCredential: options.credential, managedCredential: options.managedCredential, fileImages: options.fileImages, fileService: options.fileService,
          runnerFetcher: options.runnerFetcher, recordCodexToolResult:codexResults.finish.bind(codexResults),
        });
        return Response.json(result, { status: result.state === "failed" ? 422 : 200 });
      } catch (error) {
        if (error instanceof WorkflowLeaseLost) throw new WorkflowLeaseLost();
        const broker = isRepositoryBrokerError(error)
          ? new RepositoryBrokerError(error.code, error.causeCode, error.requestId, error.httpStatus) : undefined;
        if (checkpoint && !broker) throw checkpointCallbackFailure(error, operation);
        const rejected = error instanceof GraphNodeAuthorityRejected;
        const failure = broker ?? new GraphNodeGatewayFailure(rejected ? "invalid" : "unavailable", undefined, undefined,
          postgresExecutionEvidence(error) ?? {
            cause: rejected ? "graph_node_authority_invalid" : "graph_node_processing_failed", component: "adt_runtime",
          });
        // LangGraph persists node error messages. Keep the checkpoint write identical when the cause changes on recovery.
        failure.message = checkpoint ? "checkpoint_gateway_failure" : "graph_node_gateway_unavailable";
        throw failure;
      }
    };
    const execute = { inProcess };
    const knowledge = run.semanticWorkflowSnapshot?.knowledgeQuery ? await workflowKnowledgeContext(database, run.id) : undefined;
    const request: GraphExecutionRequest = {
      protocolVersion: "adt-runtime-v1", capability: "langgraph:graph", requestId: run.id,
      runId: run.id, initialInput: run.initialInput + (knowledge?.text ?? ""), originalInput:run.initialInput,
      nodeAliases:run.compositionSnapshot && Object.fromEntries(run.compositionSnapshot.nodes
        .filter(node=>node.semanticNodeId!==node.executionNodeId).map(node=>[node.executionNodeId,node.semanticNodeId])),
      joinSourceAliases:run.compositionSnapshot && workflowJoinSourceAliases(plan,run.compositionSnapshot),
      plan: plan as GraphExecutionRequest["plan"],
      checkpointGateway: { url: localGraphUrl + "checkpoint", authority: localAuthority },
      nodeGateway: { url: localGraphUrl + "agent" },
    };
    let result = await advanceGenericGraph(request, execute, recordKnowledge);
    if (result.state === "approval_required") {
      const approval = await approvals.require({
        runId: run.id, workflowGeneration: lease.generation, nodeId: result.nodeId!,
        activationId: result.activationId!, interruptId: result.interruptId!, message: result.message!, reviewText: result.text!,
      });
      if (approval.status !== "approved") return waitDelay;
      if (!approval.consumedAt && !await approvals.consume(run.id, approval.requestId)) return pendingDelay;
      request.approvalResume = { requestId: approval.requestId, interruptId: approval.interruptId, approved: true };
      result = await advanceGenericGraph(request, execute, recordKnowledge);
    }
    if (result.state === "interaction_required") {
      const interaction = await approvals.requireInteraction({ ...result, runId: run.id, generation: lease.generation });
      if (!interaction) return 0;
      if (!interaction.response) return waitDelay;
      if (!await approvals.consumeInteraction(run.id, lease.generation, interaction.id)) return 0;
      result = await advanceGenericGraph({ ...request, interactionResume: {
        activationId: interaction.activationId, interruptId: interaction.interruptId, response: interaction.response,
      } }, execute, recordKnowledge);
    }
    if (result.state === "admission_required") {
      const authorities: Extract<LangGraphAdvanceRequest["nodeGateway"], { authorities: unknown }>["authorities"] = [];
      for (const activation of result.frontier) {
        const attempt = await storage.ensureGraphActivation(run.id, activation.nodeId, activation.activationId);
        authorities.push({ ...activation, workflowGeneration: lease.generation, iteration: attempt.iteration, attempt: attempt.attempt, authority: localAuthority });
      }
      result = await advanceGenericGraph({ ...request, nodeGateway: { url: localGraphUrl + "agent", authorities } }, execute, recordKnowledge);
    }
    if (result.state === "completed") {
      const latest = await storage.getRun(run.id);
      if (!latest) throw new Error("workflow_output_unverified");
      const terminal = plan.nodes.find(node => node.id === plan.terminalNodeId);
      const attempt = latest.attempts.filter(item => item.stepId === plan.terminalNodeId && item.status === "succeeded").at(-1);
      const proposalTerminal = terminal !== undefined && isProposalBlock(terminal.blockType);
      const output = terminal?.blockType === "knowledge-proposal"
        ? await actions.terminalOutput(latest, plan.terminalNodeId, result.terminalActivationId, result.outputText)
        : terminal?.blockType === "display-output" || proposalTerminal
          ? { text: result.terminalActivationId === undefined ? undefined : result.outputText, actionId: undefined, url: undefined }
          : { text: attempt?.outputText, url: attempt?.outputExternalUrl, actionId: undefined };
      if (output.text === undefined || output.text !== result.outputText) throw new Error("workflow_output_unverified");
      await database.transaction(async db => {
        await new D1WorkflowRunStorage(db).completeRun(run.id, plan.terminalNodeId, result.outputText, output.url, output.actionId,
          terminal?.blockType === "display-output" || proposalTerminal ? result.terminalActivationId : undefined);
        if (plan.nodes.some(node => isProposalBlock(node.blockType))) await recordWorkflowProposals(db, latest.run);
        if (plan.nodes.some(node => node.blockType === "knowledge-proposal")) {
          await new WorkflowResponseActions(db).publish(run.id, output.actionId);
        }
      });
      return 0;
    }
    if (result.state === "human_rejected") {
      await database.prepare(`UPDATE workflow_runs SET status='rejected',current_step_id=NULL,orchestration_diagnostics_json=NULL,
        completed_at=clock_timestamp(),updated_at=clock_timestamp(),state_version=state_version+1
        WHERE id=? AND workflow_generation=? AND status='running' AND cancel_requested_at IS NULL
        AND EXISTS (SELECT 1 FROM committed_workflow_activities(?) WHERE activation_id=? AND node_id=? AND route='reject')`)
        .bind(run.id, lease.generation, run.id, result.activationId, result.nodeId).run();
      return 0;
    }
    if (result.state === "failed") {
      const finished = await storage.finalizeGraphFailure(run.id, lease.generation);
      return finished ? 0 : pendingDelay;
    }
    if (result.state === "graph_failure" || result.state === "execution_limit") {
      if ("activationId" in result && result.activationId) {
        await database.prepare(`UPDATE workflow_runs SET failed_graph_activation_id=?,current_step_id=?
          WHERE id=? AND status IN ('queued','running','waiting_approval') AND cancel_requested_at IS NULL`)
          .bind(result.activationId, result.nodeId, run.id).run();
      }
      await storage.failRun(run.id, "failureCode" in result && result.failureCode || "internal_error", result.safeMessage ?? "Workflow graph execution failed.");
      return 0;
    }
    if (result.state === "pending") return result.retryAfterMs ?? pendingDelay;
    if (result.state === "approval_required") return 0; // Persist the new approval on the next turn.
    return 0;
  }

  async function process(lease: WorkflowLease) {
    const heartbeat = setInterval(() => {
      void leases.renew(lease).catch(error => options.onError?.("renew", {runId:lease.id,cause:error instanceof WorkflowLeaseLost?"lease_lost":postgresFailureCause(error)??"lease_renewal_failed"}));
    }, WORKFLOW_HEARTBEAT_MS);
    heartbeat.unref?.();
    let releasing=false;
    try {
      const delay = await advance(lease);
      releasing=true;
      await leases.release(lease, delay);
    } catch (error) {
      // Parallel graph nodes may report their exceptions together.
      const failures: unknown[] = error instanceof AggregateError ? error.errors : [error];
      if (failures.some(failure => failure instanceof WorkflowLeaseLost)) {
        options.onError?.("progression",{runId:lease.id,cause:"lease_lost"});
        return;
      }
      let failure: ProgressionFailure | undefined;
      for (const error of failures) {
        failure = progressionCause(error, releasing);
        if (failure) break;
      }
      failure ??= { cause: "unexpected_progression_failure" };
      const { cause, execution } = failure;
      const diagnostic = schedulerDiagnostic(lease, failure);
      options.onError?.(releasing ? "release" : "progression", { runId: lease.id, cause,
        ...(execution ? { executionCause: execution.cause } : {}) });
      const count = diagnostic.consecutiveFailures;
      if (count > retryLimit) {
        const storage = new D1WorkflowRunStorage(new PostgresWorkflowDatabase(options.pool, client => leases.guard(client, lease)));
        await storage.failRun(lease.id, "internal_error", schedulerMessages[cause], diagnostic, lease.generation);
      }
      await leases.release(lease, count===retryLimit+1?0:Math.min(30_000, 1_000 * 2 ** count), count, serializeWorkflowOrchestrationDiagnostic(diagnostic));
    } finally {
      clearInterval(heartbeat);
    }
  }

  async function poll() {
    for (let slot = running.size; slot < maxConcurrentRuns && !stopped; slot++) {
      const lease = await leases.claim();
      if (!lease) return;
      const job = process(lease).catch(error => options.onError?.("recovery",{runId:lease.id,cause:postgresFailureCause(error)??"recovery_write_failed"})).finally(() => running.delete(job));
      running.add(job);
    }
  }

  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => {
      tick = poll().catch(error => options.onError?.("lease_acquire",{cause:postgresFailureCause(error)??"lease_acquisition_failed"})).finally(schedule);
    }, 250);
    timer.unref?.();
  }

  return {
    start: schedule,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await tick;
      await Promise.allSettled([...running]);
    },
    wake: leases.wake,
  };
}
