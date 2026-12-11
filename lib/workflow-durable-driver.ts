import { delegatedStep } from "../adt-runtime/src/agent-team-contract.ts";
import { assertWorkflowAgentOutput, frozenWorkflowNode, withAgentOutputInstructions, workflowAgentOutput } from "./workflow-agent-output.ts";
import {executionFailureEvidenceSchema} from "../adt-runtime/src/provider-execution.ts";
import { workflowOperationDiagnosticSchema,type CancellationDiagnostic,type StepFailure,type WorkflowOperationDiagnostic } from "./workflow-operation-diagnostics.ts";
import type {CancellationResult} from "./workflow-storage.ts";
import { executionSettings } from "./conversation-execution.ts";
import {assertRunExecutionPolicy} from "./workflow-execution-policy.ts";
import {providerExecutionTimeoutMs,PROVIDER_TRANSPORT_ALLOWANCE_MS} from "./provider-execution-timeouts.ts";
import {failureCategories,type AdapterInvocation,type FailureCategory} from "./workflow-adapter.ts";
import type { AgentRuntimeResolver } from "./agent-runtime.ts";
import type { ResolvedConnection } from "./workflow-connections.ts";
import type { RunDetail, StepAttempt, WorkflowRunStorage } from "./workflow-storage.ts";

export type DurableStepConfig={retries:{limit:number;delay:number|string};timeout?:number|string};
export type DurableStep={do<T>(name:string,callback:()=>Promise<T>):Promise<T>;do<T>(name:string,config:DurableStepConfig,callback:()=>Promise<T>):Promise<T>;sleep(name:string,duration:number|string):Promise<void>};
/** Side-effecting external creation/publication must explicitly opt out of platform replay. */
export const NO_PLATFORM_RETRY={retries:{limit:0,delay:0}} as const;
const transient=new Set<FailureCategory>(["rate_limited","provider_unavailable","provider_timeout"]);
const MAX_TEXT=262144,MAX_POLL_DELAY=900_000,DEFAULT_POLL=10_000,MIN_POLL=1_000,MAX_TOTAL_ATTEMPTS=10;
export const MAX_PROVIDER_POLLS=720,MAX_WORKFLOW_RUN_MS=86_400_000,MAX_PROVIDER_STEP_MS=7_200_000,GRAPH_START_UNCERTAINTY_MS=2*60_000;
/** A live synchronous invocation must outlast its provider/transport deadline before reconciliation. */
export function graphStartUncertaintyMs(detail:RunDetail,attempt:StepAttempt){
 const kind=detail.run.connectionSnapshots[attempt.connectionKey]?.adapter,options=detail.run.agentSnapshots[attempt.agentId]?.adapterOptions;
 try{const timeout=providerExecutionTimeoutMs(kind??"",options);return Math.max(GRAPH_START_UNCERTAINTY_MS,(timeout??0)+PROVIDER_TRANSPORT_ALLOWANCE_MS+20_000)}catch{return GRAPH_START_UNCERTAINTY_MS}
}
export function clampPollDelay(value:unknown){return typeof value==="number"&&Number.isFinite(value)?Math.max(MIN_POLL,Math.min(MAX_POLL_DELAY,Math.round(value))):DEFAULT_POLL;}
export function safeExternalUrl(value:string|undefined){if(!value)return undefined;try{const url=new URL(value);return url.protocol==="https:"&&!url.username&&!url.password?url.toString():undefined;}catch{return undefined;}}
function operationFailureDiagnostic(error:unknown,operation:WorkflowOperationDiagnostic["operation"],category:FailureCategory){
 const evidence=error&&typeof error==="object"?error as Record<string,unknown>:{};
 const diagnostic=workflowOperationDiagnosticSchema.safeParse(evidence.diagnostic).data;
 if(diagnostic)return {...diagnostic,operation};
 const cause=category==="connection_unavailable"?"provider_connection_unavailable":operation==="provider_cancel"?"cancellation_failed":undefined;
 const execution=executionFailureEvidenceSchema.safeParse(evidence.executionEvidence).data;
 if(!cause&&!execution)return;
 return workflowOperationDiagnosticSchema.safeParse({
  component:execution?.component??(execution?"adt_runtime":"worker"),operation,cause,execution,
  transport:evidence.transportDiagnostics,
  outcome:category==="provider_start_ambiguous"||operation==="provider_cancel"?"unconfirmed":undefined,
 }).data;
}
export const durableSafeFailure=(error:unknown,operation?:WorkflowOperationDiagnostic["operation"]):StepFailure=>{
 const category=error&&typeof error==="object"&&"category" in error&&typeof error.category==="string"?error.category:"internal_error";
 const safe=(failureCategories as readonly string[]).includes(category)?category as FailureCategory:"internal_error",diagnostics=error&&typeof error==="object"&&"transportDiagnostics" in error?error.transportDiagnostics:undefined,outcome=diagnostics&&typeof diagnostics==="object"&&"outcome" in diagnostics?diagnostics.outcome:undefined,reason=diagnostics&&typeof diagnostics==="object"&&"reason" in diagnostics?diagnostics.reason:undefined,elapsed=diagnostics&&typeof diagnostics==="object"&&"elapsedMs" in diagnostics&&typeof diagnostics.elapsedMs==="number"?diagnostics.elapsedMs:undefined,explicitRetryable=error&&typeof error==="object"&&"retryable" in error&&typeof error.retryable==="boolean"?error.retryable:undefined;
 const ambiguous=outcome==="timeout"?`The provider request timed out${elapsed!==undefined?` after ${Math.round(elapsed/1000)} seconds`:""} before ADT received a provider task ID. The provider may still have accepted the request, so ADT did not automatically submit another request.`:outcome==="network_error"?"The connection ended before ADT received a provider task ID. The provider may still have accepted the request, so ADT did not automatically submit another request.":"The provider may have accepted the request, so ADT did not automatically start a duplicate. Inspect provider activity before manually retrying if necessary.";
 const localRuntime=reason==="cross_request_io"||reason==="invalid_request_context";
 const diagnostic=operation?operationFailureDiagnostic(error,operation,safe):undefined;
 return {category:safe,...(diagnostic?{diagnostic}:{}),safeMessage:localRuntime?"ADT could not start the provider request because the Worker runtime rejected the network operation. No provider response was received.":error&&typeof error==="object"&&"safeMessage" in error&&typeof error.safeMessage==="string"?error.safeMessage:safe==="conversation_unavailable"?"The selected Codex conversation is no longer available to continue.":safe==="internal_error"?"ADT encountered an unexpected error while executing the Workflow step.":safe==="provider_start_ambiguous"?ambiguous:safe==="provider_publish_ambiguous"?"The provider may have opened the pull request. ADT will not blindly request another publication.":`The provider operation failed (${safe.replaceAll("_"," ")}).`,retryable:localRuntime||safe.startsWith("security_")?false:explicitRetryable??transient.has(safe)};
};
export async function durableInvocation(detail:RunDetail,attempt:StepAttempt,resolve:(key:string,snapshot?:import("./workflow-connections.ts").ConnectionDescriptor)=>Promise<ResolvedConnection>,authorizedMcpTools?:import("./workflow-adapter.ts").AuthorizedMcpTool[],runtimeSecurity?:import("./workflow-adapter.ts").AuthorizedRuntimeSecurity):Promise<AdapterInvocation>{
 assertRunExecutionPolicy(detail.run);
 const baseAgent=detail.run.agentSnapshots[attempt.agentId],snapshot=detail.run.connectionSnapshots[attempt.connectionKey],live=await resolve(attempt.connectionKey,snapshot);
 if(!snapshot||!live.enabled||snapshot.adapter!==live.adapter)throw Object.assign(new Error("connection unavailable"),{category:"connection_unavailable"});
 const effective=executionSettings(detail.run,attempt.stepId,baseAgent,snapshot),{agent}=effective;
 const source=attempt.conversationSource?detail.attempts.find(value=>value.runId===attempt.conversationSource!.runId&&value.stepId===attempt.conversationSource!.stepId&&value.graphActivationId===attempt.conversationSource!.activationId&&value.iteration===attempt.conversationSource!.iteration&&value.attempt===attempt.conversationSource!.attempt):undefined;if(attempt.conversationSource&&(!source||source.status!=="succeeded"||!source.providerTaskId))throw Object.assign(new Error("conversation unavailable"),{category:"conversation_unavailable",safeMessage:"The selected Codex conversation is no longer available to continue.",retryable:false});
 const outputContract=workflowAgentOutput(detail.run,attempt.stepId);
 const guidedConversationRef=(live.privateOptions as {guidedConversationRef?:string}|undefined)?.guidedConversationRef;
 const conversationRef=source?.providerTaskId??guidedConversationRef;
 return {runId:detail.run.id,stepId:attempt.stepId,iteration:attempt.iteration,attempt:attempt.attempt,providerPollCount:attempt.providerPollCount,idempotencyKey:`${detail.run.id}:${attempt.stepId}:${attempt.iteration}:${attempt.attempt}`,agentName:agent.name,masterPrompt:withAgentOutputInstructions(agent.masterPrompt,outputContract),...(outputContract?.mode==="json"?{outputSchema:outputContract.schema}:{}),inputText:attempt.inputText??"",tools:agent.tools,...(authorizedMcpTools?{authorizedMcpTools}:{}),...(runtimeSecurity?{runtimeSecurity}:{}),repositoryContext:detail.run.repositoryContext,managedCodeRepositoryContext:detail.run.managedCodeRepositoryContexts?.[attempt.agentId],connection:{...effective.connection,credential:live.credential,serverConfiguration:live.serverConfiguration,privateOptions:{...(live.privateOptions&&typeof live.privateOptions==="object"?live.privateOptions:{}),providerState:attempt.providerState,outputText:attempt.outputText}},providerOptions:agent.adapterOptions,...(conversationRef?{conversationRef}:{})};
}
export async function cancelDurableWorkflow(input: {
 detail: RunDetail;
 storage: WorkflowRunStorage;
 runtimes: AgentRuntimeResolver;
 resolveConnection: Parameters<typeof durableInvocation>[2];
 providerOnly?:boolean;
}) {
 const {detail,storage,runtimes,resolveConnection}=input;
 const active=detail.attempts.filter(item=>{
  if(item.status!=="starting"&&item.status!=="waiting_provider")return false;
  const journaledTeam=delegatedStep(item.stepId)||Boolean(detail.run.agentSnapshots[item.agentId]?.team);
  return Boolean(item.providerTaskId)||!journaledTeam||detail.run.connectionSnapshots[item.connectionKey]?.adapter==="codex-runner";
 });
 const results=await Promise.all(active.map(async item=>{
  const component=detail.run.connectionSnapshots[item.connectionKey]?.adapter==="codex-runner"?"codex_runner":"worker";
  if(!item.providerTaskId)return {state:"safe_failure" as const,diagnostic:{component,operation:"provider_cancel",
   cause:"provider_task_identity_missing",outcome:"unconfirmed"} as const};
  try{
   const invocation=await durableInvocation(detail,item,resolveConnection);
   const runtime=runtimes.resolve(invocation.connection.adapter);
   const cancellation=runtime?await runtime.cancel(item.providerTaskId,invocation):"unsupported";
   return typeof cancellation==="string"?{state:cancellation}:cancellation;
  }catch(error){
   return {state:"safe_failure" as const,diagnostic:durableSafeFailure(error,"provider_cancel").diagnostic??
    {component,operation:"provider_cancel",cause:"cancellation_failed",outcome:"unconfirmed"} as const};
  }
 }));
 const outcomes:CancellationResult[]=results.map(result=>result.state);
 const outcome=(["cancellation_pending","safe_failure","unsupported","cancelled"] as const).find(value=>outcomes.includes(value))??"already_terminal";
 const diagnostics:CancellationDiagnostic[]=results.flatMap((result,index)=>result.diagnostic?[{stepId:active[index].stepId,
  iteration:active[index].iteration,attempt:active[index].attempt,diagnostic:result.diagnostic}]:[]).slice(0,8);
 if(input.providerOnly)return outcome;
 await storage.recordCancellationResult(detail.run.id,outcome,diagnostics);
 if(outcome!=="cancellation_pending")await storage.cancelRun(detail.run.id);
 return outcome;
}
export type GraphNodeTurnResult={state:"completed"|"pending"|"failed"|"cancelled";outputText?:string;safeMessage?:string;retryAfterMs?:number};
const graphRetryDelay=(attempt:number)=>attempt===1?10_000:30_000;
async function reconcileFailedGraphRun(input:{runId:string;attempt:StepAttempt;detail:RunDetail;storage:WorkflowRunStorage;runtimes:AgentRuntimeResolver;resolveConnection:(key:string,snapshot?:import("./workflow-connections.ts").ConnectionDescriptor)=>Promise<ResolvedConnection>;now:()=>number}):Promise<GraphNodeTurnResult>{
 const {runId,storage,runtimes,resolveConnection,now}=input;let {attempt,detail}=input;const original={category:detail.run.failureCode!,safeMessage:detail.run.failureMessage!};
 const finish=async()=>{const current=(await storage.getRun(runId))!,outstanding=current.attempts.some(item=>item.providerTaskId&&["starting","waiting_provider"].includes(item.status)||item.status==="starting"&&!item.providerTaskId);if(outstanding)return{state:"pending" as const,retryAfterMs:MIN_POLL};await storage.failRun(runId,original.category,original.safeMessage);return{state:"failed" as const,safeMessage:original.safeMessage}};
 if(attempt.status==="starting"&&!attempt.providerTaskId){if(attempt.startedAt&&now()-Date.parse(attempt.startedAt)<graphStartUncertaintyMs(detail,attempt))return{state:"pending",retryAfterMs:MIN_POLL};await storage.failStep(runId,attempt.stepId,attempt.iteration,attempt.attempt,{category:"provider_start_ambiguous",safeMessage:"ADT did not receive a durable provider task identity or result. The provider may have accepted the request, so ADT did not automatically submit another request.",retryable:false});return finish()}
 if(attempt.status!=="waiting_provider"||!attempt.providerTaskId)return finish();
 let cancellation:import("./workflow-adapter.ts").AdapterCancellation="unsupported";
 let cancellationFailure:WorkflowOperationDiagnostic|undefined;
 try{
  const call=await durableInvocation(detail,attempt,resolveConnection),runtime=runtimes.resolve(call.connection.adapter);
  if(runtime)cancellation=await runtime.cancel(attempt.providerTaskId,call)??"unsupported";
 }catch(error){
  cancellationFailure=durableSafeFailure(error,"provider_cancel").diagnostic;
 }
 const cancellationState=typeof cancellation==="string"?cancellation:cancellation.state;
 const cancellationDiagnostic=typeof cancellation==="string"?cancellationFailure:cancellation.diagnostic;
 if(cancellationState==="cancelled"){
  await storage.failStep(runId,attempt.stepId,attempt.iteration,attempt.attempt,{
   category:"cancelled",safeMessage:"The admitted sibling provider task was cancelled after another graph branch failed.",
   retryable:false,diagnostic:cancellationDiagnostic,
  });
  return finish();
 }
 if(attempt.providerPollCount>=MAX_PROVIDER_POLLS||!attempt.startedAt||now()-Date.parse(attempt.startedAt)>MAX_PROVIDER_STEP_MS){
  await storage.failStep(runId,attempt.stepId,attempt.iteration,attempt.attempt,{
   category:"provider_timeout",safeMessage:"The admitted sibling provider task could not be reconciled within its polling limit.",
   retryable:false,diagnostic:cancellationDiagnostic??attempt.failureDiagnostic,
  });
  return finish();
 }
 try{
  const delay=clampPollDelay(attempt.nextPollDelayMs);
  await storage.incrementPollCount(runId,attempt.stepId,attempt.iteration,attempt.attempt,delay);
  detail=(await storage.getRun(runId))!;
  attempt=detail.attempts.find(item=>item.stepId===attempt.stepId&&item.iteration===attempt.iteration&&item.attempt===attempt.attempt)!;
  const call=await durableInvocation(detail,attempt,resolveConnection),runtime=runtimes.resolve(call.connection.adapter);
  if(!runtime)throw Object.assign(new Error("runtime unavailable"),{category:"configuration_invalid"});
  const result=await runtime.check(attempt.providerTaskId!,call);
  if(result.state==="completed"){
   if(Buffer.byteLength(result.outputText,"utf8")>MAX_TEXT)throw Object.assign(new Error("large"),{category:"output_too_large"});
   assertWorkflowAgentOutput(detail.run,attempt.stepId,result.outputText);
   await storage.completeStep(runId,attempt.stepId,attempt.iteration,attempt.attempt,result.outputText,safeExternalUrl(result.externalUrl));
   return finish();
  }
  if(result.state==="pending"){
   const next=clampPollDelay(result.pollAfterMs);
   await storage.persistProviderProgress(runId,attempt.stepId,attempt.iteration,attempt.attempt,result.providerState??attempt.providerState??"pending",
    next,result.outputText,safeExternalUrl(result.taskUrl),result.diagnostic??cancellationDiagnostic);
   return{state:"pending",retryAfterMs:next};
  }
  await storage.failStep(runId,attempt.stepId,attempt.iteration,attempt.attempt,{
   category:result.category,safeMessage:result.safeMessage,retryable:false,diagnostic:result.diagnostic??cancellationDiagnostic,
  });
  return finish();
 }catch(error){
  const failure=durableSafeFailure(error,"provider_poll");
  await storage.failStep(runId,attempt.stepId,attempt.iteration,attempt.attempt,{
   ...failure,retryable:false,diagnostic:failure.diagnostic??cancellationDiagnostic,
  });
  return finish();
 }
}
/** Executes at most one persisted provider lifecycle transition for an exact engine-v2 node. */
export async function executeDurableGraphNodeTurn(input:{runId:string;nodeId:string;activationId?:string;inputText:string;codexIntegration?:import("./workflow-codex-integration.ts").WorkflowCodexIntegration;loadImages?:()=>Promise<import("../adt-runtime/src/file-contract.ts").ProviderImage[]>;storage:WorkflowRunStorage;runtimes:AgentRuntimeResolver;resolveConnection:(key:string,snapshot?:import("./workflow-connections.ts").ConnectionDescriptor)=>Promise<ResolvedConnection>;authorizedMcpTools?:import("./workflow-adapter.ts").AuthorizedMcpTool[];runtimeSecurity?:import("./workflow-adapter.ts").AuthorizedRuntimeSecurity;suspendedRunMs?:number;now?:()=>number}):Promise<GraphNodeTurnResult>{
 const {runId,nodeId,storage,runtimes,resolveConnection}=input,now=input.now??Date.now;let detail=await storage.getRun(runId);
 if(!detail||detail.run.engineVersion!=="2")throw new Error("invalid_graph_node");
 const planNode=frozenWorkflowNode(detail.run,nodeId);
 const child=delegatedStep(nodeId);
 if(!planNode&&!child)throw new Error("invalid_graph_node");
 if(detail.run.status==="succeeded")return{state:"completed",outputText:(input.activationId?detail.attempts.filter(item=>item.stepId===nodeId&&item.graphActivationId===input.activationId&&item.status==="succeeded").at(-1):detail.attempts.filter(item=>item.stepId===nodeId&&item.status==="succeeded").at(-1))?.outputText??detail.run.finalOutput??""};
 if(detail.run.status==="cancelled"||detail.run.status==="rejected")return{state:"cancelled"};
 if(now()-Date.parse(detail.run.createdAt)-(input.suspendedRunMs??0)>MAX_WORKFLOW_RUN_MS){await storage.failRun(runId,"provider_timeout","The workflow run exceeded its time limit.");if(input.codexIntegration)await cancelDurableWorkflow({detail,storage,runtimes,resolveConnection,providerOnly:true});return{state:"failed",safeMessage:"The workflow run exceeded its time limit."}}
 let attempt=input.activationId?detail.attempts.filter(item=>item.stepId===nodeId&&item.graphActivationId===input.activationId).at(-1):detail.attempts.filter(item=>item.stepId===nodeId).at(-1);if(!attempt)throw new Error("invalid_graph_node");

 if(detail.run.status==="cancelling"||detail.run.cancelRequestedAt){
  const outcome=await cancelDurableWorkflow({detail,storage,runtimes,resolveConnection});
  return {state:outcome==="cancellation_pending"?"pending":"cancelled",retryAfterMs:outcome==="cancellation_pending"?Math.min(5000,clampPollDelay(attempt.nextPollDelayMs)):undefined};
 }
 if(detail.run.failureCode)return reconcileFailedGraphRun({runId,attempt,detail,storage,runtimes,resolveConnection,now});
 const deferFailure=async(category:FailureCategory,safeMessage:string)=>{if(child)return{state:"failed" as const,safeMessage};await storage.recordGraphFailure(runId,category,safeMessage);return executeDurableGraphNodeTurn(input)};
 if(attempt.status==="succeeded")return{state:"completed",outputText:attempt.outputText??""};
 let ownsStart=false;
 if(attempt.status==="pending"){if(Buffer.byteLength(input.inputText,"utf8")>MAX_TEXT)throw new Error("output_too_large");const claim=await storage.claimGraphNode(runId,nodeId,input.inputText,input.activationId);attempt=claim.attempt;ownsStart=claim.claimed;if(attempt.status==="cancelled")return{state:"cancelled"};if(!ownsStart&&attempt.status==="pending"){detail=(await storage.getRun(runId))!;if(detail.run.failureCode)return reconcileFailedGraphRun({runId,attempt,detail,storage,runtimes,resolveConnection,now});throw new Error("invalid_step_claim")}}
 if(attempt.status==="starting"&&!ownsStart&&input.codexIntegration){
  const invocation=await durableInvocation(detail,attempt,resolveConnection);
  const {gatewayFromConnection}=await import("./codex-runner-workflow-gateway.ts");
  const job=await gatewayFromConnection(invocation.connection).lookup(invocation.idempotencyKey).catch(()=>undefined);
  if(job){
   await storage.persistProviderTask(runId,nodeId,attempt.iteration,attempt.attempt,job.jobId,MIN_POLL);
   return {state:"pending",retryAfterMs:MIN_POLL};
  }
 }
 if(attempt.status==="starting"&&!ownsStart){if(!attempt.startedAt||now()-Date.parse(attempt.startedAt)<graphStartUncertaintyMs(detail,attempt))return{state:"pending",retryAfterMs:MIN_POLL};const failure={category:"provider_start_ambiguous" as const,safeMessage:"ADT did not receive a durable provider task identity or result. The provider may have accepted the request, so ADT did not automatically submit another request.",retryable:false};await storage.failStep(runId,nodeId,attempt.iteration,attempt.attempt,failure);return deferFailure(failure.category,failure.safeMessage)}
 if(attempt.status==="starting"&&ownsStart){try{detail=(await storage.getRun(runId))!;const conversation=planNode?.blockType==="agent"&&planNode.blockVersion!==1&&planNode.blockVersion!==2?planNode.config.conversation:undefined;if(conversation&&!attempt.conversationSource)throw Object.assign(new Error("conversation unavailable"),{category:"conversation_unavailable",safeMessage:"The selected Codex conversation is no longer available to continue.",retryable:false});if(detail.run.status==="cancelled"||detail.run.status==="rejected")return{state:"cancelled"};if(detail.run.status==="cancelling"||detail.run.cancelRequestedAt)return{state:"pending",retryAfterMs:MIN_POLL};const call=await durableInvocation(detail,attempt,resolveConnection,input.authorizedMcpTools,input.runtimeSecurity),runtime=runtimes.resolve(call.connection.adapter);if(!runtime)throw Object.assign(new Error("runtime unavailable"),{category:"configuration_invalid"});if(input.loadImages)call.images=await input.loadImages();
 call.codexIntegration=input.codexIntegration;
 const result=await runtime.start(call);if(result.transportDiagnostics)await storage.recordProviderDiagnostics(runId,nodeId,attempt.iteration,attempt.attempt,result.transportDiagnostics);if(result.state==="pending"){const delay=clampPollDelay(result.pollAfterMs);await storage.persistProviderTask(runId,nodeId,attempt.iteration,attempt.attempt,result.taskId,delay);if(result.providerState||result.outputText||result.taskUrl)await storage.persistProviderProgress(runId,nodeId,attempt.iteration,attempt.attempt,result.providerState??"pending",delay,result.outputText,safeExternalUrl(result.taskUrl));return{state:"pending",retryAfterMs:delay}}if(Buffer.byteLength(result.outputText,"utf8")>MAX_TEXT)throw Object.assign(new Error("large"),{category:"output_too_large"});assertWorkflowAgentOutput(detail.run,nodeId,result.outputText);await storage.completeStep(runId,nodeId,attempt.iteration,attempt.attempt,result.outputText,safeExternalUrl(result.externalUrl));return{state:"completed",outputText:result.outputText}}catch(error){if(error&&typeof error==="object"&&"transportDiagnostics" in error&&error.transportDiagnostics)await storage.recordProviderDiagnostics(runId,nodeId,attempt.iteration,attempt.attempt,error.transportDiagnostics as import("./workflow-adapter.ts").ProviderTransportDiagnostics);const failure=durableSafeFailure(error,"provider_start");await storage.failStep(runId,nodeId,attempt.iteration,attempt.attempt,failure);if(failure.retryable&&transient.has(failure.category))return{state:"pending",retryAfterMs:MIN_POLL};return deferFailure(failure.category,failure.safeMessage)}}
 if(attempt.status==="waiting_provider"){if(!attempt.providerTaskId)throw new Error("invalid_attempt_state");if(attempt.providerPollCount>=MAX_PROVIDER_POLLS||!attempt.startedAt||now()-Date.parse(attempt.startedAt)-(input.codexIntegration?await input.codexIntegration.suspendedMs():input.suspendedRunMs??0)>MAX_PROVIDER_STEP_MS){if(input.codexIntegration&&attempt.providerState==="codex_collection_pending"&&attempt.outputText!==undefined){
   assertWorkflowAgentOutput(detail.run,nodeId,attempt.outputText);
   await storage.persistProviderProgress(runId,nodeId,attempt.iteration,attempt.attempt,"codex_collection_recoverable",MIN_POLL);
   await storage.completeStep(runId,nodeId,attempt.iteration,attempt.attempt,attempt.outputText);
   return {state:"completed",outputText:attempt.outputText};
  }const failure={category:"provider_timeout" as const,safeMessage:"The provider step exceeded its polling limit.",retryable:false,diagnostic:attempt.failureDiagnostic};await storage.failStep(runId,nodeId,attempt.iteration,attempt.attempt,failure);
    if(input.codexIntegration)await cancelDurableWorkflow({detail:{...detail,attempts:[attempt]},storage,runtimes,resolveConnection,providerOnly:true});
    return deferFailure(failure.category,failure.safeMessage)}try{const delay=clampPollDelay(attempt.nextPollDelayMs);if(attempt.providerState!=="codex_tool_waiting")await storage.incrementPollCount(runId,nodeId,attempt.iteration,attempt.attempt,delay);detail=(await storage.getRun(runId))!;attempt=input.activationId?detail.attempts.filter(item=>item.stepId===nodeId&&item.graphActivationId===input.activationId).at(-1)!:detail.attempts.filter(item=>item.stepId===nodeId).at(-1)!;const call=await durableInvocation(detail,attempt,resolveConnection),runtime=runtimes.resolve(call.connection.adapter);if(!runtime)throw Object.assign(new Error("runtime unavailable"),{category:"configuration_invalid"});call.codexIntegration=input.codexIntegration;const result=await runtime.check(attempt.providerTaskId!,call);if(result.state==="completed"){if(Buffer.byteLength(result.outputText,"utf8")>MAX_TEXT)throw Object.assign(new Error("large"),{category:"output_too_large"});assertWorkflowAgentOutput(detail.run,nodeId,result.outputText);await storage.completeStep(runId,nodeId,attempt.iteration,attempt.attempt,result.outputText,safeExternalUrl(result.externalUrl));return{state:"completed",outputText:result.outputText}}if(result.state==="pending"){const next=clampPollDelay(result.pollAfterMs);await storage.persistProviderProgress(runId,nodeId,attempt.iteration,attempt.attempt,result.providerState??attempt.providerState??"pending",next,result.outputText,safeExternalUrl(result.taskUrl),result.diagnostic);return{state:"pending",retryAfterMs:next}}await storage.failStep(runId,nodeId,attempt.iteration,attempt.attempt,{category:result.category,safeMessage:result.safeMessage,retryable:result.retryable,diagnostic:result.diagnostic});if(result.retryable&&transient.has(result.category))return{state:"pending",retryAfterMs:MIN_POLL};return deferFailure(result.category,result.safeMessage)}catch(error){const failure=durableSafeFailure(error,"provider_poll");await storage.failStep(runId,nodeId,attempt.iteration,attempt.attempt,failure);if(failure.retryable&&transient.has(failure.category))return{state:"pending",retryAfterMs:MIN_POLL};return deferFailure(failure.category,failure.safeMessage)}}
 if(attempt.status==="failed"){const total=detail.attempts.filter(item=>item.stepId===nodeId&&(!input.activationId||item.graphActivationId===input.activationId)).length;if(!child&&attempt.retryable&&transient.has(attempt.failureCategory!)&&attempt.attempt<3&&total<MAX_TOTAL_ATTEMPTS){await storage.createAutomaticRetryAttempt(runId,nodeId,input.activationId);return{state:"pending",retryAfterMs:graphRetryDelay(attempt.attempt)}}return deferFailure(attempt.failureCategory??"internal_error",attempt.safeFailureMessage??"The workflow step failed.")}
 return{state:"pending",retryAfterMs:MIN_POLL};
}
