import "server-only";
import {readResponseJson,ResponseJsonError} from "./bounded-json.ts";
import { classifyTransportException } from "./safe-transport-exception.ts";
import { jobFailureReasons, parseRunnerJobDiagnostic, readRunnerFailureEvidence, type JobFailureReason, type RunnerFailureEvidence, type RunnerJobDiagnostic } from "../codex-runner/src/runner-failure-contract.ts";
import {EXPECTED_RUNNER_RELEASE} from "./codex-runner-release";
import {
 runnerControlStatusSchema,runnerSqliteBackupReceiptSchema,runnerSqliteBackupSelectionSchema,runnerSqliteRestoreReceiptSchema,
 runnerSqliteStorageSchema,type RunnerControlStatus,type RunnerSqliteStorage,
} from "./codex-runner-operational-contract.ts";
export type {RunnerControlStatus,RunnerSqliteBackup,RunnerSqliteStorage} from "./codex-runner-operational-contract.ts";

export type RunnerErrorCategory="configuration_missing"|"runner_unavailable"|"access_denied"|"runner_unauthorized"|"runner_update_required"|"invalid_response";
export type RunnerTransportReason="timeout"|"fetch_error"|"dns_failure"|"connection_refused"|"tls_failure"|"network_connection_lost"|"aborted";
export type RunnerOperationError="backup_inventory_unavailable"|"workflow_resources_unavailable"|"app_server_unavailable"|"device_auth_start_failed"|"codex_logout_failed"|"codex_auth_unavailable"|"runner_busy"|"environment_not_ready"|"repository_manager_unavailable"|"workspace_unavailable"|"backup_not_found"|"invalid_backup"|"sqlite_backup_failed"|"sqlite_backup_insufficient_space"|"app_server_shutdown_unconfirmed"|"restore_failed_rolled_back"|"restore_rollback_failed"|"sqlite_restore_cleanup_failed"|"storage_operation_result_unknown"|"sqlite_home_not_configured"|"unsafe_resume"|"emergency_stopped"|"control_state_untrusted"|"control_state_write_failed";
export type DeviceAuthFailureReason="chatgpt_login_disabled"|"device_auth_not_enabled"|"device_auth_upstream_forbidden"|"device_auth_rate_limited"|"device_auth_upstream_unavailable"|"device_auth_upstream_rejected"|"device_auth_transport_error"|"device_auth_ca_configuration"|"device_auth_http_client_configuration"|"device_auth_internal"|"device_auth_unknown";
export type RunnerFailureDetails=RunnerFailureEvidence&{deviceAuthReason?:DeviceAuthFailureReason};
export class CodexRunnerError extends Error{readonly category:RunnerErrorCategory;readonly transport?:RunnerTransportReason;readonly runnerCode?:RunnerOperationError;readonly details:RunnerFailureDetails;constructor(category:RunnerErrorCategory,transport?:RunnerTransportReason,runnerCode?:RunnerOperationError,details:RunnerFailureDetails={}){super(category);this.category=category;this.transport=transport;this.runnerCode=runnerCode;this.details=details}}
export interface CodexRunnerConfiguration{baseUrl:string;accessClientId:string;accessClientSecret:string;sharedSecret:string;production:boolean;timeoutMs?:number}
interface RunnerCapabilitiesBase{protocolVersion:number;runnerVersion:string;codexAvailable:boolean;deviceAuth:boolean;jobExecution:boolean;conversationContinuation?:boolean}
export interface LegacyRunnerCapabilities extends RunnerCapabilitiesBase{releaseMetadata:"legacy"}
export interface CurrentRunnerCapabilities extends RunnerCapabilitiesBase{releaseMetadata:"current";runnerRevision:number;codexVersion:string}
export type RunnerCapabilities=LegacyRunnerCapabilities|CurrentRunnerCapabilities;
export interface RunnerAuthStatus{connected:boolean;authMode?:string;planType?:string}
export interface RunnerEnvironmentDescriptor{key:string;name:string;enabled:boolean;ready:boolean;sandbox:"read-only"|"workspace-write";managedRepository?:boolean;readinessFailure?:RunnerFailureEvidence}
export interface RunnerManagedRepositoryDescriptor{environmentKey:string;managed:true;owner:string;repository:string;baseBranch:string}
export interface RunnerWorkspaceDiagnostics{environmentKey:string;filesystemReady:boolean;gitAvailable:boolean;gitRepository:boolean;headCommit:string|null;dirty:boolean|null}
export type RunnerSandboxDiagnosticReason="ok"|"read_only_not_supported"|"execution_probe_failed"|"sandbox_helper_unavailable"|"user_namespace_unavailable"|"uid_mapping_denied"|"pid_namespace_unavailable"|"network_namespace_unavailable"|"loopback_configuration_denied"|"proc_unavailable"|"permission_denied"|"sandbox_initialization_failed"|"timeout"|"unknown";
export interface RunnerSandboxDiagnostics{environmentKey:string;status:"available"|"unavailable"|"unknown";backend:"bubblewrap"|"container"|"unknown";reason:RunnerSandboxDiagnosticReason}
export interface RunnerModelDescriptor{id:string;displayName:string;isDefault:boolean;defaultReasoningEffort:string;supportedReasoningEfforts:{reasoningEffort:string;description:string}[]}
export interface RunnerDeviceCeremony{loginId:string;verificationUrl:string;userCode:string}
export type ProbeFailureReason="network_unreachable"|"address_unavailable"|"connection_refused"|"connection_reset"|"certificate"|"tls_protocol"|"timeout"|"other";
export type RunnerConnectivity="ok"|"timeout"|"failed"|"unavailable";
export interface SafeAuthHttpProbe{responseReceived:boolean;status?:number}
export interface RunnerAuthEnvironmentDiagnostics{runnerReachable:true;codexAppServerReady:boolean;codexVersion?:string;codexVersionMatchesExpected:boolean;codexNativeLibc:"glibc"|"musl"|"unknown";codexAddressPolicyApplies:boolean|null;customCaSource:"none"|"codex_ca_certificate"|"ssl_cert_file";customCaFileReadable?:boolean;systemCaBundlePresent:boolean;systemCaBundleReadable:boolean;systemCaBundleNonEmpty:boolean;httpProxyConfigured:boolean;httpsProxyConfigured:boolean;allProxyConfigured:boolean;noProxyConfigured:boolean;dnsResolution:"ok"|"failed";ipv4Available:boolean;ipv6Available:boolean;systemResolverFirstFamily:"ipv4"|"ipv6"|"none";runnerAddressPolicy:"system_default"|"ipv4_preferred";runnerAddressPolicyEffective:boolean|null;kernelIpv6Disabled:boolean;ipv4TcpConnectivity:RunnerConnectivity;ipv6TcpConnectivity:RunnerConnectivity;ipv4TlsConnectivity:RunnerConnectivity;ipv6TlsConnectivity:RunnerConnectivity;ipv4TcpFailureReason?:ProbeFailureReason;ipv6TcpFailureReason?:ProbeFailureReason;ipv4TlsFailureReason?:ProbeFailureReason;ipv6TlsFailureReason?:ProbeFailureReason;deviceAuthRoute:SafeAuthHttpProbe;codexHomeReadable:boolean;codexHomeWritable:boolean;appServerStartup?:{category:string;elapsedMs:number;exitCode?:number;signal?:string;stderrTail:string[]};storage?:{codexHomeFilesystemClass:"local"|"network"|"unknown";sqliteHomeConfigured:boolean;sqliteHomeFilesystemClass:"local"|"network"|"unknown";sqliteHomeReadable:boolean;sqliteHomeWritable:boolean;tmpWritable:boolean;runMounted:boolean;backupDirectoryReadable:boolean;backupDirectoryWritable:boolean;backupDirectoryState?:"ready"|"not_initialized"|"unavailable";reason?:"network_filesystem_unsupported_for_sqlite"};summary:string[]}
export type CodexTestFailureReason="codex_not_connected"|"app_server_unavailable"|"thread_start_failed"|"turn_start_failed"|"turn_failed"|"timeout"|"unexpected_output"|"unexpected_tool_activity"|"test_in_progress";
export type CodexTestResult={ok:true;durationMs:number}|{ok:false;reason:CodexTestFailureReason};
export type RunnerJobState="queued"|"running"|"cancelling"|"completed"|"failed"|"cancelled";
export type RunnerJobFailureReason=JobFailureReason;
export interface RunnerJobSummary{jobId:string;idempotencyDigest:string;environmentKey:string;state:RunnerJobState;reason?:RunnerJobFailureReason;diagnostic?:RunnerJobDiagnostic;createdAt:string;updatedAt:string}
export interface RunnerJobList{capacity:{maxActive:1;activeJobId:string|null};jobs:RunnerJobSummary[]}
export function parseRunnerControlStatus(value: unknown): RunnerControlStatus {
 return readOperationalResponse(runnerControlStatusSchema,value);
}

function readOperationalResponse<T>(schema:{safeParse(value:unknown):{success:true;data:T}|{success:false}},value:unknown):T {
 const parsed=schema.safeParse(value);
 if(!parsed.success)throw new CodexRunnerError("invalid_response",undefined,undefined,{
  origin:"runner",failureCause:"runner_response_schema_invalid",
 });
 return parsed.data;
}

const MAX_RESPONSE_BYTES=32_768;
export const DEFAULT_RUNNER_TIMEOUT_MS=8_000;
// Split-mode capabilities can consume the executor's full 10s status budget while
// it waits up to 8s for Codex App Server readiness. Keep this outer deadline
// narrowly above that dependency budget without slowing other Runner requests.
export const RUNNER_CAPABILITIES_TIMEOUT_MS=12_000;
export const AUTH_DIAGNOSTICS_TIMEOUT_MS=40_000;
export const ADT_STORAGE_OPERATION_TIMEOUT_MS=120_000;
const SAFE_RUNNER_ERRORS=new Set<RunnerOperationError>(["backup_inventory_unavailable","workflow_resources_unavailable","app_server_unavailable","device_auth_start_failed","codex_logout_failed","codex_auth_unavailable","runner_busy","environment_not_ready","repository_manager_unavailable","workspace_unavailable","backup_not_found","invalid_backup","sqlite_backup_failed","sqlite_backup_insufficient_space","app_server_shutdown_unconfirmed","restore_failed_rolled_back","restore_rollback_failed","sqlite_restore_cleanup_failed","storage_operation_result_unknown","sqlite_home_not_configured","unsafe_resume","emergency_stopped","control_state_untrusted","control_state_write_failed"]);
const SAFE_DEVICE_AUTH_REASONS=new Set<DeviceAuthFailureReason>(["chatgpt_login_disabled","device_auth_not_enabled","device_auth_upstream_forbidden","device_auth_rate_limited","device_auth_upstream_unavailable","device_auth_upstream_rejected","device_auth_transport_error","device_auth_ca_configuration","device_auth_http_client_configuration","device_auth_internal","device_auth_unknown"]);

export function readRunnerOperationFailure(value:unknown){
 const body=value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
 const categories:readonly string[]=["configuration_missing","runner_unavailable","access_denied","runner_unauthorized","runner_update_required","invalid_response"];
 const transport:readonly string[]=["timeout","fetch_error","dns_failure","connection_refused","tls_failure","network_connection_lost","aborted"];
 if(typeof body.category!=="string"||!categories.includes(body.category))return new CodexRunnerError("invalid_response");
 return new CodexRunnerError(body.category as RunnerErrorCategory,typeof body.transport==="string"&&transport.includes(body.transport)?
  body.transport as RunnerTransportReason:undefined,
  SAFE_RUNNER_ERRORS.has(body.runnerCode as RunnerOperationError)?body.runnerCode as RunnerOperationError:undefined,
  runnerFailureDetails(body.details&&typeof body.details==="object"&&!Array.isArray(body.details)?body.details as Record<string,unknown>:{}));
}

export function runnerFailureDetails(value:Record<string,unknown>):RunnerFailureDetails{
 const details:RunnerFailureDetails=readRunnerFailureEvidence(value);
 if(typeof value.deviceAuthReason==="string"&&SAFE_DEVICE_AUTH_REASONS.has(value.deviceAuthReason as DeviceAuthFailureReason))
  details.deviceAuthReason=value.deviceAuthReason as DeviceAuthFailureReason;
 return details;
}
function accessLogin(response:Response,base:URL){
 const location=response.headers.get("location");
 if(!location)return false;
 try{
  const url=new URL(location,base);
  return url.protocol==="https:"&&url.pathname==="/cdn-cgi/access/login"&&
   (url.origin===base.origin||url.hostname.endsWith(".cloudflareaccess.com"));
 }catch{return false}
}

function exactObject(value:unknown,required:string[],optional:string[]=[]){if(!value||typeof value!=="object"||Array.isArray(value)||required.some(k=>!Object.hasOwn(value,k))||Object.keys(value).some(k=>!required.includes(k)&&!optional.includes(k)))throw new CodexRunnerError("invalid_response");return value as Record<string,unknown>}
function parseStartup(value:unknown){const v=exactObject(value,["category","elapsedMs","stderrTail"],["exitCode","signal"]);if(!["ready","spawn_failed","process_exited","initialize_timeout","initialize_rpc_error","stdin_failure","stdout_closed","unknown"].includes(String(v.category))||!Number.isInteger(v.elapsedMs)||Number(v.elapsedMs)<0||Number(v.elapsedMs)>3600000||(v.exitCode!==undefined&&(!Number.isInteger(v.exitCode)||Number(v.exitCode)<0||Number(v.exitCode)>255))||(v.signal!==undefined&&(typeof v.signal!=="string"||!/^SIG[A-Z0-9]{1,12}$/.test(v.signal)))||!Array.isArray(v.stderrTail)||v.stderrTail.length>12||v.stderrTail.some(x=>typeof x!=="string"||x.length>512||/[\r\n]/.test(x)))throw new CodexRunnerError("invalid_response")}
function parseStorageDiagnostic(value:unknown){const v=exactObject(value,["codexHomeFilesystemClass","sqliteHomeConfigured","sqliteHomeFilesystemClass","sqliteHomeReadable","sqliteHomeWritable","tmpWritable","runMounted","backupDirectoryReadable","backupDirectoryWritable"],["reason","backupDirectoryState"]);if(v.backupDirectoryState!==undefined&&!['ready','not_initialized','unavailable'].includes(String(v.backupDirectoryState))||![v.codexHomeFilesystemClass,v.sqliteHomeFilesystemClass].every(x=>["local","network","unknown"].includes(String(x)))||["sqliteHomeConfigured","sqliteHomeReadable","sqliteHomeWritable","tmpWritable","runMounted","backupDirectoryReadable","backupDirectoryWritable"].some(k=>typeof v[k]!=="boolean")||(v.reason!==undefined&&v.reason!=="network_filesystem_unsupported_for_sqlite"))throw new CodexRunnerError("invalid_response")}
export function readCodexRunnerConfiguration(environment:Record<string,string|undefined>=process.env):CodexRunnerConfiguration{
 const values=[environment.CODEX_RUNNER_BASE_URL,environment.CODEX_RUNNER_ACCESS_CLIENT_ID,environment.CODEX_RUNNER_ACCESS_CLIENT_SECRET,environment.CODEX_RUNNER_SHARED_SECRET];
 if(values.every(v=>!v))throw new CodexRunnerError("configuration_missing");if(values.some(v=>!v))throw new CodexRunnerError("configuration_missing");
 return{baseUrl:values[0]!,accessClientId:values[1]!,accessClientSecret:values[2]!,sharedSecret:values[3]!,production:environment.NODE_ENV==="production"};
}
function requiredString(value:unknown){return typeof value==="string"&&value.length>0?value:undefined}
export class CodexRunnerClient{
 private readonly baseUrl:URL;private readonly configuration:CodexRunnerConfiguration;private readonly fetcher:typeof fetch;
 constructor(configuration:CodexRunnerConfiguration,fetcher:typeof fetch=fetch){this.configuration=configuration;this.fetcher=fetcher;this.baseUrl=new URL(configuration.baseUrl);if(configuration.production&&this.baseUrl.protocol!=="https:")throw new CodexRunnerError("configuration_missing");}
 private async request(path:string,method="GET",timeoutMs=this.configuration.timeoutMs??DEFAULT_RUNNER_TIMEOUT_MS,maxResponseBytes=MAX_RESPONSE_BYTES,allowNotFound=false,payload?:unknown,externalSignal?:AbortSignal){
  const controller=new AbortController();let timedOut=false;
  const onExternalAbort=()=>controller.abort();
  if(externalSignal?.aborted)controller.abort();else externalSignal?.addEventListener("abort",onExternalAbort,{once:true});
  const timer=setTimeout(()=>{timedOut=true;controller.abort()},timeoutMs);
  const transportFailure=(error:unknown)=>{
   const {reason}=classifyTransportException(error);
   const transport=timedOut?"timeout":externalSignal?.aborted?"aborted":reason==="unknown"||reason==="fetch_type_error"||
    reason==="cross_request_io"||reason==="invalid_request_context"||reason==="platform_subrequest_limit"?"fetch_error":reason;
   return new CodexRunnerError("runner_unavailable",transport);
  };
  try{
   let response:Response;
   try{
    response=await this.fetcher(new URL(path,this.baseUrl),{method,headers:{accept:"application/json","content-type":"application/json",
     "CF-Access-Client-Id":this.configuration.accessClientId,"CF-Access-Client-Secret":this.configuration.accessClientSecret,
     "X-Codex-Runner-Secret":this.configuration.sharedSecret,"X-ADT-Runner-Diagnostics":"1","X-ADT-Runner-Evidence":"1"},
     ...(payload===undefined?{}:{body:JSON.stringify(payload)}),signal:controller.signal,redirect:"manual"});
   }catch(error){throw transportFailure(error)}
   if(response.status>=300&&response.status<400){
    void response.body?.cancel().catch(()=>undefined);
    throw new CodexRunnerError(accessLogin(response,this.baseUrl)?"access_denied":"invalid_response");
   }
   if(allowNotFound&&response.status===404){
    void response.body?.cancel().catch(()=>undefined);
    return undefined;
   }
   let value:unknown;
   try{value=await readResponseJson(response,maxResponseBytes)}
   catch(error){
    if(controller.signal.aborted)throw transportFailure(error);
    const category=response.status===401||response.status===403?"access_denied":response.ok?"invalid_response":"runner_unavailable";
    const failureCause=error instanceof ResponseJsonError?
     error.causeCode==="response_too_large"?"runner_response_too_large":
      error.causeCode==="response_body_unreadable"?"runner_response_body_unreadable":"runner_response_json_invalid":
     "runner_response_schema_invalid";
    throw new CodexRunnerError(category,undefined,undefined,{...(category==="access_denied"?{}:{origin:"runner"}),
     failureCause,upstreamHttpStatus:response.status});
   }
   if(!response.ok){
    const wire=value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{};
    const runnerCode=typeof wire.error==="string"&&SAFE_RUNNER_ERRORS.has(wire.error as RunnerOperationError)?
     wire.error as RunnerOperationError:undefined;
    const category=response.status===401||response.status===403?wire.error==="unauthorized"?"runner_unauthorized":"access_denied":"runner_unavailable";
    throw new CodexRunnerError(category,undefined,runnerCode,runnerFailureDetails(wire));
   }
   return value;
  }finally{clearTimeout(timer);externalSignal?.removeEventListener("abort",onExternalAbort)}
 }
 async capabilities(signal?:AbortSignal):Promise<RunnerCapabilities>{const value=await this.request("/v1/capabilities","GET",RUNNER_CAPABILITIES_TIMEOUT_MS,MAX_RESPONSE_BYTES,false,undefined,signal);if(!value||typeof value!=="object"||Array.isArray(value))throw new CodexRunnerError("invalid_response");const v=value as Record<string,unknown>,legacyKeys=["protocolVersion","runnerVersion","codexAvailable","deviceAuth","jobExecution"],currentKeys=[...legacyKeys,"runnerRevision","codexVersion"],continuationKeys=[...currentKeys,"conversationContinuation"],actual=Object.keys(v),exact=(keys:string[])=>actual.length===keys.length&&actual.every(key=>keys.includes(key));if(!Number.isInteger(v.protocolVersion)||Number(v.protocolVersion)<1||Number(v.protocolVersion)>1_000_000)throw new CodexRunnerError("invalid_response");if(v.protocolVersion!==EXPECTED_RUNNER_RELEASE.protocolVersion)throw new CodexRunnerError("runner_update_required");const provenanceValid=typeof v.runnerVersion==="string"&&(/^[a-f0-9]{40}$/.test(v.runnerVersion)||(!this.configuration.production&&v.runnerVersion==="development"));if(!provenanceValid||typeof v.codexAvailable!=="boolean"||typeof v.deviceAuth!=="boolean"||typeof v.jobExecution!=="boolean")throw new CodexRunnerError("invalid_response");if(exact(legacyKeys))return{...(v as unknown as RunnerCapabilitiesBase),releaseMetadata:"legacy"};if((!exact(currentKeys)&&!exact(continuationKeys))||(v.conversationContinuation!==undefined&&typeof v.conversationContinuation!=="boolean")||!Number.isInteger(v.runnerRevision)||Number(v.runnerRevision)<1||Number(v.runnerRevision)>1_000_000||typeof v.codexVersion!=="string"||v.codexVersion.length>32||!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(v.codexVersion))throw new CodexRunnerError("invalid_response");return{...(v as unknown as CurrentRunnerCapabilities),releaseMetadata:"current"}}
 async managedRepository(environmentKey:string):Promise<RunnerManagedRepositoryDescriptor>{if(environmentKey.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(environmentKey))throw new CodexRunnerError("invalid_response");const value=await this.request(`/v1/environments/${environmentKey}/managed-repository`) as Record<string,unknown>,keys=["environmentKey","managed","owner","repository","baseBranch"];if(!value||Array.isArray(value)||Object.keys(value).length!==keys.length||Object.keys(value).some(key=>!keys.includes(key))||value.environmentKey!==environmentKey||value.managed!==true||![value.owner,value.repository,value.baseBranch].every(item=>typeof item==="string"&&item.length>0&&item.length<=100))throw new CodexRunnerError("invalid_response");return value as unknown as RunnerManagedRepositoryDescriptor}
 async environments():Promise<RunnerEnvironmentDescriptor[]>{const value=await this.request("/v1/environments") as {environments?:unknown};if(!Array.isArray(value.environments)||value.environments.length>100)throw new CodexRunnerError("invalid_response");return value.environments.map(raw=>{if(!raw||typeof raw!=="object"||Array.isArray(raw))throw new CodexRunnerError("invalid_response");const v=raw as Record<string,unknown>;if(Object.keys(v).some(k=>!["key","name","enabled","ready","sandbox","managedRepository","readinessFailure"].includes(k))||typeof v.key!=="string"||typeof v.name!=="string"||typeof v.enabled!=="boolean"||typeof v.ready!=="boolean"||(v.sandbox!=="read-only"&&v.sandbox!=="workspace-write")||(v.managedRepository!==undefined&&v.managedRepository!==true))throw new CodexRunnerError("invalid_response");const diagnostic=v.readinessFailure&&typeof v.readinessFailure==="object"&&!Array.isArray(v.readinessFailure)
 ?readRunnerFailureEvidence(v.readinessFailure as Record<string,unknown>):undefined;
 if(v.readinessFailure!==undefined&&(!diagnostic?.failureCause||v.ready))throw new CodexRunnerError("invalid_response");
 const {readinessFailure:_,...descriptor}=v;
 return {...descriptor,...(diagnostic?{readinessFailure:diagnostic}:{})} as RunnerEnvironmentDescriptor})}
 async workspaceDiagnostics(environmentKey:string):Promise<RunnerWorkspaceDiagnostics>{if(environmentKey.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(environmentKey))throw new CodexRunnerError("invalid_response");const value=await this.request(`/v1/environments/${environmentKey}/diagnostics`) as unknown;if(!value||typeof value!=="object"||Array.isArray(value))throw new CodexRunnerError("invalid_response");const v=value as Record<string,unknown>,keys=["environmentKey","filesystemReady","gitAvailable","gitRepository","headCommit","dirty"];if(Object.keys(v).length!==keys.length||Object.keys(v).some(key=>!keys.includes(key))||v.environmentKey!==environmentKey||typeof v.filesystemReady!=="boolean"||typeof v.gitAvailable!=="boolean"||typeof v.gitRepository!=="boolean"||(v.headCommit!==null&&(typeof v.headCommit!=="string"||!/^[a-f0-9]{40}$/.test(v.headCommit)))||(v.dirty!==null&&typeof v.dirty!=="boolean"))throw new CodexRunnerError("invalid_response");return v as unknown as RunnerWorkspaceDiagnostics}
 async sandboxDiagnostics(environmentKey:string):Promise<RunnerSandboxDiagnostics|null>{if(environmentKey.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(environmentKey))throw new CodexRunnerError("invalid_response");const value=await this.request(`/v1/environments/${environmentKey}/sandbox-diagnostics`,"GET",6_000,1_024,true);if(value===undefined)return null;if(!value||typeof value!=="object"||Array.isArray(value))throw new CodexRunnerError("invalid_response");const v=value as Record<string,unknown>,keys=["environmentKey","status","backend","reason"],statuses=new Set(["available","unavailable","unknown"]),backends=new Set(["bubblewrap","container","unknown"]),reasons=new Set<RunnerSandboxDiagnosticReason>(["ok","read_only_not_supported","execution_probe_failed","sandbox_helper_unavailable","user_namespace_unavailable","uid_mapping_denied","pid_namespace_unavailable","network_namespace_unavailable","loopback_configuration_denied","proc_unavailable","permission_denied","sandbox_initialization_failed","timeout","unknown"]);if(Object.keys(v).length!==keys.length||Object.keys(v).some(key=>!keys.includes(key))||v.environmentKey!==environmentKey||!statuses.has(String(v.status))||!backends.has(String(v.backend))||!reasons.has(v.reason as RunnerSandboxDiagnosticReason)||(v.status==="available")!==(v.reason==="ok"))throw new CodexRunnerError("invalid_response");return v as unknown as RunnerSandboxDiagnostics}
 async models():Promise<RunnerModelDescriptor[]>{const value=await this.request("/v1/models","GET",15_000,131_072);if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value as Record<string,unknown>).length!==1||!Array.isArray((value as {models?:unknown}).models)||(value as {models:unknown[]}).models.length>25)throw new CodexRunnerError("invalid_response");return (value as {models:unknown[]}).models.map(raw=>{if(!raw||typeof raw!=="object"||Array.isArray(raw))throw new CodexRunnerError("invalid_response");const model=raw as Record<string,unknown>,keys=["id","displayName","isDefault","defaultReasoningEffort","supportedReasoningEfforts"];if(Object.keys(model).length!==keys.length||Object.keys(model).some(key=>!keys.includes(key))||typeof model.id!=="string"||!model.id||model.id.length>120||typeof model.displayName!=="string"||!model.displayName||model.displayName.length>120||typeof model.isDefault!=="boolean"||typeof model.defaultReasoningEffort!=="string"||!model.defaultReasoningEffort||model.defaultReasoningEffort.length>40||!Array.isArray(model.supportedReasoningEfforts)||model.supportedReasoningEfforts.length>12)throw new CodexRunnerError("invalid_response");const efforts=model.supportedReasoningEfforts.map(rawEffort=>{if(!rawEffort||typeof rawEffort!=="object"||Array.isArray(rawEffort))throw new CodexRunnerError("invalid_response");const effort=rawEffort as Record<string,unknown>;if(Object.keys(effort).length!==2||Object.keys(effort).some(key=>!["reasoningEffort","description"].includes(key))||typeof effort.reasoningEffort!=="string"||!effort.reasoningEffort||effort.reasoningEffort.length>40||typeof effort.description!=="string"||effort.description.length>240)throw new CodexRunnerError("invalid_response");return{reasoningEffort:effort.reasoningEffort,description:effort.description}});return{id:model.id,displayName:model.displayName,isDefault:model.isDefault,defaultReasoningEffort:model.defaultReasoningEffort,supportedReasoningEfforts:efforts}})}
 async authStatus():Promise<RunnerAuthStatus>{const value=await this.request("/v1/auth/status") as Partial<RunnerAuthStatus>;if(typeof value.connected!=="boolean")throw new CodexRunnerError("invalid_response");return{connected:value.connected,...(requiredString(value.authMode)?{authMode:value.authMode}:{}),...(requiredString(value.planType)?{planType:value.planType}:{})}}
 async authEnvironmentDiagnostics():Promise<RunnerAuthEnvironmentDiagnostics>{const value=await this.request("/v1/diagnostics/auth-environment","GET",AUTH_DIAGNOSTICS_TIMEOUT_MS) as Record<string,unknown>,allowed=new Set(["runnerReachable","codexAppServerReady","codexVersion","codexVersionMatchesExpected","codexNativeLibc","codexAddressPolicyApplies","customCaSource","customCaFileReadable","systemCaBundlePresent","systemCaBundleReadable","systemCaBundleNonEmpty","httpProxyConfigured","httpsProxyConfigured","allProxyConfigured","noProxyConfigured","dnsResolution","ipv4Available","ipv6Available","systemResolverFirstFamily","runnerAddressPolicy","runnerAddressPolicyEffective","kernelIpv6Disabled","ipv4TcpConnectivity","ipv6TcpConnectivity","ipv4TlsConnectivity","ipv6TlsConnectivity","ipv4TcpFailureReason","ipv6TcpFailureReason","ipv4TlsFailureReason","ipv6TlsFailureReason","deviceAuthRoute","codexHomeReadable","codexHomeWritable","storage","appServerStartup","summary"]),connectivity=new Set(["ok","timeout","failed","unavailable"]),reasons=new Set(["network_unreachable","address_unavailable","connection_refused","connection_reset","certificate","tls_protocol","timeout","other"]),booleans=["codexAppServerReady","codexVersionMatchesExpected","systemCaBundlePresent","systemCaBundleReadable","systemCaBundleNonEmpty","httpProxyConfigured","httpsProxyConfigured","allProxyConfigured","noProxyConfigured","ipv4Available","ipv6Available","kernelIpv6Disabled","codexHomeReadable","codexHomeWritable"];const route=value.deviceAuthRoute as Record<string,unknown>|undefined;if(value.storage!==undefined)parseStorageDiagnostic(value.storage);if(value.appServerStartup!==undefined)parseStartup(value.appServerStartup);if(Object.keys(value).some(k=>!allowed.has(k))||value.runnerReachable!==true||booleans.some(k=>typeof value[k]!=="boolean")||(value.codexVersion!==undefined&&(typeof value.codexVersion!=="string"||!/^\d+\.\d+\.\d+$/.test(value.codexVersion)))||!["glibc","musl","unknown"].includes(String(value.codexNativeLibc))||(value.codexAddressPolicyApplies!==null&&typeof value.codexAddressPolicyApplies!=="boolean")||!["none","codex_ca_certificate","ssl_cert_file"].includes(String(value.customCaSource))||(value.customCaSource==="none"?value.customCaFileReadable!==undefined:typeof value.customCaFileReadable!=="boolean")||!["ok","failed"].includes(String(value.dnsResolution))||!["ipv4","ipv6","none"].includes(String(value.systemResolverFirstFamily))||!["system_default","ipv4_preferred"].includes(String(value.runnerAddressPolicy))||(value.runnerAddressPolicyEffective!==null&&typeof value.runnerAddressPolicyEffective!=="boolean")||![value.ipv4TcpConnectivity,value.ipv6TcpConnectivity,value.ipv4TlsConnectivity,value.ipv6TlsConnectivity].every(v=>connectivity.has(String(v)))||![value.ipv4TcpFailureReason,value.ipv6TcpFailureReason,value.ipv4TlsFailureReason,value.ipv6TlsFailureReason].every(v=>v===undefined||reasons.has(String(v)))||!route||Array.isArray(route)||Object.keys(route).some(k=>!["responseReceived","status"].includes(k))||typeof route.responseReceived!=="boolean"||(route.status!==undefined&&(!Number.isInteger(route.status)||Number(route.status)<100||Number(route.status)>599))||!Array.isArray(value.summary)||value.summary.some(v=>typeof v!=="string"))throw new CodexRunnerError("invalid_response");return value as unknown as RunnerAuthEnvironmentDiagnostics}
 async sqliteStorage():Promise<RunnerSqliteStorage>{
  return readOperationalResponse(runnerSqliteStorageSchema,await this.request("/v1/sqlite-storage","GET",15_000,131_072));
 }
 async createSqliteBackup(){
  return readOperationalResponse(runnerSqliteBackupReceiptSchema,
   await this.request("/v1/sqlite-storage/backups","POST",ADT_STORAGE_OPERATION_TIMEOUT_MS,131_072));
 }
 async restoreSqliteBackup(backupId:string){
  if(!runnerSqliteBackupSelectionSchema.safeParse(backupId).success)throw new CodexRunnerError("invalid_response");
  return readOperationalResponse(runnerSqliteRestoreReceiptSchema(backupId),
   await this.request("/v1/sqlite-storage/restore","POST",ADT_STORAGE_OPERATION_TIMEOUT_MS,32_768,false,{backupId}));
 }
 async testCodex():Promise<CodexTestResult>{const value=await this.request("/v1/codex/test","POST",60_000) as Record<string,unknown>,reasons=new Set<CodexTestFailureReason>(["codex_not_connected","app_server_unavailable","thread_start_failed","turn_start_failed","turn_failed","timeout","unexpected_output","unexpected_tool_activity","test_in_progress"]);if(value.ok===true&&Object.keys(value).length===2&&Number.isInteger(value.durationMs)&&Number(value.durationMs)>=0&&Number(value.durationMs)<=60_000)return{ok:true,durationMs:Number(value.durationMs)};if(value.ok===false&&Object.keys(value).length===2&&reasons.has(value.reason as CodexTestFailureReason))return{ok:false,reason:value.reason as CodexTestFailureReason};throw new CodexRunnerError("invalid_response")}
 async jobs(limit=25):Promise<RunnerJobList>{if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw new CodexRunnerError("invalid_response");const value=await this.request(`/v1/jobs?limit=${limit}`,"GET",this.configuration.timeoutMs??DEFAULT_RUNNER_TIMEOUT_MS,65_536) as Record<string,unknown>,states=new Set<RunnerJobState>(["queued","running","cancelling","completed","failed","cancelled"]),reasons=new Set<RunnerJobFailureReason>(jobFailureReasons);if(!value||Array.isArray(value)||Object.keys(value).length!==2||Object.keys(value).some(k=>!['capacity','jobs'].includes(k))||!value.capacity||typeof value.capacity!=="object"||Array.isArray(value.capacity)||Object.keys(value.capacity as object).length!==2)throw new CodexRunnerError("invalid_response");const capacity=value.capacity as Record<string,unknown>,jobs=value.jobs;if(capacity.maxActive!==1||(capacity.activeJobId!==null&&(typeof capacity.activeJobId!=="string"||!/^[a-f0-9]{48}$/.test(capacity.activeJobId)))||!Array.isArray(jobs)||jobs.length>limit||jobs.length>100)throw new CodexRunnerError("invalid_response");const parsed=jobs.map(raw=>{if(!raw||typeof raw!=="object"||Array.isArray(raw))throw new CodexRunnerError("invalid_response");const job=raw as Record<string,unknown>,allowed=["jobId","idempotencyDigest","environmentKey","state","reason","diagnostic","createdAt","updatedAt"];if(Object.keys(job).some(k=>!allowed.includes(k))||typeof job.jobId!=="string"||!/^[a-f0-9]{48}$/.test(job.jobId)||typeof job.idempotencyDigest!=="string"||!/^[a-f0-9]{64}$/.test(job.idempotencyDigest)||typeof job.environmentKey!=="string"||job.environmentKey.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(job.environmentKey)||!states.has(job.state as RunnerJobState)||typeof job.createdAt!=="string"||!Number.isFinite(Date.parse(job.createdAt))||typeof job.updatedAt!=="string"||!Number.isFinite(Date.parse(job.updatedAt)))throw new CodexRunnerError("invalid_response");if(job.state==="failed"?!reasons.has(job.reason as RunnerJobFailureReason):job.reason!==undefined)throw new CodexRunnerError("invalid_response");const diagnostic=parseRunnerJobDiagnostic(job.diagnostic);
 if(job.diagnostic!==undefined&&!diagnostic)throw new CodexRunnerError("invalid_response");
 return job as unknown as RunnerJobSummary});if(capacity.activeJobId!==null&&!parsed.some(j=>j.jobId===capacity.activeJobId&&["queued","running","cancelling"].includes(j.state)))throw new CodexRunnerError("invalid_response");return{capacity:{maxActive:1,activeJobId:capacity.activeJobId as string|null},jobs:parsed}}
 async controlStatus(){return parseRunnerControlStatus(await this.request("/v1/control/status"))}
 async emergencyStop(){return parseRunnerControlStatus(await this.request("/v1/control/emergency-stop","POST",20_000))}
 async resume(){return parseRunnerControlStatus(await this.request("/v1/control/resume","POST",20_000))}
 async startDeviceAuth():Promise<RunnerDeviceCeremony>{const value=await this.request("/v1/auth/device/start","POST") as Partial<RunnerDeviceCeremony>;if(!requiredString(value.loginId)||!requiredString(value.verificationUrl)||!requiredString(value.userCode))throw new CodexRunnerError("invalid_response");try{const url=new URL(value.verificationUrl!);if(url.protocol!=="https:"||!(url.hostname==="openai.com"||url.hostname.endsWith(".openai.com")))throw new Error()}catch{throw new CodexRunnerError("invalid_response")}return value as RunnerDeviceCeremony}
 async logout(){await this.request("/v1/auth/logout","POST");return{connected:false as const}}
}
export function getCodexRunnerClient(environment:Record<string,string|undefined>=process.env){return new CodexRunnerClient(readCodexRunnerConfiguration(environment))}
