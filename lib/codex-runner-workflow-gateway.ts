import { parseCodexPlan, type CodexPlan } from "../codex-runner/src/agent-plan.ts";
import { MAX_CODEX_RESOURCE_WIRE, parseCodexDelivery, parseCodexToolCall,
 type CodexResources, type CodexToolCall, type CodexToolResult } from "../codex-runner/src/agent-resources-contract.ts";
import { validateRunnerTransport, type CodexRunnerTransportConfiguration } from "./codex-runner-transport.ts";
import {jobFailureReasons,parseRunnerJobDiagnostic,readRunnerFailureEvidence,type JobFailureReason,type RunnerFailureCause,type RunnerFailureEvidence,type RunnerJobDiagnostic} from "../codex-runner/src/runner-failure-contract.ts";
import {readResponseJson,ResponseJsonError} from "./bounded-json.ts";
import type {ResolvedConnection} from "./workflow-connections.ts";
import type {ProviderTransportDiagnostics} from "./workflow-adapter.ts";
import {classifyTransportException,isLocalRuntimeTransportRejection} from "./safe-transport-exception.ts";
export type RunnerJob=({jobId:string;state:"queued"|"running"}|{jobId:string;state:"completed";outputText:string}
 |{jobId:string;state:"failed";reason:RunnerJobFailureReason}|{jobId:string;state:"cancelled"})&{diagnostic?:RunnerJobDiagnostic;resourcesPrepared?:true;plan?:CodexPlan};
export type RunnerJobFailureReason=JobFailureReason;
export type RunnerCancellation=RunnerJob|{jobId:string;state:"cancellation_pending";diagnostic?:RunnerJobDiagnostic};
export type RunnerEnvironmentDescriptor={key:string;name:string;enabled:boolean;ready:boolean;sandbox:"read-only"|"workspace-write"};
export type RunnerModelDescriptor={id:string;displayName:string;isDefault:boolean;defaultReasoningEffort:string;supportedReasoningEfforts:{reasoningEffort:string;description:string}[]};
export type CodexRunnerCatalog={environments:RunnerEnvironmentDescriptor[];models:RunnerModelDescriptor[]};
export type ManagedRepositoryDescriptor={environmentKey:string;managed:true;owner:string;repository:string;baseBranch:string};
const JOB_ID=/^[a-f0-9]{48}$/,MAX_OUTPUT=262_144,FAILURES=new Set<RunnerJobFailureReason>(jobFailureReasons);
const digest=async(value:string)=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value)))].map(v=>v.toString(16).padStart(2,"0")).join("");
const preAdmission:Record<string,number>={unauthorized:401,runner_busy:409,idempotency_conflict:409,invalid_request:400,
 unknown_environment:400,environment_disabled:409,environment_not_ready:409,configuration_unavailable:503,
 managed_task_required:409,conversation_unavailable:409,emergency_stopped:503,request_too_large:413};
const publicErrors=new Set([...Object.keys(preAdmission),"not_found","managed_task_not_found","operation_unavailable",
 "repository_state_invalid","repository_state_unavailable","repository_revision_changed","repository_identity_mismatch","repository_push_uncertain",
 "repository_push_failed","repository_publish_result_unknown","repository_operation_timeout","repository_operation_failed",
 "managed_repository_identity_mismatch","managed_environment_unavailable","managed_task_sealed","workspace_outside_root","managed_root_not_empty","managed_repository_unavailable","repository_manager_unavailable","repository_manager_invalid_response",
 "tool_call_unavailable","workflow_resources_unavailable","workflow_storage_unavailable","runner_internal_error","workspace_unavailable","access_denied","runner_unauthorized"]);
export class RunnerGatewayError extends Error {
 readonly code:string;
 readonly ambiguous:boolean;
 readonly transportDiagnostics?:ProviderTransportDiagnostics;
 readonly evidence:RunnerFailureEvidence;
 constructor(code:string,ambiguous=false,transportDiagnostics?:ProviderTransportDiagnostics,evidence:RunnerFailureEvidence={}){
  super(code);this.code=code;this.ambiguous=ambiguous;this.transportDiagnostics=transportDiagnostics;this.evidence=evidence;
 }
}
export class CodexRunnerWorkflowGateway{
 private readonly transport: ReturnType<typeof validateRunnerTransport> | undefined;
 private readonly injectedFetcher?: typeof fetch;
 private readonly timeoutMs: number;
 constructor(configuration: CodexRunnerTransportConfiguration, injectedFetcher?: typeof fetch, timeoutMs = 15_000) {
  this.injectedFetcher = injectedFetcher;
  this.timeoutMs = timeoutMs;
  try { this.transport = validateRunnerTransport(configuration); }
  catch { this.transport = undefined; }
 }
 private async request(path:string,init:RequestInit={},mutation=false) {
  if (!this.transport) throw new RunnerGatewayError("connection_unavailable");
  const acknowledgement=path.endsWith("/deliverables")&&init.method==="POST";
  const transfer=path.endsWith("/resources")||path.endsWith("/deliverables")&&!acknowledgement;
  const started=Date.now(),clientRequestId=`adt-${crypto.randomUUID()}`;
  const signal=AbortSignal.timeout(transfer?90_000:acknowledgement?Math.min(this.timeoutMs,12_000):this.timeoutMs);
  let response:Response;
  try{response=await (this.injectedFetcher??globalThis.fetch)(new URL(path,this.transport.endpoint),{...init,
   headers:{...this.transport.headers,"X-ADT-Request-ID":clientRequestId},signal,redirect:"manual"})}
  catch(error){
   const exception=classifyTransportException(error),local=isLocalRuntimeTransportRejection(exception.reason);
   throw new RunnerGatewayError("runner_unavailable",mutation&&!local,{clientRequestId,elapsedMs:Date.now()-started,
    outcome:signal.aborted?"timeout":"network_error",...exception});
  }
  const diagnostics:ProviderTransportDiagnostics={clientRequestId,httpStatus:response.status,elapsedMs:Date.now()-started,outcome:"response_received"};
  if (response.status >= 300 && response.status < 400) {
   void response.body?.cancel().catch(() => undefined);
   throw new RunnerGatewayError("invalid_response", mutation, diagnostics);
  }
  let value:unknown;
  try{value=await readResponseJson(response,path.endsWith("/deliverables")&&!acknowledgement?MAX_CODEX_RESOURCE_WIRE:300_000)}
  catch(error){
   const causes:Record<ResponseJsonError["causeCode"],RunnerFailureCause>={response_too_large:"runner_response_too_large",
    response_body_unreadable:"runner_response_body_unreadable",response_json_invalid:"runner_response_json_invalid"};
   const failureCause=error instanceof ResponseJsonError?causes[error.causeCode]:"runner_response_schema_invalid";
   throw new RunnerGatewayError("invalid_response",mutation,diagnostics,{origin:"runner",failureCause});
  }
  if(!response.ok){
   const raw=value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
   const wireCode=typeof raw.error==="string"&&publicErrors.has(raw.error)?raw.error:undefined;
   const requestRejected=wireCode!==undefined&&((path==="/v1/jobs"||path==="/v1/jobs/resources")&&preAdmission[wireCode]===response.status||
    wireCode==="unauthorized"&&response.status===401||wireCode==="operation_unavailable"&&response.status===409);
   const code=wireCode==="unauthorized"?"authentication_failed":wireCode??"runner_unavailable";
   throw new RunnerGatewayError(code,mutation&&!requestRejected,diagnostics,readRunnerFailureEvidence(raw));
  }
  return {value,diagnostics};
 }
 async managedRepository(environmentKey:string):Promise<ManagedRepositoryDescriptor>{const {value,diagnostics}=await this.request(`/v1/environments/${encodeURIComponent(environmentKey)}/managed-repository`),invalid=()=>new RunnerGatewayError("invalid_response",false,diagnostics,{origin:"runner",failureCause:"runner_response_schema_invalid"});if(!value||typeof value!=="object"||Array.isArray(value))throw invalid();const v=value as Record<string,unknown>,keys=["environmentKey","managed","owner","repository","baseBranch"];if(Object.keys(v).length!==keys.length||Object.keys(v).some(k=>!keys.includes(k))||v.environmentKey!==environmentKey||v.managed!==true||![v.owner,v.repository,v.baseBranch].every(item=>typeof item==="string"&&item.length>0&&item.length<=100))throw invalid();return v as ManagedRepositoryDescriptor}
 async start(input:{idempotencyKey:string;environmentKey:string;prompt:string;model?:string;reasoningEffort?:string;conversationRef?:string;resources?:CodexResources;managedTask?:{taskId:string;credential:string;sourceBranch?:string;expectedSourceRevision?:string;expectedBaseRevision?:string;expectedRepository:{owner:string;repo:string;baseBranch:string}}}){
  try{
   if(input.resources){
    if(input.conversationRef)throw new RunnerGatewayError("conversation_unavailable");
    const {value}=await this.request("/v1/resource-capabilities").catch(error=>{
     if(error instanceof RunnerGatewayError&&error.code==="not_found")throw new RunnerGatewayError("operation_unavailable");
     throw error;
    });
    if(!value||typeof value!=="object"||!("version" in value)||value.version!==input.resources.version||
      input.resources.tools.length&&(!("approvalBudget" in value)||value.approvalBudget!==true)||
      input.resources.planReporting&&(!("planReporting" in value)||value.planReporting!==true)||
      input.resources.deliverables&&(!("deliveryAcknowledgement" in value)||value.deliveryAcknowledgement!==true))
      throw new RunnerGatewayError("operation_unavailable");
   }
   if(input.conversationRef){
    const {value,diagnostics}=await this.request("/v1/capabilities");
    if(!value||typeof value!=="object"||Array.isArray(value)||"conversationContinuation" in value&&typeof value.conversationContinuation!=="boolean")
     throw new RunnerGatewayError("invalid_response",false,diagnostics,{origin:"runner",failureCause:"runner_response_schema_invalid"});
    if(!("conversationContinuation" in value)||value.conversationContinuation!==true)throw new RunnerGatewayError("conversation_unavailable",false,diagnostics);
   }
   const {value,diagnostics}=await this.request(input.resources?"/v1/jobs/resources":"/v1/jobs",{method:"POST",body:JSON.stringify(input)},true);
   try{return this.job(value,undefined,false,diagnostics)}catch{
    throw new RunnerGatewayError("invalid_response",true,diagnostics,{origin:"runner",failureCause:"runner_response_schema_invalid"});
   }
  }catch(error){
   if(!(error instanceof RunnerGatewayError)||!error.ambiguous)throw error;
   let evidence=error.evidence;
   try{
    const found=await this.lookup(input.idempotencyKey);
    if(found)return found;
   }catch(reconciliation){
    const reconciliationCause=reconciliation instanceof RunnerGatewayError?reconciliation.evidence.failureCause:undefined;
    evidence={...evidence,secondaryCause:evidence.secondaryCause??reconciliationCause??"job_reconciliation_failed"};
   }
   throw new RunnerGatewayError("provider_start_ambiguous",true,error.transportDiagnostics,evidence);
  }
 }
 async publish(input:{environmentKey:string;taskId:string;credential:string;message:string;expectedRepository:{owner:string;repo:string;baseBranch:string}}){
  try{return (await this.request("/v1/repositories/publish",{method:"POST",body:JSON.stringify(input)},true)).value}
  catch(error){
   if(error instanceof RunnerGatewayError){
    const status=error.transportDiagnostics?.httpStatus;
    if(status===401||status===403)throw new RunnerGatewayError(status===401?"runner_unauthorized":"access_denied",error.ambiguous,error.transportDiagnostics,error.evidence);
   }
   throw error;
  }
 }
 async lookup(key:string){try{const {value,diagnostics}=await this.request(`/v1/jobs/by-idempotency/${await digest(key)}`);return this.job(value,undefined,false,diagnostics)}catch(error){if(error instanceof RunnerGatewayError&&error.code==="not_found")return undefined;throw error}}
 async get(id:string){
  if(!JOB_ID.test(id))throw new RunnerGatewayError("invalid_response",false,undefined,{origin:"runner",failureCause:"runner_response_schema_invalid"});
  const {value,diagnostics}=await this.request(`/v1/jobs/${id}`);
  return this.job(value,id,false,diagnostics);
 }
 async toolCall(id:string){
  if(!JOB_ID.test(id))throw new RunnerGatewayError("invalid_response");
  const {value}=await this.request(`/v1/jobs/${id}/tool`);
  if(!value||typeof value!=="object"||!("jobId" in value)||value.jobId!==id||!("call" in value))
   throw new RunnerGatewayError("invalid_response");
  return value.call===null?null:parseCodexToolCall(value.call);
 }
 async toolApprovalWait(id:string,call:CodexToolCall,until:number|null){
  if(!JOB_ID.test(id))throw new RunnerGatewayError("invalid_response");
  const {threadId,turnId,callId}=call;
  const {value}=await this.request(`/v1/jobs/${id}/approval-wait`,{method:"POST",body:JSON.stringify({threadId,turnId,callId,until})});
  if(!value||typeof value!=="object"||!("jobId" in value)||value.jobId!==id)throw new RunnerGatewayError("invalid_response");
 }
 async toolResult(id:string,result:CodexToolResult){
  if(!JOB_ID.test(id))throw new RunnerGatewayError("invalid_response");
  const {value}=await this.request(`/v1/jobs/${id}/tool`,{method:"POST",body:JSON.stringify(result)});
  if(!value||typeof value!=="object"||!("jobId" in value)||value.jobId!==id)throw new RunnerGatewayError("invalid_response");
 }
 async acknowledgeDelivery(id:string,digest:string){
  if(!JOB_ID.test(id)||!/^[a-f0-9]{64}$/.test(digest))throw new RunnerGatewayError("invalid_response");
  const {value}=await this.request(`/v1/jobs/${id}/deliverables`,{method:"POST",body:JSON.stringify({digest})},true);
  if(!value||typeof value!=="object"||!("jobId" in value)||value.jobId!==id)throw new RunnerGatewayError("invalid_response");
 }
 async delivery(id:string){
  if(!JOB_ID.test(id))throw new RunnerGatewayError("invalid_response");
  const {value}=await this.request(`/v1/jobs/${id}/deliverables`);
  if(!value||typeof value!=="object"||!("jobId" in value)||value.jobId!==id||!("delivery" in value))
   throw new RunnerGatewayError("invalid_response");
  return parseCodexDelivery(value.delivery);
 }
 async cancel(id:string):Promise<RunnerCancellation> {
  if(!JOB_ID.test(id))throw new RunnerGatewayError("invalid_response");
  const {value,diagnostics}=await this.request(`/v1/jobs/${id}/cancel`,{method:"POST"},true);
  try{return this.job(value,id,true,diagnostics)}catch{
   throw new RunnerGatewayError("invalid_response",true,diagnostics,{origin:"runner",failureCause:"runner_response_schema_invalid"});
  }
 }
 private job(value:unknown,id:string|undefined,allowCancellation:false,diagnostics:ProviderTransportDiagnostics):RunnerJob;
 private job(value:unknown,id:string,allowCancellation:true,diagnostics:ProviderTransportDiagnostics):RunnerCancellation;
 private job(value:unknown,id:string|undefined,allowCancellation:boolean,diagnostics:ProviderTransportDiagnostics):RunnerCancellation {
  const invalid=()=>new RunnerGatewayError("invalid_response",false,diagnostics,{origin:"runner",failureCause:"runner_response_schema_invalid"});
  if(!value||typeof value!=="object"||Array.isArray(value))throw invalid();
  const v=value as Record<string,unknown>;
  if(typeof v.jobId!=="string"||!JOB_ID.test(v.jobId)||id!==undefined&&v.jobId!==id)throw invalid();
  const diagnostic=parseRunnerJobDiagnostic(v.diagnostic);
  if(v.diagnostic!==undefined&&!diagnostic)throw invalid();
  if(v.resourcesPrepared!==undefined&&v.resourcesPrepared!==true)throw invalid();
  const plan=parseCodexPlan(v.plan);
  if(v.plan!==undefined&&!plan)throw invalid();
  const base={jobId:v.jobId,...(plan?{plan}:{}),...(v.resourcesPrepared?{resourcesPrepared:true as const}:{}),...(diagnostic?{diagnostic}:{})};
  const extra=Object.keys(v).filter(key=>!["jobId","state","diagnostic","resourcesPrepared","plan"].includes(key));
  if(v.state==="failed"&&extra.length===1&&extra[0]==="reason"&&FAILURES.has(v.reason as RunnerJobFailureReason))
   return {...base,state:v.state,reason:v.reason as RunnerJobFailureReason};
  if(v.state==="completed"&&extra.length===1&&extra[0]==="outputText"&&typeof v.outputText==="string"&&new TextEncoder().encode(v.outputText).length<=MAX_OUTPUT)
   return {...base,state:v.state,outputText:v.outputText};
  if(!extra.length){
   if(v.state==="queued"||v.state==="running"||v.state==="cancelled")return {...base,state:v.state};
   if(allowCancellation&&v.state==="cancellation_pending")return {...base,state:v.state};
  }
  throw invalid();
 }

}
export function gatewayFromConnection(connection: ResolvedConnection) {
 const configuration = connection.serverConfiguration as (CodexRunnerTransportConfiguration & {fetcher?: typeof fetch}) | undefined;
 if (!configuration) throw new RunnerGatewayError("connection_unavailable");
 return new CodexRunnerWorkflowGateway(configuration, configuration.fetcher);
}
