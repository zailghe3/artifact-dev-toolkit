import {jobFailureReasons,parseRunnerJobDiagnostic,readRunnerFailureEvidence,type JobFailureReason,type RunnerFailureCause,type RunnerFailureEvidence,type RunnerJobDiagnostic} from "../codex-runner/src/runner-failure-contract.ts";
import {readResponseJson,ResponseJsonError} from "./bounded-json.ts";
import type {ResolvedConnection} from "./workflow-connections.ts";
import type {ProviderTransportDiagnostics} from "./workflow-adapter.ts";
import {classifyTransportException,isLocalRuntimeTransportRejection} from "./safe-transport-exception.ts";
export type RunnerJob=({jobId:string;state:"queued"|"running"}|{jobId:string;state:"completed";outputText:string}
 |{jobId:string;state:"failed";reason:RunnerJobFailureReason}|{jobId:string;state:"cancelled"})&{diagnostic?:RunnerJobDiagnostic};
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
 "workflow_resources_unavailable","workflow_storage_unavailable","runner_internal_error","workspace_unavailable","access_denied","runner_unauthorized"]);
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
 private readonly configuration:{baseUrl:string;accessClientId:string;accessClientSecret:string;sharedSecret:string};private readonly injectedFetcher?:typeof fetch;private readonly timeoutMs:number;
 constructor(configuration:{baseUrl:string;accessClientId:string;accessClientSecret:string;sharedSecret:string},injectedFetcher?:typeof fetch,timeoutMs=15_000){this.configuration=configuration;this.injectedFetcher=injectedFetcher;this.timeoutMs=timeoutMs}
 private performFetch(input:string|URL,init?:RequestInit){return(this.injectedFetcher??globalThis.fetch)(input,init)}
 private headers(clientRequestId:string){return{accept:"application/json","content-type":"application/json","CF-Access-Client-Id":this.configuration.accessClientId,"CF-Access-Client-Secret":this.configuration.accessClientSecret,"X-Codex-Runner-Secret":this.configuration.sharedSecret,"X-ADT-Request-ID":clientRequestId,"X-ADT-Runner-Diagnostics":"1"}}
 private async request(path:string,init:RequestInit={},mutation=false) {
  const started=Date.now(),clientRequestId=`adt-${crypto.randomUUID()}`,signal=AbortSignal.timeout(this.timeoutMs);
  let response:Response;
  try{response=await this.performFetch(new URL(path,this.configuration.baseUrl),{...init,
   headers:{...this.headers(clientRequestId),...init.headers},signal,redirect:"manual"})}
  catch(error){
   const exception=classifyTransportException(error),local=isLocalRuntimeTransportRejection(exception.reason);
   throw new RunnerGatewayError("runner_unavailable",mutation&&!local,{clientRequestId,elapsedMs:Date.now()-started,
    outcome:signal.aborted?"timeout":"network_error",...exception});
  }
  const diagnostics:ProviderTransportDiagnostics={clientRequestId,httpStatus:response.status,elapsedMs:Date.now()-started,outcome:"response_received"};
  let value:unknown;
  try{value=await readResponseJson(response,300_000)}
  catch(error){
   const causes:Record<ResponseJsonError["causeCode"],RunnerFailureCause>={response_too_large:"runner_response_too_large",
    response_body_unreadable:"runner_response_body_unreadable",response_json_invalid:"runner_response_json_invalid"};
   const failureCause=error instanceof ResponseJsonError?causes[error.causeCode]:"runner_response_schema_invalid";
   throw new RunnerGatewayError("invalid_response",mutation,diagnostics,{origin:"runner",failureCause});
  }
  if(!response.ok){
   const raw=value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
   const wireCode=typeof raw.error==="string"&&publicErrors.has(raw.error)?raw.error:undefined;
   const requestRejected=wireCode!==undefined&&(path==="/v1/jobs"&&preAdmission[wireCode]===response.status||
    wireCode==="unauthorized"&&response.status===401||wireCode==="operation_unavailable"&&response.status===409);
   const code=wireCode==="unauthorized"?"authentication_failed":wireCode??"runner_unavailable";
   throw new RunnerGatewayError(code,mutation&&!requestRejected,diagnostics,readRunnerFailureEvidence(raw));
  }
  return {value,diagnostics};
 }
 async managedRepository(environmentKey:string):Promise<ManagedRepositoryDescriptor>{const {value,diagnostics}=await this.request(`/v1/environments/${encodeURIComponent(environmentKey)}/managed-repository`),invalid=()=>new RunnerGatewayError("invalid_response",false,diagnostics,{origin:"runner",failureCause:"runner_response_schema_invalid"});if(!value||typeof value!=="object"||Array.isArray(value))throw invalid();const v=value as Record<string,unknown>,keys=["environmentKey","managed","owner","repository","baseBranch"];if(Object.keys(v).length!==keys.length||Object.keys(v).some(k=>!keys.includes(k))||v.environmentKey!==environmentKey||v.managed!==true||![v.owner,v.repository,v.baseBranch].every(item=>typeof item==="string"&&item.length>0&&item.length<=100))throw invalid();return v as ManagedRepositoryDescriptor}
 async start(input:{idempotencyKey:string;environmentKey:string;prompt:string;model?:string;reasoningEffort?:string;conversationRef?:string;managedTask?:{taskId:string;credential:string;sourceBranch?:string;expectedSourceRevision?:string;expectedBaseRevision?:string;expectedRepository:{owner:string;repo:string;baseBranch:string}}}){
  try{
   if(input.conversationRef){
    const {value,diagnostics}=await this.request("/v1/capabilities");
    if(!value||typeof value!=="object"||Array.isArray(value)||"conversationContinuation" in value&&typeof value.conversationContinuation!=="boolean")
     throw new RunnerGatewayError("invalid_response",false,diagnostics,{origin:"runner",failureCause:"runner_response_schema_invalid"});
    if(!("conversationContinuation" in value)||value.conversationContinuation!==true)throw new RunnerGatewayError("conversation_unavailable",false,diagnostics);
   }
   const {value,diagnostics}=await this.request("/v1/jobs",{method:"POST",body:JSON.stringify(input)},true);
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
  const base={jobId:v.jobId,...(diagnostic?{diagnostic}:{})};
  const extra=Object.keys(v).filter(key=>!["jobId","state","diagnostic"].includes(key));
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
export function gatewayFromConnection(connection:ResolvedConnection){const value=connection.serverConfiguration as Record<string,unknown>|undefined;if(!value||typeof value.baseUrl!=="string"||typeof value.accessClientId!=="string"||typeof value.accessClientSecret!=="string"||typeof value.sharedSecret!=="string")throw new RunnerGatewayError("connection_unavailable");return new CodexRunnerWorkflowGateway(value as {baseUrl:string;accessClientId:string;accessClientSecret:string;sharedSecret:string})}
