import type {WorkflowOperationDiagnostic} from "./workflow-operation-diagnostics.ts";
import type {AdapterInvocation,AgentProviderAdapter,FailureCategory} from "./workflow-adapter.ts";
import {codexRunnerOptionsSchema} from "./workflow-adapter.ts";
import type {ConnectionDescriptor} from "./workflow-connections.ts";
import {gatewayFromConnection,RunnerGatewayError,type RunnerJob,type RunnerJobFailureReason} from "./codex-runner-workflow-gateway.ts";
import {createGitHubAppJwt,mintInstallationToken} from "./github-app.ts";
import {getGitHubAppIdentityConfig} from "./repository-authorization.ts";
type ClassifiedFailure=Error&{category:FailureCategory;safeMessage?:string;retryable?:boolean;transportDiagnostics?:import("./workflow-adapter.ts").ProviderTransportDiagnostics;diagnostic?:WorkflowOperationDiagnostic};
const failure=(category:FailureCategory,safeMessage?:string,transportDiagnostics?:import("./workflow-adapter.ts").ProviderTransportDiagnostics,retryable?:boolean,diagnostic?:WorkflowOperationDiagnostic):ClassifiedFailure=>
 Object.assign(new Error(category),{category,safeMessage,transportDiagnostics,retryable,diagnostic});
const terminal:Record<RunnerJobFailureReason,{category:FailureCategory;message:string}>={
 authentication_failed:{category:"authentication_failed",message:"Codex authentication is unavailable."},
 repository_revision_changed:{category:"provider_rejected",message:"The managed repository branch changed after approval. Recheck the pull request head and approved baseline before launching again."},
 repository_preparation_failed:{category:"provider_rejected",message:"The managed repository workspace could not be prepared safely."},
 runner_restarted:{category:"provider_rejected",message:"The Runner restarted while the Codex job was active. Inspect the persistent workspace before retrying manually."},
 thread_start_failed:{category:"provider_rejected",message:"Codex could not start a thread in the configured environment."},
 turn_start_ambiguous:{category:"provider_start_ambiguous",message:"Codex may have started external work, but the Runner could not confirm its outcome. Inspect the workspace and GitHub before retrying manually."},
 turn_start_failed:{category:"provider_rejected",message:"Codex created the thread but could not start the turn."},
 turn_failed:{category:"provider_rejected",message:"The Codex turn failed before producing a usable final response."},
 interaction_required:{category:"provider_rejected",message:"Codex requested an interaction or approval that the unattended Runner does not permit."},
 output_too_large:{category:"output_too_large",message:"The provider output exceeded the allowed size."},
 conversation_unavailable:{category:"conversation_unavailable",message:"The selected Codex conversation is no longer available to continue."},
 timeout:{category:"provider_timeout",message:"The Codex job timed out. Inspect the persistent workspace before retrying manually."},
 internal_error:{category:"provider_rejected",message:"The Codex job failed because of an internal Runner error."}
};
export class CodexRunnerAdapter implements AgentProviderAdapter{
 readonly kind="codex-runner";
 async validateConnection(value:ConnectionDescriptor){return value.adapter===this.kind&&value.enabled?{ok:true as const}:{ok:false as const,safeMessage:"The Codex Runner connection is unavailable."}}
 private gateway(invocation:AdapterInvocation){if(!invocation.connection.enabled||invocation.connection.adapter!==this.kind)throw failure("connection_unavailable");return gatewayFromConnection(invocation.connection)}
 private result(job:RunnerJob):Awaited<ReturnType<AgentProviderAdapter["check"]>>{
  if(job.state==="queued"||job.state==="running")return {state:"pending",pollAfterMs:3000,providerState:job.resourcesPrepared?"codex_resources_prepared":job.state};
  if(job.state==="completed")return {state:"completed",outputText:job.outputText};
  const diagnostic:WorkflowOperationDiagnostic|undefined=job.diagnostic?
   {component:"codex_runner",operation:"provider_poll",runner:job.diagnostic}:undefined;
  if(job.state==="cancelled")return {state:"failed",category:"cancelled",retryable:false,safeMessage:"The Codex job was cancelled.",diagnostic};
  const mapped=job.state==="failed"?terminal[job.reason]:terminal.internal_error;
  return {state:"failed",category:mapped.category,retryable:false,safeMessage:mapped.message,diagnostic};
 }
 async start(invocation:AdapterInvocation){const parsed=codexRunnerOptionsSchema.parse(invocation.providerOptions),managedGit=parsed.managedGit,options={...parsed};delete options.managedGit;delete options.continueFrom;delete options.collectDeliverables;const prompt=`${invocation.masterPrompt}\n\nTask:\n\n${invocation.inputText}`;try{let managedTask:{taskId:string;credential:string;sourceBranch?:string;expectedSourceRevision?:string;expectedBaseRevision?:string;expectedRepository:{owner:string;repo:string;baseBranch:string}}|undefined;const context=invocation.managedCodeRepositoryContext;if(managedGit){if(!context||context.environmentKey!==parsed.environmentKey)throw failure("permission_denied","The workflow has no authorised managed code repository context.");const config=getGitHubAppIdentityConfig();const appJwt=await createGitHubAppJwt(config.appId,config.privateKey),credential=await mintInstallationToken(context.installationId,context.repositoryId,appJwt,"read"),pins=invocation.connection.privateOptions as {sourceBranch?:string;expectedSourceRevision?:string;expectedBaseRevision?:string}|undefined,bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(`${invocation.runId}:${invocation.stepId}:${invocation.iteration}`))),taskId=[...bytes].slice(0,16).map(v=>v.toString(16).padStart(2,"0")).join("");managedTask={taskId,credential:credential.token,...(pins?.sourceBranch?{sourceBranch:pins.sourceBranch}:{}),...(pins?.expectedSourceRevision?{expectedSourceRevision:pins.expectedSourceRevision}:{}),...(pins?.expectedBaseRevision?{expectedBaseRevision:pins.expectedBaseRevision}:{}),expectedRepository:{owner:context.owner,repo:context.repository,baseBranch:context.baseBranch}}}if(invocation.codexIntegration&&invocation.conversationRef)throw failure("conversation_unavailable","ADT resources and governed tools require a fresh Codex execution.",undefined,false);
 const resources=await invocation.codexIntegration?.prepare();
 const job=await this.gateway(invocation).start({...(resources?{resources}:{}),idempotencyKey:invocation.idempotencyKey,prompt,...options,...(invocation.conversationRef?{conversationRef:invocation.conversationRef}:{}),...(managedTask?{managedTask}:{})});if(job.state==="queued"||job.state==="running")return{state:"pending" as const,taskId:job.jobId,pollAfterMs:3000};if(job.state==="completed")return resources?{state:"pending" as const,taskId:job.jobId,pollAfterMs:1000}:{state:"completed" as const,outputText:job.outputText};const result=this.result(job);if(result.state==="failed")throw failure(result.category,result.safeMessage,undefined,false,result.diagnostic)}catch(error){throw this.map(error)}throw failure("internal_error")}
 async check(taskId:string,invocation:AdapterInvocation):ReturnType<AgentProviderAdapter["check"]>{
  try{
   const gateway=this.gateway(invocation),job=await gateway.get(taskId),integration=invocation.codexIntegration;
   if(integration) {
    const result=await integration.observe(gateway,job);
    if(result)return result;
   }
   return this.result(job);
  }catch(error){
   if(error instanceof RunnerGatewayError&&["runner_unavailable","invalid_response"].includes(error.code)){
    return {state:"pending",pollAfterMs:5000,providerState:"runner_status_temporarily_unavailable",
     diagnostic:{...this.requestDiagnostic(error,"provider_poll"),outcome:"unconfirmed"}};
   }
   throw this.map(error,"provider_poll");
  }
 }
 async cancel(taskId:string,invocation:AdapterInvocation):ReturnType<NonNullable<AgentProviderAdapter["cancel"]>>{
  let value;
  try{value=await this.gateway(invocation).cancel(taskId)}catch(error){throw this.map(error,"provider_cancel")}
  const state=value.state==="cancellation_pending"||value.state==="cancelled"?value.state:
   value.state==="completed"||value.state==="failed"?"already_terminal":undefined;
  if(!state)throw failure("malformed_response");
  return value.diagnostic?{state,diagnostic:{component:"codex_runner",operation:"provider_cancel",runner:value.diagnostic}}:state;
 }
 private requestDiagnostic(error:RunnerGatewayError,operation:WorkflowOperationDiagnostic["operation"]):WorkflowOperationDiagnostic{
  const transport=error.transportDiagnostics;
  return {component:"codex_runner",operation,transport,
   stage:transport?.outcome==="response_received"||error.code==="invalid_response"?"response":transport?"dispatch":undefined,
   runnerRequest:Object.keys(error.evidence).length?error.evidence:undefined,
   outcome:error.ambiguous?"unconfirmed":undefined};
 }
 private map(error:unknown,operation:WorkflowOperationDiagnostic["operation"]="provider_start"):ClassifiedFailure {
  if(error&&typeof error==="object"&&"category" in error)return error as ClassifiedFailure;
  if(!(error instanceof RunnerGatewayError))return failure("internal_error");
  const diagnostic=this.requestDiagnostic(error,operation);
  const classified=(category:FailureCategory,safeMessage?:string,retryable?:boolean)=>
   failure(category,safeMessage,error.transportDiagnostics,retryable,diagnostic);
  if(error.code==="conversation_unavailable")return classified("conversation_unavailable","The selected Codex conversation is no longer available to continue.",false);
  if(error.code==="operation_unavailable")return classified("connection_unavailable","This execution requires a compatible split Codex Runner with ADT resources and governed tools.",false);
  if(error.code==="connection_unavailable")return classified("connection_unavailable",undefined,false);
  if(error.code==="authentication_failed")return classified("authentication_failed");
  if(error.code==="provider_start_ambiguous")return classified("provider_start_ambiguous",undefined,false);
  if(["runner_busy","runner_unavailable"].includes(error.code)){
   const local=error.transportDiagnostics?.reason==="cross_request_io"||error.transportDiagnostics?.reason==="invalid_request_context";
   return classified("provider_unavailable",undefined,local?false:undefined);
  }
  if(["unknown_environment","environment_disabled","environment_not_ready","unknown_model","unsupported_reasoning_effort"].includes(error.code))
   return classified("configuration_invalid");
  if(error.code==="invalid_response")return classified("malformed_response");
  return classified("internal_error");
 }
}
