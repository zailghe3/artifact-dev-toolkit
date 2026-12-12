import { type DelegatedExecution } from "./agent-team-execution.ts";
import { liveDelegationLineage } from "../adt-runtime/src/agent-team-state.ts";
import { delegatedStep } from "../adt-runtime/src/agent-team-contract.ts";
import { recordedPostgresFailureCause } from "../adt-runtime/src/provider-execution.ts";
import { assertFrozenAgentTeam } from "./agent-team-admission.ts";
import { narrowedRunTools } from "./conversation-execution.ts";
import { agentHasCodexIntegration } from "./codex-integration-admission.ts";
import { workflowCodexIntegration } from "./workflow-codex-integration.ts";
import { runnerTransportFromEnvironment, type RunnerTransportEnvironment } from "./codex-runner-transport.ts";
import { appendDocumentContext, runFileInputs } from "./file-execution.ts";
import type { ProviderImage, RunFileAuthority } from "../adt-runtime/src/file-contract.ts";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import {usesJournaledAgentProgression} from "./provider-connection-types.ts";
import {assertRunExecutionPolicy,hasReadOnlyExecution} from "./workflow-execution-policy.ts";
import {executeJournaledWorkflowAgent} from "./workflow-agent-execution.ts";
/**
 * Production composition point for the Workflow entrypoint. D1 state is intentionally
 * accessed only server-side. The full D1 adapter is installed by the application runtime.
 */
import {PROVIDER_GRAPH_STEP_TIMEOUT_MS} from "./provider-execution-timeouts.ts";
import { D1WorkflowRunStorage, type WorkflowD1Database } from "./workflow-d1-storage.ts";
import { createAgentRuntimeRegistry } from "./agent-runtime.ts";
import { codexRunnerDescriptor,resolveConnection } from "./workflow-connections.ts";
import { cancelDurableWorkflow, durableInvocation, executeDurableGraphNodeTurn,MAX_WORKFLOW_RUN_MS,NO_PLATFORM_RETRY, type DurableStep } from "./workflow-durable-driver.ts";
import { gatewayFromConnection } from "./codex-runner-workflow-gateway.ts";
import {resolveApiKeySnapshotCredential} from "./git-workflow-provider-connection-store.ts";
import {requireProviderConnectionType} from "./provider-connection-types.ts";
import {resolveAuthenticationForExecution} from "./provider-authentication-lifecycle.ts";
import {D1ProviderCredentialVault,type ProviderCredentialVaultDatabase} from "./provider-credential-vault.ts";
import {providerCredentialVaultV1KeyResolver} from "./provider-credential-vault-crypto.ts";
import type {ConnectionDescriptor,ResolvedConnection} from "./workflow-connections.ts";
import {issueArtifactSearchAuthority} from "./artifact-search-tool.ts";
import {RemoteRuntimeFailure,type ADTRuntimeConfiguration,type LangGraphAdvanceRequest,type LangGraphAdvanceResult} from "./adt-runtime-client.ts";
import type {GraphNodeAuthorityScope} from "./langgraph-checkpoints.ts";
import { guidedLineageForRun } from "./guided-implementation.ts";
import {managedPublicationFailure,publishManagedPullRequest,resolvePriorManagedPublication} from "./managed-pull-request-publication.ts";
import {CONVERSATION_UNAVAILABLE_MESSAGE,ConversationUnavailableError,ensureConversationSourceBinding} from "./workflow-conversation-continuation.ts";
import {projectExecutionPlanForRuntime,type GenericWorkflowExecutionPlan} from "./workflow-definitions.ts";
import type {CancellationResult,RunDetail,StepAttempt,WorkflowRun} from "./workflow-storage.ts";
import {approvalEventType,D1WorkflowApprovalStore} from "./workflow-approvals.ts";
import {assertRunExecutable} from "./workflow-run-legacy.ts";
import {resolveFrozenSecurityProfile} from "./security-profile-authority.ts";

import type {WorkflowOrchestrationCode,WorkflowOrchestrationDiagnostic,WorkflowOrchestrationStage} from "./workflow-orchestration-diagnostics.ts";
import {durableRuntimeFailure,parseDurableLangGraphStepResult,parseDurableRuntimeValidationResult,type DurableRuntimeFailure,type DurableRuntimeRequestCounts} from "./workflow-durable-runtime-result.ts";

export function workflowExecutionDriver(run:Pick<WorkflowRun,"engineVersion"|"executionPlan"|"connectionSnapshots">){assertRunExecutable(run);return "langgraph" as const}

export function createWorkflowADTRuntimeConfiguration(env:Record<string,string|undefined>):ADTRuntimeConfiguration{return{baseUrl:env.ADT_RUNTIME_BASE_URL,authSecret:env.ADT_RUNTIME_AUTH_SECRET,wrappingPublicKey:env.ADT_RUNTIME_WRAPPING_PUBLIC_KEY,toolGatewayUrl:env.ADT_TOOL_GATEWAY_URL,toolAuthority:async invocation=>{const context=invocation.repositoryContext;if(!context)throw new Error("tool_repository_context_unavailable");return issueArtifactSearchAuthority({version:1,runId:invocation.runId,stepId:invocation.stepId,iteration:invocation.iteration,attempt:invocation.attempt,...context,expiresAt:Date.now()+5*60_000,nonce:crypto.randomUUID()},env.ADT_INTERNAL_AUTHORITY_SECRET??"")}}}

export function createWorkflowExecutionConnectionResolver(env:WorkflowExecutionEnvironment, injectedVault?:D1ProviderCredentialVault){
 const vault=injectedVault??new D1ProviderCredentialVault(env.AUTH_SESSIONS_DB as unknown as ProviderCredentialVaultDatabase,providerCredentialVaultV1KeyResolver(env.WORKFLOW_PROVIDER_SECRET_ENCRYPTION_KEY));
 return (key:string,snapshot?:ConnectionDescriptor):Promise<ResolvedConnection>=>snapshot?resolveAuthenticationForExecution(requireProviderConnectionType(snapshot.adapter),()=>resolveApiKeySnapshotCredential(key,snapshot,vault),()=>import("./work-iq-auth.ts").then(({resolveWorkIqConnection})=>resolveWorkIqConnection(key,snapshot,vault))):Promise.reject(new Error("connection_unavailable"));
}

function executionComposition(env:WorkflowExecutionEnvironment,sourceBranch?:string,injectedVault?:D1ProviderCredentialVault,guided?:{expectedSourceRevision:string;expectedBaseRevision?:string;guidedConversationRef?:string},runnerFetcher?:typeof fetch){const resolveProviderConnection=createWorkflowExecutionConnectionResolver(env,injectedVault),runtimeEnv=env as unknown as Record<string,string|undefined>,runtimes=createAgentRuntimeRegistry(undefined,createWorkflowADTRuntimeConfiguration(runtimeEnv)),resolveConnectionForRun=(key:string,snapshot?:ConnectionDescriptor)=>key==="deterministic-test"?Promise.resolve(resolveConnection(key,env as unknown as Record<string,string|undefined>)):key==="codex-primary"?Promise.resolve({...codexRunnerDescriptor(true),serverConfiguration:{...runnerTransportFromEnvironment(env),fetcher:runnerFetcher},...(sourceBranch||guided?{privateOptions:{sourceBranch,...guided}}:{})}):resolveProviderConnection(key,snapshot);return{runtimes,resolveConnectionForRun,runtimeEnv}}

export function cancelRuntimeWorkflow(env:WorkflowExecutionEnvironment,detail:RunDetail,storage:D1WorkflowRunStorage,vault:D1ProviderCredentialVault,runnerFetcher?:typeof fetch,providerOnly=false){
 const {runtimes,resolveConnectionForRun}=executionComposition(env,undefined,vault,undefined,runnerFetcher);
 return cancelDurableWorkflow({detail,storage,runtimes,resolveConnection:resolveConnectionForRun,providerOnly});
}

export async function cancelDelegationProvider(env:WorkflowExecutionEnvironment,detail:RunDetail,attempt:StepAttempt,
 database:WorkflowD1Database,vault:D1ProviderCredentialVault,runnerFetcher?:typeof fetch):Promise<CancellationResult>{
 const {runtimes,resolveConnectionForRun}=executionComposition(env,undefined,vault,undefined,runnerFetcher);
 const snapshot=detail.run.connectionSnapshots[attempt.connectionKey];
 try{
  if(snapshot?.adapter==="codex-runner"){
   const connection=await resolveConnectionForRun(attempt.connectionKey,snapshot);
   if(!connection.enabled||connection.adapter!==snapshot.adapter)return "safe_failure";
   const gateway=gatewayFromConnection(connection);
   let taskId=attempt.providerTaskId;
   if(!taskId){
    const key=`${detail.run.id}:${attempt.stepId}:${attempt.iteration}:${attempt.attempt}`;
    const observed=await gateway.lookup(key);
    if(!observed)return "safe_failure";
    taskId=observed.jobId;
    await database.prepare(`UPDATE workflow_step_attempts SET provider_task_id=?
     WHERE run_id=? AND step_id=? AND iteration=? AND attempt=? AND provider_task_id IS NULL`)
     .bind(taskId,detail.run.id,attempt.stepId,attempt.iteration,attempt.attempt).run();
   }
   const outcome=await gateway.cancel(taskId);
   if(outcome.state==="completed"&&delegatedStep(attempt.stepId)){
    const deliveryRequested=(detail.run.agentSnapshots[attempt.agentId].adapterOptions as {collectDeliverables?:boolean}).collectDeliverables===true;
    await database.prepare(`UPDATE workflow_step_attempts SET status='succeeded',output_text=?,completed_at=clock_timestamp(),
     codex_completed_generation=?,provider_state=CASE WHEN provider_state='codex_collection_complete' THEN provider_state ELSE ? END
     WHERE run_id=? AND step_id=? AND iteration=? AND attempt=? AND provider_task_id=?
       AND status IN ('starting','waiting_provider')`)
     .bind(outcome.outputText,detail.run.workflowGeneration,deliveryRequested?"codex_collection_recoverable":"completed",
      detail.run.id,attempt.stepId,attempt.iteration,attempt.attempt,taskId).run();
   }
   if(outcome.state==="cancelled"||outcome.state==="cancellation_pending")return outcome.state;
   return outcome.state==="completed"||outcome.state==="failed"?"already_terminal":"safe_failure";
  }
  if(!attempt.providerTaskId)return "unsupported";
  const invocation=await durableInvocation(detail,attempt,resolveConnectionForRun);
  const runtime=runtimes.resolve(invocation.connection.adapter);
  if(!runtime)return "unsupported";
  const result=await runtime.cancel(attempt.providerTaskId,invocation);
  return typeof result==="string"?result:result.state;
 }catch(error){
  if(recordedPostgresFailureCause(error))throw error;
  return "safe_failure";
 }
}

type ManagedPrAssociation={runner_job_id:string;repository_task_id:string;repository_id:number;installation_id:number;owner:string;repository:string;base_branch:string;head_branch:string;commit_sha:string;pull_request_number:number;pull_request_url:string;draft:number;publication_created:number;state:string};
type ManagedContinuationAssociation=Pick<ManagedPrAssociation,"repository_id"|"installation_id"|"owner"|"repository"|"base_branch"|"head_branch">;
export function validateManagedContinuationAssociation(row:ManagedContinuationAssociation|undefined,context:NonNullable<WorkflowRun["managedCodeRepositoryContexts"]>[string]){if(!row||row.repository_id!==context.repositoryId||row.installation_id!==context.installationId||row.owner.toLowerCase()!==context.owner.toLowerCase()||row.repository.toLowerCase()!==context.repository.toLowerCase()||row.base_branch!==context.baseBranch||!/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(row.head_branch))throw new Error("invalid_managed_continuation");return row.head_branch}
const managedTaskId=async(runId:string,stepId:string,iteration:number)=>{const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(`${runId}:${stepId}:${iteration}`)));return[...bytes].slice(0,16).map(value=>value.toString(16).padStart(2,"0")).join("")};
export async function reconcileManagedPullRequestAssociation(database:WorkflowD1Database,detail:RunDetail,publishNodeId:string,sourceNodeId:string){const source=detail.attempts.filter(value=>value.stepId===sourceNodeId&&value.status==="succeeded").at(-1),context=source?detail.run.managedCodeRepositoryContexts?.[source.agentId]:undefined;if(!context||!source?.providerTaskId)return undefined;const row=await database.prepare("SELECT runner_job_id,repository_task_id,repository_id,installation_id,owner,repository,base_branch,head_branch,commit_sha,pull_request_number,pull_request_url,draft,publication_created,state FROM workflow_managed_pull_requests WHERE run_id=? AND step_id=?").bind(detail.run.id,publishNodeId).first<ManagedPrAssociation>();if(!row)return undefined;const expectedTask=await managedTaskId(detail.run.id,sourceNodeId,source.iteration),expectedUrl=`https://github.com/${context.owner}/${context.repository}/pull/${row.pull_request_number}`;if(row.runner_job_id!==source.providerTaskId||row.repository_task_id!==expectedTask||row.repository_id!==context.repositoryId||row.installation_id!==context.installationId||row.owner!==context.owner||row.repository!==context.repository||row.base_branch!==context.baseBranch||!/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(row.head_branch)||!/^[a-f0-9]{40}$/.test(row.commit_sha)||!Number.isSafeInteger(row.pull_request_number)||row.pull_request_number<1||row.pull_request_url!==expectedUrl||![0,1].includes(row.draft)||![0,1].includes(row.publication_created)||!['open','closed'].includes(row.state))throw new Error("invalid_managed_pr_association");return{outputText:JSON.stringify({pullRequestNumber:row.pull_request_number,pullRequestUrl:row.pull_request_url,headBranch:row.head_branch,commitSha:row.commit_sha,draft:row.draft===1,created:row.publication_created===1}),url:row.pull_request_url}}

export type WorkflowExecutionEnvironment = RunnerTransportEnvironment & {
 ADT_RUNTIME_WORKER_URL?: string;
 ADT_RUNTIME_AUTH_SECRET?: string;
 AUTH_SESSIONS_DB?:unknown;
 WORKFLOW_PROVIDER_SECRET_ENCRYPTION_KEY?:string;
};
type WorkflowNodeDependencies={
 database:WorkflowD1Database;
 runnerFetcher?:typeof fetch;
 recordCodexToolResult?:import("./agent-journal.ts").AgentJournal["finish"];
 suspendedRunMs?:number;
 vault:D1ProviderCredentialVault;
 nativeData?:Parameters<typeof executeJournaledWorkflowAgent>[0]["nativeData"];
 repositoryCredential:NonNullable<Parameters<typeof executeJournaledWorkflowAgent>[0]["repositoryCredential"]>;
 fileService?: import("../adt-runtime/src/file-service.ts").CodexFileService;
 fileImages?:(authority:RunFileAuthority)=>Promise<ProviderImage[]>;
 managedCredential?:(run:WorkflowRun,stepId:string,capability:"write"|"pull_requests")=>Promise<import("./github-app.ts").RepositoryCredential>;
};

export class GraphNodeAuthorityRejected extends Error {
 constructor(){super("invalid_graph_node")}
}

export async function executeWorkflowGraphNode(env:WorkflowExecutionEnvironment,scope:GraphNodeAuthorityScope,inputText:string,dependencies?:WorkflowNodeDependencies){const database=dependencies?.database??env.AUTH_SESSIONS_DB as unknown as WorkflowD1Database;if(!database)throw new Error("workflow_storage_unavailable");const storage=new D1WorkflowRunStorage(database),detail=await storage.getRun(scope.runId),attempt=scope.activationId?detail?.attempts.filter(value=>value.stepId===scope.nodeId&&value.graphActivationId===scope.activationId).at(-1):detail?.attempts.filter(value=>value.stepId===scope.nodeId).at(-1),node=detail?.run.executionPlan&&"planVersion" in detail.run.executionPlan?detail.run.executionPlan.nodes.find(value=>value.id===scope.nodeId):undefined;if(!detail||detail.run.engineVersion!=="2"||detail.run.workflowGeneration!==scope.workflowGeneration||!attempt||attempt.iteration!==scope.iteration||attempt.attempt!==scope.attempt||!node)throw new GraphNodeAuthorityRejected();assertRunExecutable(detail.run);assertRunExecutionPolicy(detail.run);assertFrozenAgentTeam(detail.run);if(node.blockType==="publish-github-pr"){
 const uncertainMessage="Managed pull-request publication could not be confirmed. Check the repository before taking another action.";
 const failPublication=async(failure:ReturnType<typeof managedPublicationFailure>,active:typeof attempt)=>{
  const code= failure.code==="provider_publish_ambiguous"?"provider_publish_ambiguous":
   failure.code==="permission_denied"?"permission_denied":"provider_rejected";
  const safeMessage=code==="provider_publish_ambiguous"?uncertainMessage:code==="permission_denied"?
   "Repository authority denied managed publication.":"Managed pull-request publication failed. Review the publication diagnostics.";
  await storage.failStep(scope.runId,scope.nodeId,active.iteration,active.attempt,{category:code,safeMessage,retryable:false,diagnostic:failure.diagnostic});
  await storage.recordGraphFailure(scope.runId,code,safeMessage,scope.workflowGeneration);
  return {state:"failed" as const,safeMessage};
 };
 if(attempt.status==="succeeded")return {state:"completed" as const,outputText:attempt.outputText??""};
 if(attempt.status==="failed"){
  const safeMessage=attempt.safeFailureMessage??uncertainMessage;
  if(!detail.run.failureCode)await storage.recordGraphFailure(scope.runId,attempt.failureCategory??"internal_error",safeMessage,scope.workflowGeneration);
  return {state:"failed" as const,safeMessage};
 }
 if(attempt.status==="starting"){
  const recovered=await reconcileManagedPullRequestAssociation(database,detail,scope.nodeId,node.config.sourceNodeId);
  if(recovered){
   await storage.completeStep(scope.runId,scope.nodeId,attempt.iteration,attempt.attempt,recovered.outputText,recovered.url);
   return {state:"completed" as const,outputText:recovered.outputText};
  }
  return failPublication(managedPublicationFailure(new Error("publication_outcome_unknown"),"response"),attempt);
 }
 if(attempt.status!=="pending")return {state:"cancelled" as const};
 const claim=await storage.claimGraphNode(scope.runId,scope.nodeId,inputText,scope.activationId);
 if(!claim.claimed)return {state:"pending" as const,retryAfterMs:1000};
 const active=claim.attempt;
 let result:Awaited<ReturnType<typeof publishManagedPullRequest>>;
 try{
  const sourceAttempt=detail.attempts.filter(value=>value.stepId===node.config.sourceNodeId&&value.status==="succeeded").at(-1);
  const context=sourceAttempt?detail.run.managedCodeRepositoryContexts?.[sourceAttempt.agentId]:undefined;
  if(!context)throw new Error("permission_denied");
  result=await publishManagedPullRequest({detail:await storage.getRun(scope.runId) as NonNullable<typeof detail>,
   stepId:node.config.sourceNodeId,associationStepId:scope.nodeId,title:node.config.title,body:node.config.body,draft:node.config.draft,
   access:{owner:context.owner,repo:context.repository,repositoryId:context.repositoryId,installationId:context.installationId,
    login:"workflow",githubId:0,checkedAt:Date.now(),ok:true,installationCredentialProvider:async()=>{throw new Error("unused")}},
   database,credentialProvider:dependencies?.managedCredential?capability=>dependencies.managedCredential!(detail.run,node.config.sourceNodeId,capability):undefined,
   runner:runnerTransportFromEnvironment(env),runnerFetcher:dependencies?.runnerFetcher});
 }catch(error){return failPublication(managedPublicationFailure(error,"preparation"),active)}
 const output=JSON.stringify({pullRequestNumber:result.number,pullRequestUrl:result.url,headBranch:result.branch,
  commitSha:result.commitSha,draft:result.draft,created:result.created});
 await storage.completeStep(scope.runId,scope.nodeId,active.iteration,active.attempt,output,result.url);
 return {state:"completed" as const,outputText:output};
}let sourceBranch:string|undefined;let guided:Parameters<typeof executionComposition>[3];if(node.blockType==="agent"){const agent=detail.run.agentSnapshots[node.config.agentId],continuation=(agent?.adapterOptions as {continueFrom?:{runId:string;publishNodeId:string}}|undefined)?.continueFrom,context=agent?detail.run.managedCodeRepositoryContexts?.[agent.id]:undefined;try{let currentAttempt=attempt;const conversation=(node.blockVersion===3||node.blockVersion===4||node.blockVersion===5)?node.config.conversation:undefined;if(conversation){if(continuation)throw new ConversationUnavailableError();await ensureConversationSourceBinding({detail,target:attempt,node,storage});const refreshed=await storage.getRun(scope.runId);currentAttempt=(scope.activationId?refreshed?.attempts.filter(value=>value.stepId===scope.nodeId&&value.graphActivationId===scope.activationId).at(-1):refreshed?.attempts.filter(value=>value.stepId===scope.nodeId).at(-1))??attempt;if(context){const prior=await resolvePriorManagedPublication({detail:refreshed!,attempt:currentAttempt,context,database});sourceBranch=prior?.head_branch}}else if(continuation){if(!context)throw new Error("invalid_graph_node");const prior=await resolvePriorManagedPublication({detail,attempt,context,database} as Parameters<typeof resolvePriorManagedPublication>[0]);sourceBranch=prior?.head_branch}
    const lineage=context&&database.dialect==="postgres"?await guidedLineageForRun(database,detail.run):undefined;
    if(lineage?.mode==="correction"){
      const prior=lineage.prior;
      if(sourceBranch!==prior.headBranch||continuation?.runId!==prior.priorRunId||continuation.publishNodeId!==prior.publishNodeId)throw new ConversationUnavailableError();
      guided={expectedSourceRevision:prior.reviewedHead,expectedBaseRevision:lineage.baseline,guidedConversationRef:prior.runnerJobId};
    }else if(lineage){
      if(sourceBranch||conversation||continuation)throw new ConversationUnavailableError();
      guided={expectedSourceRevision:lineage.baseline};
    }
  }catch(error){if(!(error instanceof ConversationUnavailableError)&&!(error instanceof Error&&["invalid_managed_continuation","conversation_source_incompatible"].includes(error.message)))throw error;let active=attempt;if(active.status==="pending"){const claim=await storage.claimGraphNode(scope.runId,scope.nodeId,inputText,scope.activationId);active=claim.attempt}if(active.status==="starting")await storage.failStep(scope.runId,scope.nodeId,active.iteration,active.attempt,{category:"conversation_unavailable",safeMessage:CONVERSATION_UNAVAILABLE_MESSAGE,retryable:false});await storage.recordGraphFailure(scope.runId,"conversation_unavailable",CONVERSATION_UNAVAILABLE_MESSAGE);return{state:"failed" as const,safeMessage:CONVERSATION_UNAVAILABLE_MESSAGE}}}const composition=executionComposition(env,sourceBranch,dependencies?.vault,guided,dependencies?.runnerFetcher),agent=node.blockType==="agent"?detail.run.agentSnapshots[node.config.agentId]:undefined;
const adapter=agent && detail.run.connectionSnapshots[agent.connectionKey]?.adapter;
const fileAuthority={runId:scope.runId,nodeId:scope.nodeId,generation:scope.workflowGeneration};
const attachments=agent && database.dialect==="postgres" ? await runFileInputs(database as PostgresWorkflowDatabase,scope.runId,scope.nodeId) : [];
const hasImages=attachments.some(file=>file.mode==="image");
const advanceDelegation=(child:DelegatedExecution)=>advanceDelegatedTurn(env,storage,database,child,dependencies);
try{
 inputText=appendDocumentContext(inputText||(hasImages?"Use the attached images.":""),attachments);
}catch{
 const safeMessage="The attached document context is unavailable or exceeds the Agent input limit.";
 let active=attempt;
 if(active.status==="pending")active=(await storage.claimGraphNode(scope.runId,scope.nodeId,inputText,scope.activationId)).attempt;
 if(active.status==="starting")await storage.failStep(scope.runId,scope.nodeId,active.iteration,active.attempt,{category:"configuration_invalid",safeMessage,retryable:false});
 await storage.recordGraphFailure(scope.runId,"configuration_invalid",safeMessage,scope.workflowGeneration);
 return{state:"failed" as const,safeMessage};
}
if(agent&&adapter==="codex-runner"&&(agentHasCodexIntegration(agent)||attachments.some(file=>file.mode==="original"))){
 const codexIntegration=workflowCodexIntegration({env,scope,inputText,detail,attempt,agent,attachments,storage,database,advanceDelegation,
  restrictions:node.blockType==="agent"&&(node.blockVersion===4||node.blockVersion===5)?node.config.toolRestrictions:undefined,
  vault:dependencies?.vault,nativeData:dependencies?.nativeData,repositoryCredential:dependencies?.repositoryCredential,
  fileService:dependencies?.fileService,recordToolResult:dependencies?.recordCodexToolResult,configuration:createWorkflowADTRuntimeConfiguration(composition.runtimeEnv),
  resolveConnection:composition.resolveConnectionForRun});
 return executeDurableGraphNodeTurn({runId:scope.runId,nodeId:scope.nodeId,activationId:scope.activationId,inputText,storage,
  runtimes:composition.runtimes,resolveConnection:composition.resolveConnectionForRun,suspendedRunMs:dependencies?.suspendedRunMs,codexIntegration});
}
if(agent&&(hasImages&&["anthropic-messages","ollama-chat"].includes(adapter??"")||usesJournaledAgentProgression(adapter??"",agent,node.blockVersion,hasReadOnlyExecution(detail.run))))return executeJournaledWorkflowAgent({env,scope,inputText,detail,attempt,agent,advanceDelegation,fileInputAuthority:hasImages?fileAuthority:undefined,restrictions:node.blockType==="agent"&&(node.blockVersion===4||node.blockVersion===5)?node.config.toolRestrictions:undefined,storage,database,vault:dependencies?.vault,nativeData:dependencies?.nativeData,repositoryCredential:dependencies?.repositoryCredential,configuration:createWorkflowADTRuntimeConfiguration(composition.runtimeEnv),resolveConnection:composition.resolveConnectionForRun});const repositoryId=detail.run.repositoryContext?.repositoryId,vault=dependencies?.vault??new D1ProviderCredentialVault(database as ProviderCredentialVaultDatabase,providerCredentialVaultV1KeyResolver(env.WORKFLOW_PROVIDER_SECRET_ENCRYPTION_KEY));let authorizedMcpTools:import("./workflow-adapter.ts").AuthorizedMcpTool[]|undefined;if(agent?.tools?.some(tool=>typeof tool!=="string"&&tool.type==="mcp")){if(!repositoryId)throw new Error("mcp_repository_context_missing");throw new Error("agent_tool_runtime_unsupported")}let runtimeSecurity:import("./workflow-adapter.ts").AuthorizedRuntimeSecurity|undefined;if(agent?.securityProfileId){if(!repositoryId)throw new Error("security_repository_context_missing");runtimeSecurity=await resolveFrozenSecurityProfile(repositoryId,agent,detail.run.securityProfileSnapshots,vault)}return executeDurableGraphNodeTurn({runId:scope.runId,nodeId:scope.nodeId,activationId:scope.activationId,inputText,storage,runtimes:composition.runtimes,resolveConnection:composition.resolveConnectionForRun,authorizedMcpTools,runtimeSecurity,suspendedRunMs:dependencies?.suspendedRunMs,...(hasImages?{loadImages:async()=>{
 if(!dependencies?.fileImages)throw Object.assign(new Error("file_selection_unavailable"),{category:"connection_unavailable",safeMessage:"An admitted image could not be read from object storage."});
 try{return await dependencies.fileImages(fileAuthority)}catch{throw Object.assign(new Error("file_selection_unavailable"),{category:"connection_unavailable",safeMessage:"An admitted image could not be read from object storage."})}
}}:{})})}


async function advanceDelegatedTurn(env: WorkflowExecutionEnvironment, storage: D1WorkflowRunStorage,
 database: WorkflowD1Database, child: DelegatedExecution, dependencies?: WorkflowNodeDependencies): Promise<void> {
 const detail = await storage.getRun(child.run_id);
 const attempt = detail?.attempts.find(item => item.stepId === child.node_id && item.iteration === 1 && item.attempt === 1);
 if (!detail || !attempt || detail.run.workflowGeneration !== child.generation || detail.run.cancelRequestedAt ||
   detail.run.failureCode || !["running","waiting_approval"].includes(detail.run.status) ||
   !["pending","starting","waiting_provider"].includes(attempt.status)) return;
 const {run} = detail, agent = run.agentSnapshots[child.agent_id];
 if (!agent || run.agentRevisions[agent.id] !== child.agent_revision || attempt.agentId !== agent.id ||
   attempt.connectionKey !== agent.connectionKey || database.dialect !== "postgres") throw new Error("agent_team_snapshot_invalid");
 if (!await database.prepare(`SELECT 1 FROM agent_delegations d WHERE d.invocation_id=? AND ${liveDelegationLineage("d")}`)
   .bind(child.invocation_id).first()) return;
 const plan = run.executionPlan;
 const root = plan && "planVersion" in plan ? plan.nodes.find(node => node.id === child.root_node_id) : undefined;
 if (root?.blockType !== "agent") throw new Error("agent_team_snapshot_invalid");
 const scope = {runId:run.id,nodeId:child.node_id,activationId:child.node_id,workflowGeneration:child.generation,iteration:1,attempt:1};
 const selected = child.file_refs ?? [];
 const files = selected.length ? (await runFileInputs(database as PostgresWorkflowDatabase,run.id,child.root_node_id)).filter(file =>
   selected.some(ref => ref.id === file.id && ref.versionId === file.versionId)) : [];
 const rootTools = root.blockVersion === 4 || root.blockVersion === 5 ? root.config.toolRestrictions : undefined;
 const restrictions = narrowedRunTools(run.executionOverrides?.find(override => override.nodeId === child.root_node_id)?.tools,rootTools);
 let inputText = JSON.stringify({objective:child.objective,context:child.context});
 try {
   if (files.length !== selected.length) throw new Error("file_selection_unavailable");
   inputText = appendDocumentContext(inputText,files);
 } catch {
   if (attempt.status === "pending") await storage.claimGraphNode(run.id,scope.nodeId,inputText,scope.activationId);
   await storage.failStep(run.id,scope.nodeId,1,1,{category:"configuration_invalid",safeMessage:"The admitted delegated file context is unavailable or exceeds the input limit.",retryable:false});
   return;
 }
 const composition = executionComposition(env,undefined,dependencies?.vault,undefined,dependencies?.runnerFetcher);
 const restrictedSkills = root.blockVersion === 4 || root.blockVersion === 5 ? root.config.skillRestrictions?.allowlist : undefined;
 const skillAllowlist = run.executionOverrides?.find(override => override.nodeId === child.root_node_id)?.skills?.allowlist;
 const input = {env,scope,inputText,detail,attempt,agent,delegation:child,restrictions,
   ...(files.some(file=>file.mode==="image")?{fileInputAuthority:{runId:run.id,nodeId:scope.nodeId,generation:child.generation}}:{}),
   delegatedSkillAllowlist:restrictedSkills&&skillAllowlist?restrictedSkills.filter(id=>skillAllowlist.includes(id)):restrictedSkills??skillAllowlist,
   storage,database,
   advanceDelegation:(next:DelegatedExecution)=>advanceDelegatedTurn(env,storage,database,next,dependencies),
   vault:dependencies?.vault,nativeData:dependencies?.nativeData,repositoryCredential:dependencies?.repositoryCredential,
   configuration:createWorkflowADTRuntimeConfiguration(composition.runtimeEnv),resolveConnection:composition.resolveConnectionForRun};
 if (run.connectionSnapshots[agent.connectionKey].adapter === "codex-runner") {
   const integration = workflowCodexIntegration({...input,attachments:files,fileService:dependencies?.fileService,
     recordToolResult:dependencies?.recordCodexToolResult});
   await executeDurableGraphNodeTurn({runId:run.id,nodeId:scope.nodeId,activationId:scope.activationId,inputText,storage,
     runtimes:composition.runtimes,resolveConnection:composition.resolveConnectionForRun,
     suspendedRunMs:dependencies?.suspendedRunMs,codexIntegration:integration});
 } else {
   await executeJournaledWorkflowAgent(input);
 }
}

const MAX_LANGGRAPH_RECOVERY_FAILURES=6,MAX_LANGGRAPH_TRANSPORT_TURNS=32_768;
const recoveryDelay=(failure:number)=>[1_000,2_000,5_000,10_000,30_000,30_000][Math.min(failure-1,5)];
type LangGraphRemote={validateLangGraph?(plan:LangGraphAdvanceRequest["plan"]):Promise<void>;advanceLangGraph(input:LangGraphAdvanceRequest,validation?:{validated?:boolean}):Promise<LangGraphAdvanceResult>};
async function reconcileOrchestrationRace(storage:import("./workflow-storage.ts").WorkflowRunStorage,runId:string,generation:number){const latest=await storage.getRun(runId);if(!latest)throw new Error("run_not_found");if(latest.run.workflowGeneration!==generation)return{done:true as const,status:latest.run.status};if(latest.run.status==="cancelling"||latest.run.cancelRequestedAt){if(latest.run.status==="cancelling")await storage.cancelRun(runId);return{done:true as const,status:"cancelled" as const}}if(["succeeded","failed","cancelled","rejected"].includes(latest.run.status))return{done:true as const,status:latest.run.status};return{done:false as const}}
function orchestrationDiagnostic(runtime:DurableRuntimeFailure|undefined,consecutiveFailures:number,observedAt:string,transportTurns:number,readinessAttempts:number,executionRequests:number):WorkflowOrchestrationDiagnostic{const evidence=runtime?.orchestration,transport=runtime?.transportDiagnostics,runtimeCode=runtime?.runtimeCode;let stage:WorkflowOrchestrationStage=evidence?.stage??"runtime_langgraph",code:WorkflowOrchestrationCode=evidence?.code??"execution_failed";if(!evidence&&runtime){if(runtime.category==="malformed_response"){stage="runtime_response";code="malformed_response"}else if(transport?.outcome==="timeout"||transport?.outcome==="network_error"){stage="runtime_transport";code=transport.outcome}else if(["runtime_authentication_failed","protocol_incompatible","capability_unavailable","credential_invalid"].includes(runtimeCode??"")||["authentication_failed","configuration_invalid","connection_unavailable"].includes(runtime.category)){stage="runtime_readiness";code=runtimeCode==="runtime_authentication_failed"?"authentication_failed":runtimeCode==="protocol_incompatible"?"protocol_incompatible":runtimeCode==="capability_unavailable"?"capability_unavailable":"runtime_unavailable"}}return{version:1,stage,category:runtime?.category??"internal_error",...(runtimeCode?{runtimeCode}:{}),orchestrationCode:code,...(runtime?.execution?{execution:runtime.execution}:{}),...(transport?{runtimeTransport:transport}:{}),...(evidence?.transportOutcome?{gatewayTransport:{outcome:evidence.transportOutcome,...(evidence.httpStatus?{httpStatus:evidence.httpStatus}:{})}}:{}),consecutiveFailures,recoveryRetriesAllowed:MAX_LANGGRAPH_RECOVERY_FAILURES,transportTurnCount:transportTurns,runtimeReadinessAttemptCount:readinessAttempts,runtimeExecutionRequestCount:executionRequests,externalSubrequestCount:readinessAttempts+executionRequests,observedAt}}

export async function executeLangGraphWorkflow(input:{runId:string;storage:import("./workflow-storage.ts").WorkflowRunStorage;remote?:LangGraphRemote;remoteFactory?:(observe:(kind:"readiness"|"langgraph_execution")=>void)=>LangGraphRemote;step:DurableStep;checkpointUrl:string;nodeUrl:string;checkpointAuthority:()=>Promise<string>;nodeAuthority:(scope:GraphNodeAuthorityScope)=>Promise<string>;agentWait?:()=>Promise<void>;suspendedMs?:()=>Promise<number>;approval?:{wait(result:Extract<LangGraphAdvanceResult,{state:"approval_required"}>|LangGraphAdvanceResult,generation:number):Promise<{state:"approved";requestId:string;interruptId:string}|{state:"cancelled"}>};now?:()=>number}){
 const {runId,storage,step}=input,now=input.now??Date.now;if(!input.remote&&!input.remoteFactory)throw new Error("langgraph_remote_unavailable");let failures=0,transportTurns=0,readinessAttempts=0,executionRequests=0,pendingTurns=0,resume:LangGraphAdvanceRequest["approvalResume"];
 const addCounts=(counts:DurableRuntimeRequestCounts)=>{readinessAttempts+=counts.readiness;executionRequests+=counts.langgraphExecution;transportTurns+=counts.langgraphExecution};
 const currentRun=async()=>{const current=await storage.getRun(runId);if(!current)throw new Error("run_not_found");if(current.run.engineVersion!=="2"||!current.run.executionPlan||!("planVersion" in current.run.executionPlan))throw new Error("legacy_run_read_only");return current};
 const handleFailure=async(runtime:DurableRuntimeFailure|undefined,current:Awaited<ReturnType<typeof currentRun>>,sleepName:string)=>{const reconciled=await reconcileOrchestrationRace(storage,runId,current.run.workflowGeneration);if(reconciled.done)return{terminal:true as const,status:reconciled.status};failures++;const diagnostic=orchestrationDiagnostic(runtime,failures,new Date(now()).toISOString(),transportTurns,readinessAttempts,executionRequests);if(runtime?.transportDiagnostics?.reason==="platform_subrequest_limit"){await storage.failRun(runId,"provider_unavailable","Workflow orchestration exceeded the platform external-subrequest budget.",diagnostic,current.run.workflowGeneration);return{terminal:true as const,status:"failed" as const}}if(runtime?.runtimeCode==="capability_unavailable"){await storage.failRun(runId,"connection_unavailable","ADT Runtime LangGraph capability is unavailable.",diagnostic,current.run.workflowGeneration);return{terminal:true as const,status:"failed" as const}}if(runtime&&["authentication_failed","configuration_invalid"].includes(runtime.category)){await storage.failRun(runId,runtime.category,runtime.safeMessage,diagnostic,current.run.workflowGeneration);return{terminal:true as const,status:"failed" as const}}if(failures>MAX_LANGGRAPH_RECOVERY_FAILURES){await storage.failRun(runId,"provider_unavailable","Workflow orchestration remained unavailable after bounded recovery.",diagnostic,current.run.workflowGeneration);return{terminal:true as const,status:"failed" as const}}const mutation=await storage.recordOrchestrationDiagnostics(runId,current.run.workflowGeneration,diagnostic);if(mutation!=="updated"){const changed=await reconcileOrchestrationRace(storage,runId,current.run.workflowGeneration);if(changed.done)return{terminal:true as const,status:changed.status};throw new Error("diagnostic_mutation_conflict")}await step.sleep(sleepName,recoveryDelay(failures));return{terminal:false as const}};

 // Validation attempts are independently durable. Replaying a successful attempt
 // reconstructs validation and accounting without dispatching another readiness fetch.
 for(let attempt=0;;attempt++){
  await input.agentWait?.();
  const current=await currentRun(),plan=projectExecutionPlanForRuntime(current.run.executionPlan as GenericWorkflowExecutionPlan) as LangGraphAdvanceRequest["plan"];
  if(["succeeded","failed","cancelled","rejected"].includes(current.run.status))return{runId,status:current.run.status};if(current.run.status==="cancelling"||current.run.cancelRequestedAt){await storage.cancelRun(runId);return{runId,status:"cancelled" as const}}
  if(now()-Date.parse(current.run.createdAt)-(input.suspendedMs?await input.suspendedMs():0)>MAX_WORKFLOW_RUN_MS){await storage.failRun(runId,"provider_timeout","The workflow run exceeded its time limit.");return{runId,status:"failed" as const}}
  const value=await step.do(`${runId}:langgraph:${current.run.workflowGeneration}:runtime-validation:${attempt}`,NO_PLATFORM_RETRY,async()=>{const counts:DurableRuntimeRequestCounts={readiness:0,langgraphExecution:0};try{const observe=(kind:"readiness"|"langgraph_execution")=>{if(kind==="readiness")counts.readiness++;else counts.langgraphExecution++},remote=input.remoteFactory?.(observe)??input.remote!;await remote.validateLangGraph?.(plan);return{kind:"validated" as const,requestCounts:counts}}catch(error){if(error instanceof RemoteRuntimeFailure)return durableRuntimeFailure(error,counts);throw error}}),durable=parseDurableRuntimeValidationResult(value);if(!durable){const handled=await handleFailure(undefined,current,`${runId}:langgraph:${current.run.workflowGeneration}:runtime-validation-recovery:${attempt}`);if(handled.terminal)return{runId,status:handled.status};continue}addCounts(durable.requestCounts);if(durable.kind==="validated")break;const handled=await handleFailure(durable.failure,current,`${runId}:langgraph:${current.run.workflowGeneration}:runtime-validation-recovery:${attempt}`);if(handled.terminal)return{runId,status:handled.status};
 }
 failures=0;
 for(let turn=0;turn<MAX_LANGGRAPH_TRANSPORT_TURNS;turn++){
  await input.agentWait?.();
  const current=await currentRun(),plan=projectExecutionPlanForRuntime(current.run.executionPlan as GenericWorkflowExecutionPlan) as LangGraphAdvanceRequest["plan"];
  if(["succeeded","failed","cancelled","rejected"].includes(current.run.status))return{runId,status:current.run.status};if(current.run.status==="cancelling"||current.run.cancelRequestedAt){await storage.cancelRun(runId);return{runId,status:"cancelled" as const}}
  if(now()-Date.parse(current.run.createdAt)-(input.suspendedMs?await input.suspendedMs():0)>MAX_WORKFLOW_RUN_MS){await storage.failRun(runId,"provider_timeout","The workflow run exceeded its time limit.");return{runId,status:"failed" as const}}
  let durableValue:unknown;try{durableValue=await step.do(`${runId}:langgraph:${current.run.workflowGeneration}:${turn}`,{...NO_PLATFORM_RETRY,timeout:PROVIDER_GRAPH_STEP_TIMEOUT_MS},async()=>{const counts:DurableRuntimeRequestCounts={readiness:0,langgraphExecution:0};try{const observe=(kind:"readiness"|"langgraph_execution")=>{if(kind==="readiness")counts.readiness++;else counts.langgraphExecution++},remote=input.remoteFactory?.(observe)??input.remote!,checkpointGateway={url:input.checkpointUrl,authority:await input.checkpointAuthority()},base={runId,initialInput:current.run.initialInput,plan,checkpointGateway,...(resume?{approvalResume:resume}:{})},inspection=await remote.advanceLangGraph({...base,nodeGateway:{url:input.nodeUrl}},{validated:true});if(inspection.state!=="admission_required")return{kind:"result" as const,result:inspection,requestCounts:counts};const admitted=await storage.getRun(runId);if(!admitted||admitted.run.engineVersion!=="2"||!admitted.run.executionPlan||!("planVersion" in admitted.run.executionPlan)||admitted.run.workflowGeneration!==current.run.workflowGeneration)throw new Error("invalid_graph_admission");if(!inspection.frontier?.length)throw new Error("invalid_graph_admission");const authorities=await Promise.all(inspection.frontier.map(async activation=>{const existing=admitted.attempts.filter(value=>value.stepId===activation.nodeId&&value.graphActivationId===activation.activationId).at(-1),attempt=admitted.run.failureCode?(existing??(()=>{throw new Error("invalid_graph_admission")})()):await storage.ensureGraphActivation(runId,activation.nodeId,activation.activationId);if(!["pending","starting","waiting_provider","succeeded","failed"].includes(attempt.status))throw new Error("invalid_graph_admission");const scope={runId,nodeId:activation.nodeId,activationId:activation.activationId,workflowGeneration:admitted.run.workflowGeneration,iteration:attempt.iteration,attempt:attempt.attempt},authority=await input.nodeAuthority(scope);return{nodeId:scope.nodeId,activationId:scope.activationId,workflowGeneration:scope.workflowGeneration,iteration:scope.iteration,attempt:scope.attempt,authority}}));return{kind:"result" as const,result:await remote.advanceLangGraph({...base,nodeGateway:{url:input.nodeUrl,authorities}},{validated:true}),requestCounts:counts}}catch(error){if(error instanceof RemoteRuntimeFailure)return durableRuntimeFailure(error,counts);throw error}})}catch{const handled=await handleFailure(undefined,current,`${runId}:langgraph:${current.run.workflowGeneration}:recovery:${turn}`);if(handled.terminal)return{runId,status:handled.status};continue}const durable=parseDurableLangGraphStepResult(durableValue);if(!durable){const handled=await handleFailure(undefined,current,`${runId}:langgraph:${current.run.workflowGeneration}:recovery:${turn}`);if(handled.terminal)return{runId,status:handled.status};continue}addCounts(durable.requestCounts);
  if(durable.kind==="runtime_failure"){const handled=await handleFailure(durable.failure,current,`${runId}:langgraph:${current.run.workflowGeneration}:recovery:${turn}`);if(handled.terminal)return{runId,status:handled.status};continue}const result=durable.result;
  if(failures>0){const mutation=await storage.clearOrchestrationDiagnostics(runId,current.run.workflowGeneration);if(mutation!=="updated"){const changed=await reconcileOrchestrationRace(storage,runId,current.run.workflowGeneration);if(changed.done)return{runId,status:changed.status};throw new Error("diagnostic_mutation_conflict")}failures=0}
  resume=undefined;
  if(result.state==="approval_required"){if(!input.approval||!result.nodeId||!result.activationId||!result.interruptId||result.message===undefined||result.text===undefined){await storage.failRun(runId,"internal_error","Approval state could not be persisted.");return{runId,status:"failed" as const}}const decision=await input.approval.wait(result,current.run.workflowGeneration);if(decision.state==="cancelled")return{runId,status:"cancelled" as const};resume={requestId:decision.requestId,interruptId:decision.interruptId,approved:true};continue}
  if(result.state==="completed"){const durable=await storage.getRun(runId),terminal=durable?.attempts.filter(attempt=>attempt.stepId===plan.terminalNodeId&&attempt.status==="succeeded").at(-1);if(!terminal||terminal.outputText===undefined||result.outputText!==terminal.outputText){await storage.failRun(runId,"internal_error","Workflow terminal result could not be reconciled.");return{runId,status:"failed" as const}}await storage.completeRun(runId,plan.terminalNodeId,terminal.outputText,terminal.outputExternalUrl);return{runId,status:"succeeded" as const}}
  if(result.state==="graph_failure"){await storage.failRun(runId,result.failureCode??"internal_error",result.safeMessage??"Workflow graph execution failed.");return{runId,status:"failed" as const}}if(result.state==="execution_limit"){await storage.failRun(runId,"internal_error","The workflow execution limit was reached.");return{runId,status:"failed" as const}}
  if(result.state==="failed"){
   if(await storage.finalizeGraphFailure(runId,current.run.workflowGeneration))return{runId,status:"failed" as const};
   const reconciled=await reconcileOrchestrationRace(storage,runId,current.run.workflowGeneration);
   if(reconciled.done)return{runId,status:reconciled.status};
   throw new Error("graph_failure_finalization_conflict");
  }
  if(result.state==="cancelled"){const refreshed=await storage.getRun(runId);if(refreshed?.run.status==="cancelling")await storage.cancelRun(runId);return{runId,status:"cancelled" as const}}
  if(result.state==="pending"){pendingTurns++;let remaining=Math.max(result.retryAfterMs??1_000,Math.min(45_000,3_000*2**Math.min(pendingTurns-1,4))),slice=0;while(remaining>0){const duration=Math.min(5_000,remaining);await step.sleep(`${runId}:langgraph:${current.run.workflowGeneration}:${turn}:wait:${slice++}`,duration);remaining-=duration;const changed=await reconcileOrchestrationRace(storage,runId,current.run.workflowGeneration);if(changed.done)return{runId,status:changed.status}}}else pendingTurns=0
 }
 await storage.failRun(runId,"internal_error","The workflow orchestration recovery limit was reached.");return{runId,status:"failed" as const}
}
export async function waitForApprovalWake(input:{runId:string;generation:number;result:LangGraphAdvanceResult;storage:import("./workflow-storage.ts").WorkflowRunStorage;approvals:D1WorkflowApprovalStore;waitForEvent:(name:string,type:string)=>Promise<unknown>}){
 const {runId,result,storage,approvals}=input;
 if(!result.nodeId||!result.activationId||!result.interruptId||result.message===undefined||result.text===undefined)throw new Error("approval_invalid");
 const reconcileCancellation=async()=>{const run=await storage.getRun(runId);if(!run||(!run.run.cancelRequestedAt&&run.run.status!=="cancelling"&&run.run.status!=="cancelled"))return false;if(run.run.status==="cancelling")await storage.cancelRun(runId);return true};
 if(await reconcileCancellation())return{state:"cancelled" as const};
 let approval:Awaited<ReturnType<D1WorkflowApprovalStore["require"]>>;
 try{approval=await approvals.require({runId,workflowGeneration:input.generation,nodeId:result.nodeId,activationId:result.activationId,interruptId:result.interruptId,message:result.message,reviewText:result.text})}catch(error){if(await reconcileCancellation())return{state:"cancelled" as const};throw error}
 const type=approvalEventType(approval.requestId);
 for(let occurrence=1;;occurrence++){
  const run=await storage.getRun(runId),durable=await approvals.get(approval.requestId);
  if(!run||run.run.cancelRequestedAt||run.run.status==="cancelling"||run.run.status==="cancelled"){if(run?.run.status==="cancelling")await storage.cancelRun(runId);return{state:"cancelled" as const}}
  if(!durable)throw new Error("approval_not_pending");
  if(durable.status==="approved"&&durable.consumedAt){if(run.run.status==="running")return{state:"approved" as const,requestId:durable.requestId,interruptId:durable.interruptId};throw new Error("approval_not_pending")}
  if(durable.status==="approved"){
   if(await approvals.consume(runId,durable.requestId))return{state:"approved" as const,requestId:durable.requestId,interruptId:durable.interruptId};
   const reconciled=await storage.getRun(runId);if(reconciled?.run.status==="cancelling"){await storage.cancelRun(runId);return{state:"cancelled" as const}}
   throw new Error("approval_consume_conflict");
  }
  try{await input.waitForEvent(`approval-wait-${approval.requestId}-${occurrence}`,type)}catch{/* A bounded event wait expiring renews the durable wait; D1 remains authoritative. */}
 }
}
