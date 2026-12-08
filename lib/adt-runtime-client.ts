import { executionFailureCauseSchema, executionFailureEvidenceSchema, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { readResponseJson, ResponseJsonError } from "./bounded-json.ts";
import { OPERATIONAL_SETTINGS_BYTES, OPERATIONAL_SETTINGS_PATH, isOperationalSettingsFailureCode, operationalSettingsFailures,
 operationalSettingsResults, type OperationalSettingsCommand, type OperationalSettingsFailureCode } from "../adt-runtime/src/operational-settings-contract.ts";
import {isAdtDataTool} from "./adt-data-contract.ts";
import type { AgentRuntime } from "./agent-runtime.ts";
import type { AgentProviderAdapter, AdapterInvocation, AdapterResult, FailureCategory, ProviderTransportDiagnostics, ProviderTransportReason } from "./workflow-adapter.ts";
import { ollamaChatOptionsSchema,AGENT_EXECUTION_TIMEOUT_DEFAULT_SECONDS,agentExecutionTimeoutSeconds,openAIAgentsOptionsSchema,anthropicMessagesOptionsSchema,workIqRestOptionsSchema } from "./workflow-adapter.ts";
import {parseRuntimeOrchestrationEvidence,type RuntimeOrchestrationEvidence} from "./workflow-orchestration-diagnostics.ts";
import type {GenericWorkflowExecutionPlan} from "./workflow-definitions.ts";

import {normalizeProviderSafeConfiguration,requireProviderConnectionType} from "./provider-connection-types.ts";
import {providerExecutionTimeoutMs,PROVIDER_TRANSPORT_ALLOWANCE_MS,PROVIDER_GRAPH_TRANSPORT_TIMEOUT_MS,PROVIDER_GRAPH_NODE_TIMEOUT_MS} from "./provider-execution-timeouts.ts";
import {AGENT_PROGRESS_PATH,AGENT_TOOL_PATH,AGENT_SECURITY_PATH,AGENT_PROGRESS_CAPABILITY,modelProgressResultSchema} from "../adt-runtime/src/agent-contract.ts";
import {agentOperationDiagnosticsSchema,type AgentOperationDiagnostics,type AgentFailureEvidence} from "./workflow-agent-diagnostics.ts";
import {classifyTransportException,isLocalRuntimeTransportRejection} from "./safe-transport-exception.ts";
export const ADT_RUNTIME_PROVIDER_EXECUTE_PATH="/v1/executions/provider",ADT_RUNTIME_PROVIDER_CAPABILITY="provider-execution";
export type RuntimeProviderKind="openai-agents"|"anthropic-messages"|"work-iq-rest"|"ollama-chat";
export const ADT_RUNTIME_PROTOCOL="adt-runtime-v1", ADT_RUNTIME_EXECUTE_PATH="/v1/executions/openai-agents", ADT_RUNTIME_LANGGRAPH_PATH="/v1/executions/langgraph-linear", ADT_RUNTIME_READINESS_PATH="/v1/readiness",ADT_RUNTIME_EXECUTION_PATH_DIAGNOSTIC_PATH="/v1/diagnostics/execution-path",ADT_RUNTIME_EXECUTION_PATH_DIAGNOSTIC_CAPABILITY="diagnostic:execution-path";
const ADT_RUNTIME_EXECUTION_PATH_EVIDENCE_CAPABILITY="diagnostic:execution-path:evidence";
export const ADT_RUNTIME_REDEPLOY_PATH="/v1/infrastructure/redeploy",ADT_RUNTIME_REDEPLOY_CAPABILITY="infrastructure:redeploy";
export const ADT_RUNTIME_MCP_DISCOVER_PATH="/v1/tools/mcp/discover",ADT_RUNTIME_SECURITY_TEST_PATH="/v1/security/adrian/test",ADT_RUNTIME_ADRIAN_SECURITY_CAPABILITY="security:adrian",ADT_RUNTIME_ADRIAN_TEST_CAPABILITY="security:adrian:test";
const encoder=new TextEncoder(),MAX_RESPONSE_BYTES=300_000,MAX_OUTPUT_BYTES=262_144;
export const ADT_RUNTIME_TIMEOUT_CAPABILITY="execution-timeout",ADT_RUNTIME_MCP_CALL_CAPABILITY="mcp:streamable-http:call",ADT_RUNTIME_TRANSPORT_ALLOWANCE_MS=PROVIDER_TRANSPORT_ALLOWANCE_MS,ADT_GRAPH_NODE_GATEWAY_TIMEOUT_MS=PROVIDER_GRAPH_NODE_TIMEOUT_MS,ADT_RUNTIME_LANGGRAPH_TIMEOUT_MS=PROVIDER_GRAPH_TRANSPORT_TIMEOUT_MS;
export const runtimeTransportTimeoutMs=(executionTimeoutSeconds:number)=>executionTimeoutSeconds*1000+ADT_RUNTIME_TRANSPORT_ALLOWANCE_MS;
export const ADT_RUNTIME_PROVIDER_TIMEOUT_MS=runtimeTransportTimeoutMs(AGENT_EXECUTION_TIMEOUT_DEFAULT_SECONDS);
export type RuntimeRequestKind="readiness"|"langgraph_execution";
export type ADTRuntimeConfiguration={baseUrl?:string;authSecret?:string;wrappingPublicKey?:string;toolGatewayUrl?:string;toolAuthority?:(invocation:AdapterInvocation)=>Promise<string>;diagnosticTargets?:Partial<Record<ExecutionPathTarget,string>>;diagnosticAuthority?:(target:ExecutionPathTarget)=>Promise<string>;requestObserver?:(kind:RuntimeRequestKind)=>void};
export type LangGraphAdvanceRequest={runId:string;initialInput:string;plan:GenericWorkflowExecutionPlan;checkpointGateway:{url:string;authority:string};approvalResume?:{requestId:string;interruptId:string;approved:true};nodeGateway:{url:string}|{url:string;authorities:Array<{authority:string;nodeId:string;activationId:string;workflowGeneration:number;iteration:number;attempt:number}>}};
export type LangGraphAdvanceResult={state:"admission_required"|"approval_required"|"advanced"|"completed"|"pending"|"failed"|"cancelled"|"execution_limit"|"graph_failure";outputText?:string;frontier?:Array<{nodeId:string;activationId:string}>;interruptId?:string;nodeId?:string;activationId?:string;message?:string;text?:string;safeMessage?:string;failureCode?:"output_too_large"|"configuration_invalid"|"condition_evaluation_failed"|"structured_output_invalid_json"|"structured_output_schema_mismatch"|"structured_output_limit";retryAfterMs?:number;agentFailure?:AgentFailureEvidence};
type RuntimeFetcher=(input:string,init:RequestInit)=>Promise<Response>;
export type RedeployTarget="runtime"|"runner";
export type ADTRuntimeDiagnostic={configured:boolean;reachable:boolean;authenticationAccepted:boolean|null;protocolCompatible:boolean;capabilityAvailable:boolean;graphCapabilityAvailable:boolean;adrianSecurityCapabilityAvailable:boolean;adrianSecurityTestCapabilityAvailable:boolean;wrappingKeyMatches:boolean;redeployTargets?:RedeployTarget[];runtimeFreshness?:"current"|"superseded"|"unknown";runtimeRevision?:string;runtimeReleaseRevision?:number;expectedRuntimeReleaseRevision?:number;httpStatus?:number;elapsedMs:number; readinessAccepted?: boolean; readinessFailure?:ExecutionFailureEvidence; readinessRequestId?:string};
export type ExecutionPathTarget="checkpoint"|"graph-node"|"artifact-search";
export type ExecutionPathDiagnosticResult={target:ExecutionPathTarget;configured:boolean;endpoint?:string;responseReceived:boolean;authorityAccepted:boolean|null;backendAvailable:boolean|null;httpStatus?:number;elapsedMs:number;cause?:ExecutionFailureEvidence["cause"];failureCode?:"timeout"|"network_error"|"http_401"|"http_403"|"http_409"|"http_503"|"malformed_response"|"backend_unavailable"|"authority_rejected"|"unsupported"|"not_configured"};
export type ExecutionPathDiagnosticState="available"|"unsupported"|"not_configured"|"unreachable"|"authentication_rejected"|"protocol_incompatible"|"malformed_response"|"runtime_unavailable"|"configuration_invalid";
export type ExecutionPathDiagnostic={state:ExecutionPathDiagnosticState;results:ExecutionPathDiagnosticResult[];
 diagnostic?:{stage:"readiness"|"preparation"|"dispatch"|"response";requestId?:string;cause?:ExecutionFailureEvidence["cause"];
  runtimeCode?:string;httpStatus?:number;elapsedMs?:number}};
type RuntimeErrorCode="runtime_authentication_failed"|"invalid_request"|"credential_invalid"|"unsupported_operation"|"protocol_incompatible"|"capability_unavailable"|"runtime_unavailable"|"execution_failed"|"wrapping_key_invalid"|AdrianTestSafeCode;
export type AdrianTestSafeCode="adrian_ws_unreachable"|"adrian_ws_authentication_failed"|"adrian_ws_access_forbidden"|"adrian_ws_upgrade_rejected"|"adrian_ws_closed_before_login"|"adrian_login_timeout"|"adrian_protocol_invalid"|"adrian_policy_alert_mode"|"adrian_policy_hitl_unsupported"|"adrian_policy_unspecified"|"adrian_sdk_readiness_failed"|"ready";
export type AdrianTestDiagnostic={stage:"transport"|"upgrade"|"login"|"policy"|"sdk"|"ready";safeCode:AdrianTestSafeCode;elapsedMs:number;httpStatus?:number;websocketCloseCode?:number;policyMode?:"alert"|"block"|"hitl"|"unspecified"};
const adrianTestStages=new Set<AdrianTestDiagnostic["stage"]>(["transport","upgrade","login","policy","sdk","ready"]),adrianTestCodes=new Set<AdrianTestSafeCode>(["adrian_ws_unreachable","adrian_ws_authentication_failed","adrian_ws_access_forbidden","adrian_ws_upgrade_rejected","adrian_ws_closed_before_login","adrian_login_timeout","adrian_protocol_invalid","adrian_policy_alert_mode","adrian_policy_hitl_unsupported","adrian_policy_unspecified","adrian_sdk_readiness_failed","ready"]),adrianPolicyModes=new Set<NonNullable<AdrianTestDiagnostic["policyMode"]>>(["alert","block","hitl","unspecified"]),ADRIAN_TEST_DIAGNOSTIC_MAX_ELAPSED_MS=60_000;
const knownCodes=new Set<RuntimeErrorCode>(["runtime_authentication_failed","invalid_request","credential_invalid","unsupported_operation","protocol_incompatible","capability_unavailable","runtime_unavailable","execution_failed","wrapping_key_invalid","adrian_ws_unreachable","adrian_ws_authentication_failed","adrian_ws_access_forbidden","adrian_ws_upgrade_rejected","adrian_ws_closed_before_login","adrian_login_timeout","adrian_protocol_invalid","adrian_policy_alert_mode","adrian_policy_hitl_unsupported","adrian_policy_unspecified","adrian_sdk_readiness_failed"]);
const knownCategories=new Set<FailureCategory>(["configuration_invalid","security_denied","security_timeout","security_unavailable","connection_unavailable","model_unavailable","provider_api_unsupported","tool_proposals_unsupported","unsupported_model_option","authentication_failed","permission_denied","provider_rejected","provider_start_ambiguous","rate_limited","provider_unavailable","provider_timeout","malformed_response","output_too_large","internal_error"]);

export class RemoteRuntimeFailure extends Error{readonly retryable=false;readonly category:FailureCategory;readonly safeMessage:string;readonly transportDiagnostics?:ProviderTransportDiagnostics;readonly runtimeCode?:string;readonly orchestration?:RuntimeOrchestrationEvidence;readonly runtimeRevision?:string;readonly securityDiagnostic?:AdrianTestDiagnostic;readonly runtimeReleaseRevision?:number;readonly executionEvidence?:ExecutionFailureEvidence;constructor(category:FailureCategory,safeMessage:string,transportDiagnostics?:ProviderTransportDiagnostics,runtimeCode?:string,orchestration?:RuntimeOrchestrationEvidence,runtimeRevision?:string,securityDiagnostic?:AdrianTestDiagnostic,runtimeReleaseRevision?:number,executionEvidence?:ExecutionFailureEvidence){super(category);this.category=category;this.safeMessage=safeMessage;this.transportDiagnostics=transportDiagnostics;this.runtimeCode=runtimeCode;this.orchestration=orchestration;this.runtimeRevision=runtimeRevision;this.securityDiagnostic=securityDiagnostic;this.runtimeReleaseRevision=runtimeReleaseRevision;this.executionEvidence=executionEvidence}}
export class AgentOperationFailure extends RemoteRuntimeFailure{
 readonly diagnostics:AgentOperationDiagnostics;
 readonly ambiguous:boolean;
 constructor(category:FailureCategory,safeMessage:string,diagnostics:AgentOperationDiagnostics,ambiguous:boolean){
  super(category,safeMessage,undefined,diagnostics.runtimeCode,undefined,undefined,undefined,undefined,diagnostics.execution);
  this.diagnostics=diagnostics;
  this.ambiguous=ambiguous;
 }
}
const failure=(category:FailureCategory,message:string,transportDiagnostics?:ProviderTransportDiagnostics,runtimeCode?:string,orchestration?:RuntimeOrchestrationEvidence,runtimeRevision?:string,runtimeReleaseRevision?:number,evidence?:ExecutionFailureEvidence)=>new RemoteRuntimeFailure(category,message,transportDiagnostics,runtimeCode,orchestration,runtimeRevision,undefined,runtimeReleaseRevision,evidence);
const b64=(value:ArrayBuffer|Uint8Array)=>{const bytes=value instanceof Uint8Array?value:new Uint8Array(value);let s="";for(const byte of bytes)s+=String.fromCharCode(byte);return btoa(s).replaceAll("+","-").replaceAll("/","_").replace(/=+$/g,"")};
const pem=(value:string)=>Uint8Array.from(atob(value.replace(/-----[^-]+-----|\s/g,"")),c=>c.charCodeAt(0));
async function digest(value:Uint8Array|string){return b64(await crypto.subtle.digest("SHA-256",typeof value==="string"?encoder.encode(value):new Uint8Array(value).buffer))}
async function hmac(secret:string,value:string){const key=await crypto.subtle.importKey("raw",encoder.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["sign"]);return b64(await crypto.subtle.sign("HMAC",key,encoder.encode(value)))}
function nonce(){return b64(crypto.getRandomValues(new Uint8Array(24)))}
export async function signedHeaders(secret:string,method:string,path:string,body:string,requestId:string,timestamp=String(Date.now())){
 return {"content-type":"application/json",...await signedDigestHeaders(secret,method,path,await digest(body),requestId,timestamp)};
}
export async function signedDigestHeaders(secret:string,method:string,path:string,bodyDigest:string,requestId:string,timestamp=String(Date.now())){const canonical=[ADT_RUNTIME_PROTOCOL,method,path,timestamp,requestId,bodyDigest].join("\n");return {"x-adt-protocol":ADT_RUNTIME_PROTOCOL,"x-adt-timestamp":timestamp,"x-adt-nonce":requestId,"x-adt-content-sha256":bodyDigest,"x-adt-signature":await hmac(secret,canonical)}}
// The signed nonce binds the request. Only this derived identifier goes into diagnostics.
export const runtimeRequestId = async (nonce: string) => (await digest(nonce)).slice(0, 32);
async function publicKey(config:string){const der=pem(config),key=await crypto.subtle.importKey("spki",der,{name:"RSA-OAEP",hash:"SHA-256"},false,["encrypt"]);return {key,keyId:await digest(der)}}
async function envelope(credential:string,key:CryptoKey,keyId:string,aad:string){const contentKey=await crypto.subtle.generateKey({name:"AES-GCM",length:256},true,["encrypt"]),raw=await crypto.subtle.exportKey("raw",contentKey),iv=crypto.getRandomValues(new Uint8Array(12)),ciphertext=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData:encoder.encode(aad),tagLength:128},contentKey,encoder.encode(credential)),wrapped=await crypto.subtle.encrypt({name:"RSA-OAEP"},key,raw);return{version:1,keyId,algorithm:"RSA-OAEP-256+A256GCM",wrappedKey:b64(wrapped),nonce:b64(iv),ciphertext:b64(ciphertext)}}
export function boundedJson(response:Response,maxBytes=MAX_RESPONSE_BYTES){
 return readResponseJson(response, maxBytes);
}
function transportConfigured(config:ADTRuntimeConfiguration):config is ADTRuntimeConfiguration&Required<Pick<ADTRuntimeConfiguration,"baseUrl"|"authSecret">>{return Boolean(config.baseUrl?.trim()&&config.authSecret?.trim())}
const configured=transportConfigured;
function runtimeBase(config:ADTRuntimeConfiguration){if(!transportConfigured(config))throw new Error("runtime_not_configured");const url=new URL(config.baseUrl);if(url.protocol!=="https:"&&!["localhost","127.0.0.1","::1"].includes(url.hostname))throw new Error("runtime_not_configured");return url.toString().replace(/\/$/,"")}

export function runtimeServiceTarget(base: string | undefined, secret: string | undefined, path: string) {
 if (!base?.trim() || !secret?.trim() || secret.length < 32) return;
 try {
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash) return;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return;
  // Preserve an ingress proxy's mount prefix while signing the internal path.
  url.pathname = url.pathname.replace(/\/+$/, "") + path;
  return url;
 } catch { /* Invalid configuration. */ }
}

type RuntimeSettingsErrorCode = OperationalSettingsFailureCode | "runtime_settings_not_configured" |
 "runtime_settings_transport_unavailable" | "runtime_settings_timeout" | "runtime_settings_endpoint_unavailable" |
 "runtime_settings_response_invalid";
export class RuntimeOperationalSettingsError extends Error {
 readonly code: RuntimeSettingsErrorCode;
 readonly requestId: string;
 readonly evidence?:ExecutionFailureEvidence;
 constructor(code: RuntimeSettingsErrorCode, requestId: string,evidence?:ExecutionFailureEvidence) {
  super(code);
  this.code = code;
  this.requestId = requestId;
  this.evidence=evidence;
 }
}

// Release 17 emits generic Runtime codes in the nested error envelope.
function legacySettingsCode(status: number, code: unknown): OperationalSettingsFailureCode | undefined {
 if (status === 401 && code === "runtime_authentication_failed") return "runtime_settings_authentication_failed";
 if (status === 409 && code === "protocol_incompatible") return "runtime_settings_protocol_incompatible";
 if (status === 400 && code === "invalid_request") return "runtime_settings_request_rejected";
 if (status === 413 && code === "invalid_request") return "runtime_settings_body_too_large";
 if (status === 503 && code === "runtime_unavailable") return "runtime_settings_unavailable";
}

type SettingsOperation = OperationalSettingsCommand["operation"];
type SettingsResult<Operation extends SettingsOperation> = ReturnType<(typeof operationalSettingsResults)[Operation]["parse"]>;

export async function requestRuntimeOperationalSettings<Command extends OperationalSettingsCommand>(
 config: ADTRuntimeConfiguration,
 command: Command,
 fetcher: RuntimeFetcher = fetch,
): Promise<SettingsResult<Command["operation"]>> {
 const started = Date.now(), requestNonce = nonce(), requestId = await runtimeRequestId(requestNonce);
 const operation = Object.hasOwn(operationalSettingsResults, command.operation) ? command.operation : undefined;
 const received: { httpStatus?: number } = {};
 const observe = (stage: string, classification: RuntimeSettingsErrorCode | "ok") => {
  console.info(JSON.stringify({ event: "worker_runtime_operational_settings_request", operation, requestId,
   stage, classification, ...received, elapsedMs: Date.now() - started }));
 };
 const fail = (stage: string, code: RuntimeSettingsErrorCode,cause?:ExecutionFailureEvidence["cause"]): never => {
  observe(stage, code);
  throw new RuntimeOperationalSettingsError(code,requestId,cause?{cause,component:received.httpStatus?"adt_runtime":"worker",upstreamStatus:received.httpStatus}:undefined);
 };

 const target = runtimeServiceTarget(config.baseUrl, config.authSecret, OPERATIONAL_SETTINGS_PATH);
 if (!target) return fail("configuration", "runtime_settings_not_configured");
 const body = JSON.stringify(command);
 if (encoder.encode(body).byteLength > OPERATIONAL_SETTINGS_BYTES) return fail("validation", "runtime_settings_body_too_large");
 let headers: Awaited<ReturnType<typeof signedHeaders>>;
 try { headers = await signedHeaders(config.authSecret!, "POST", OPERATIONAL_SETTINGS_PATH, body, requestNonce); }
 catch { return fail("signing", "runtime_settings_not_configured", "request_signing_failed"); }

 const signal = AbortSignal.timeout(10_000);
 let response: Response;
 try { response = await fetcher(target.href, { method: "POST", headers, body, redirect: "manual", cache: "no-store", signal }); }
 catch(error) { return fail("transport",signal.aborted?"runtime_settings_timeout":"runtime_settings_transport_unavailable",
  signal.aborted?"timeout":classifyTransportException(error).reason); }
 const { status: httpStatus } = response;
 received.httpStatus = httpStatus;
 if (httpStatus === 404 || httpStatus === 405 || (httpStatus >= 300 && httpStatus < 400)) {
  await response.body?.cancel().catch(() => undefined);
  return fail("routing", "runtime_settings_endpoint_unavailable");
 }

 let wire: Record<string, unknown>;
 try { wire = record(await boundedJson(response)); }
 catch(error) { return fail("response_validation",signal.aborted?"runtime_settings_timeout":"runtime_settings_response_invalid",
  error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable"); }
 if (typeof wire.protocolVersion !== "string" || !/^adt-runtime-v\d{1,3}$/.test(wire.protocolVersion) ||
     (wire.requestId !== undefined && wire.requestId !== requestId)) {
  return fail("response_validation", "runtime_settings_response_invalid");
 }
 if (wire.protocolVersion !== ADT_RUNTIME_PROTOCOL) return fail("protocol", "runtime_settings_protocol_incompatible");
 if (!response.ok && wire.ok === false) {
  const code = isOperationalSettingsFailureCode(wire.code) && operationalSettingsFailures[wire.code].status === httpStatus
   ? wire.code : legacySettingsCode(httpStatus, record(wire.error).code);
  if(code){
   const cause=wire.requestId===requestId?executionFailureEvidenceSchema.shape.cause.safeParse(wire.cause).data:undefined;
   return fail(operationalSettingsFailures[code].stage,code,cause?.startsWith("postgres_")?cause:undefined);
  }
 }
 if (httpStatus !== 200 || wire.ok !== true || !operation) return fail("response_validation", "runtime_settings_response_invalid");
 const result = operationalSettingsResults[operation].safeParse(wire.result);
 if (!result.success) return fail("response_validation", "runtime_settings_response_invalid");
 observe("complete", "ok");
 return result.data as SettingsResult<Command["operation"]>;
}

export type RuntimeRedeployResult={state:"accepted"|"unsupported"|"rejected"|"ambiguous";message:string;
 diagnostic?:{stage:"readiness"|"dispatch"|"response"|"webhook";requestId:string;cause:ExecutionFailureEvidence["cause"];
  role?:"runtime"|"executor"|"repository-manager"|"controller";httpStatus?:number;elapsedMs?:number}};
export async function requestRuntimeRedeploy(config:ADTRuntimeConfiguration,target:"runtime"|"runner",fetcher:RuntimeFetcher=fetch):Promise<RuntimeRedeployResult>{
 let base:string;try{base=runtimeBase(config)}catch{return{state:"unsupported",message:"Runtime-mediated redeploy is unavailable; a manual Runtime update or configuration is required."}}
 const readinessNonce=nonce(),readinessHeaders=await signedHeaders(config.authSecret!,"GET",ADT_RUNTIME_READINESS_PATH,"",readinessNonce);let readiness:Response;
 const readinessUnavailable={state:"rejected",message:"Runtime readiness could not be confirmed. Try again when Runtime is ready."} as const;
 try{readiness=await fetcher(base+ADT_RUNTIME_READINESS_PATH,{method:"GET",headers:readinessHeaders,cache:"no-store",redirect:"manual",signal:AbortSignal.timeout(10_000)})}catch(error){return{...readinessUnavailable,diagnostic:{stage:"readiness",requestId:readinessNonce,cause:classifyTransportException(error).reason}}}
 if(readiness.status>=500||readiness.status===429)return{...readinessUnavailable,
  diagnostic:{stage:"readiness",requestId:readinessNonce,cause:"http_rejected",httpStatus:readiness.status}};
 if(readiness.status>=300&&readiness.status<400)return{state:"rejected",message:"Runtime readiness request was redirected. Check Runtime ingress configuration."};
 let readyValue:unknown;try{readyValue=await boundedJson(readiness)}catch{return{state:"unsupported",message:"Runtime-mediated redeploy is unavailable; a manual Runtime update or configuration is required."}}
 const readinessWire=record(readyValue),capabilities=readinessWire.capabilities,targets=readinessWire.redeployTargets,validCapabilities=Array.isArray(capabilities)&&capabilities.length<=64&&capabilities.every(value=>typeof value==="string"&&value.length<=128),validTargets=Array.isArray(targets)&&targets.length<=2&&targets.every(value=>value==="runtime"||value==="runner")&&new Set(targets).size===targets.length;
 if(!readiness.ok||readinessWire.protocolVersion!==ADT_RUNTIME_PROTOCOL||!validCapabilities||!capabilities.includes(ADT_RUNTIME_REDEPLOY_CAPABILITY))return{state:"unsupported",message:"Runtime-mediated redeploy is unavailable; a manual Runtime update or configuration is required."};
 if(!validTargets||!targets.includes(target))return{state:"unsupported",message:`${target==="runtime"?"Runtime":"Runner"} redeploy is not configured. A manual update or Runtime configuration is required.`};
 const requestId=nonce(),body=JSON.stringify({target,requestId}),headers=await signedHeaders(config.authSecret!,"POST",ADT_RUNTIME_REDEPLOY_PATH,body,requestId);let response:Response;
 const unconfirmed={state:"ambiguous",message:"Webhook request outcome is uncertain. Check freshness before trying again."} as const;
 try{response=await fetcher(base+ADT_RUNTIME_REDEPLOY_PATH,{method:"POST",headers,body,cache:"no-store",redirect:"manual",signal:AbortSignal.timeout(36_000)})}catch(error){return{...unconfirmed,diagnostic:{stage:"dispatch",requestId,cause:classifyTransportException(error).reason}}}
 if(response.status>=300&&response.status<400)return{state:"ambiguous",message:"Runtime redeploy request was redirected. The webhook outcome is uncertain. Check freshness before trying again."};
 let value:unknown;try{value=await boundedJson(response)}catch(error){return{...unconfirmed,
  diagnostic:{stage:"response",requestId,httpStatus:response.status,cause:error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable"}}}
 const wire=record(value),result=record(wire.result),safeError=record(wire.error);if(response.status===202&&wire.protocolVersion===ADT_RUNTIME_PROTOCOL&&wire.ok===true&&result.state==="accepted"&&result.target===target)return{state:"accepted",message:`${target==="runtime"?"Runtime":"Runner"} webhook request accepted. Checking update status.`};
 const details=Array.isArray(safeError.outcomes)&&safeError.outcomes.length<=3?record(safeError.outcomes.at(-1)):{};
 const role=(["runtime","executor","repository-manager","controller"] as const).find(role=>details.role===role);
 const evidence=executionFailureEvidenceSchema.safeParse({cause:details.cause}).data;
 const diagnostic={stage:"webhook" as const,requestId,role,cause:evidence?.cause??"http_rejected" as const,
  httpStatus:Number.isInteger(details.httpStatus)&&Number(details.httpStatus)>=100&&Number(details.httpStatus)<=599?Number(details.httpStatus):response.status,
  elapsedMs:Number.isInteger(details.elapsedMs)&&Number(details.elapsedMs)>=0&&Number(details.elapsedMs)<=60_000?Number(details.elapsedMs):undefined};
 if(wire.protocolVersion!==ADT_RUNTIME_PROTOCOL||wire.ok!==false||typeof safeError.ambiguous!=="boolean"){
  if(response.status===404&&wire.protocolVersion===ADT_RUNTIME_PROTOCOL)return{state:"unsupported",message:"Runtime-mediated redeploy is unavailable."};
  return{...unconfirmed,diagnostic:{...diagnostic,stage:"response",cause:"response_schema_invalid"}};
 }
 if(safeError.ambiguous===true)return{...unconfirmed,diagnostic};
 return{diagnostic,state:response.status===404?"unsupported":"rejected",message:response.status===404?"Runtime-mediated redeploy is unavailable; a manual Runtime update or configuration is required.":"Webhook request rejected."};
}
const CROSS_REQUEST_IO_MESSAGE="Cannot perform I/O on behalf of a different request",CROSS_REQUEST_IO_PREFIX=`${CROSS_REQUEST_IO_MESSAGE}.`,SUBREQUEST_LIMIT=/^Too many subrequests\.?(?:$|\s)/;
const INVALID_REQUEST_CONTEXT=/^(?:Network I\/O attempted outside of a request context|Some functionality, such as asynchronous I\/O.*cannot be performed outside the context of an incoming request)\b/i;
function transportError(error:unknown,deadline?:AbortSignal):Pick<ProviderTransportDiagnostics,"outcome"|"reason"|"runtimeErrorName">{
 const classified=classifyTransportException(error);
 const timeout=classified.reason==="timeout"||deadline?.aborted===true||error instanceof DOMException&&(error.name==="TimeoutError"||deadline===undefined&&error.name==="AbortError");
 if(timeout)return{outcome:"timeout",reason:"aborted",runtimeErrorName:"AbortError"};
 const message=error instanceof Error?error.message:"";
 const reason:ProviderTransportReason=SUBREQUEST_LIMIT.test(message)?"platform_subrequest_limit":
  message===CROSS_REQUEST_IO_MESSAGE||message.startsWith(CROSS_REQUEST_IO_PREFIX)?"cross_request_io":
  INVALID_REQUEST_CONTEXT.test(message)?"invalid_request_context":
  isLocalRuntimeTransportRejection(classified.reason)?"unknown":classified.reason;
 return{outcome:"network_error",reason,runtimeErrorName:classified.runtimeErrorName??"Error"};
}
const elapsed=(started:number)=>Math.max(0,Math.min(3_600_000,Date.now()-started));
function record(value:unknown):Record<string,unknown>{return value&&typeof value==="object"?value as Record<string,unknown>:{}}
export function parseRuntimeRedeployTargets(value:unknown,capabilities:unknown):RedeployTarget[]{if(!Array.isArray(capabilities)||!capabilities.includes(ADT_RUNTIME_REDEPLOY_CAPABILITY)||!Array.isArray(value)||value.length>2||value.some(target=>target!=="runtime"&&target!=="runner")||new Set(value).size!==value.length)return[];return value as RedeployTarget[]}
const boundedProtocolString=(value:unknown,max:number)=>typeof value==="string"&&value.length>=1&&value.length<=max;
const executionTargets=new Set(["checkpoint","graph-node","artifact-search"]),executionFailures=new Set(["timeout","network_error","http_401","http_403","http_409","http_503","malformed_response","backend_unavailable","authority_rejected"]);
function validExecutionPathResult(value:unknown){const item=record(value);return executionTargets.has(String(item.target))&&item.configured===true&&typeof item.responseReceived==="boolean"&&(typeof item.authorityAccepted==="boolean"||item.authorityAccepted===null)&&(typeof item.backendAvailable==="boolean"||item.backendAvailable===null)&&Number.isInteger(item.elapsedMs)&&Number(item.elapsedMs)>=0&&Number(item.elapsedMs)<=60_000&&(item.httpStatus===undefined||Number.isInteger(item.httpStatus)&&Number(item.httpStatus)>=100&&Number(item.httpStatus)<=599)&&(item.endpoint===undefined||boundedProtocolString(item.endpoint,2048))&&(item.failureCode===undefined||executionFailures.has(String(item.failureCode)))&&(item.cause===undefined||item.failureCode!==undefined&&executionFailureCauseSchema.safeParse(item.cause).success)&&Object.keys(item).every(key=>["target","configured","endpoint","responseReceived","authorityAccepted","backendAvailable","httpStatus","elapsedMs","failureCode","cause"].includes(key))}
function validApprovalResult(result:Record<string,unknown>){return boundedProtocolString(result.nodeId,256)&&boundedProtocolString(result.activationId,256)&&boundedProtocolString(result.interruptId,256)&&boundedProtocolString(result.message,2000)&&(result.message as string).trim()===(result.message as string)&&typeof result.text==="string"&&encoder.encode(result.text).byteLength<=MAX_OUTPUT_BYTES}
export function parseAdrianTestDiagnostic(value:unknown,outerCode?:string):AdrianTestDiagnostic|undefined{const item=record(value),keys=Object.keys(item);if(keys.some(key=>!["stage","safeCode","elapsedMs","httpStatus","websocketCloseCode","policyMode"].includes(key))||!adrianTestStages.has(item.stage as AdrianTestDiagnostic["stage"])||!adrianTestCodes.has(item.safeCode as AdrianTestSafeCode)||!Number.isInteger(item.elapsedMs)||(item.elapsedMs as number)<0||(item.elapsedMs as number)>ADRIAN_TEST_DIAGNOSTIC_MAX_ELAPSED_MS||(item.httpStatus!==undefined&&(!Number.isInteger(item.httpStatus)||(item.httpStatus as number)<100||(item.httpStatus as number)>599))||(item.websocketCloseCode!==undefined&&(!Number.isInteger(item.websocketCloseCode)||(item.websocketCloseCode as number)<1000||(item.websocketCloseCode as number)>4999))||(item.policyMode!==undefined&&!adrianPolicyModes.has(item.policyMode as NonNullable<AdrianTestDiagnostic["policyMode"]>))||(outerCode?.startsWith("adrian_")&&item.safeCode!==outerCode))return undefined;return{stage:item.stage as AdrianTestDiagnostic["stage"],safeCode:item.safeCode as AdrianTestSafeCode,elapsedMs:item.elapsedMs as number,...(item.httpStatus===undefined?{}:{httpStatus:item.httpStatus as number}),...(item.websocketCloseCode===undefined?{}:{websocketCloseCode:item.websocketCloseCode as number}),...(item.policyMode===undefined?{}:{policyMode:item.policyMode as NonNullable<AdrianTestDiagnostic["policyMode"]>})}}
function parseSafeError(value:unknown){const wire=record(value),error=record(wire.error);if(wire.protocolVersion!==ADT_RUNTIME_PROTOCOL||wire.ok!==false||!knownCodes.has(error.code as RuntimeErrorCode)||!knownCategories.has(error.category as FailureCategory)||typeof error.safeMessage!=="string"||encoder.encode(error.safeMessage).byteLength>512||error.retryable!==false||typeof error.providerExecutionEntered!=="boolean")return undefined;const code=error.code as RuntimeErrorCode;return{
 code,category:error.category as FailureCategory,safeMessage:error.safeMessage,retryable:false as const,
 providerExecutionEntered:error.providerExecutionEntered,orchestration:parseRuntimeOrchestrationEvidence(error.orchestration),
 diagnostic:parseAdrianTestDiagnostic(error.diagnostic,code),evidence:executionFailureEvidenceSchema.safeParse(error.evidence).data,
};}

/** A no-retry synchronous transport. Only uncertain outcomes after dispatch are ambiguous. */
export class RemoteProviderRuntime implements AgentRuntime{
 readonly kind:RuntimeProviderKind;private readonly legacyAdapter?:AgentProviderAdapter;private readonly config:ADTRuntimeConfiguration;private readonly explicitFetcher?:RuntimeFetcher;constructor(config:ADTRuntimeConfiguration,fetcher?:RuntimeFetcher,kind:RuntimeProviderKind="openai-agents",legacyAdapter?:AgentProviderAdapter){this.config=config;this.explicitFetcher=fetcher;this.kind=kind;this.legacyAdapter=legacyAdapter}
 private fetcher(){return this.explicitFetcher??fetch}
 private base(){if(!transportConfigured(this.config))throw failure("connection_unavailable","ADT Runtime is not configured.");let url:URL;try{url=new URL(this.config.baseUrl)}catch{throw failure("configuration_invalid","ADT Runtime URL is invalid.")}if(url.protocol!=="https:"&&!(["localhost","127.0.0.1","::1"].includes(url.hostname)))throw failure("configuration_invalid","ADT Runtime requires HTTPS.");return url.toString().replace(/\/$/,"")}
 private async wrappingKey(){
  if(this.config.wrappingPublicKey!==undefined){
   try{return await publicKey(this.config.wrappingPublicKey)}
   catch{throw failure("configuration_invalid","ADT Runtime wrapping key is invalid.",undefined,"wrapping_key_invalid")}
  }
  const {value,diagnostics}=await this.readiness("",nonce(),{requireAgentCapability:false,requireWrappingKey:false});
  try{return await this.readinessWrappingKey(record(value))}
  catch{
   throw failure("configuration_invalid","ADT Runtime advertised an invalid wrapping key.",diagnostics,"wrapping_key_invalid",
    undefined,undefined,undefined,{component:"adt_runtime",operation:"runtime_readiness",cause:"response_schema_invalid",outcome:"not_started"});
  }
 }
 private async readinessWrappingKey(wire:Record<string,unknown>){
  const pem=wire.credentialWrappingPublicKey;
  if(typeof pem!=="string"||pem.length>4096)throw new Error("wrapping_key_invalid");
  const parsed=await publicKey(pem);
  if(parsed.keyId!==wire.credentialWrappingKeyId)throw new Error("wrapping_key_invalid");
  return parsed;
 }
 async testSecurityProfile(profile:{id:string;endpointUrl:string;decisionTimeoutMs:number},credential:string){
  if(!configured(this.config))throw failure("connection_unavailable","ADT Runtime is not configured.");
  const wrapping=await this.wrappingKey();
  const readiness=await this.readiness(wrapping.keyId,nonce(),{requireAgentCapability:false}),readinessWire=record(readiness.value);
  const capabilities=readinessWire.capabilities as unknown[];
  const runtimeRevision=typeof readinessWire.runtimeRevision==="string"?readinessWire.runtimeRevision.slice(0,128):undefined;
  const runtimeReleaseRevision=Number.isInteger(readinessWire.runtimeReleaseRevision)&&Number(readinessWire.runtimeReleaseRevision)>=1&&
   Number(readinessWire.runtimeReleaseRevision)<=1_000_000?Number(readinessWire.runtimeReleaseRevision):undefined;
  if(!capabilities.includes(ADT_RUNTIME_ADRIAN_TEST_CAPABILITY))
   throw failure("security_unavailable","ADT Runtime does not support Security Profile tests.",readiness.diagnostics,"capability_unavailable",
    undefined,runtimeRevision,runtimeReleaseRevision);
  const requestId=nonce(),capability=ADT_RUNTIME_ADRIAN_TEST_CAPABILITY;
  const wrapped=await envelope(credential,wrapping.key,wrapping.keyId,`${ADT_RUNTIME_PROTOCOL}:${capability}:${requestId}`);
  const body=JSON.stringify({protocolVersion:ADT_RUNTIME_PROTOCOL,capability,requestId,profileId:profile.id,
   endpointUrl:profile.endpointUrl,decisionTimeoutMs:profile.decisionTimeoutMs,credential:wrapped});
  const headers=await signedHeaders(this.config.authSecret!,"POST",ADT_RUNTIME_SECURITY_TEST_PATH,body,nonce());
  const started=Date.now(),signal=AbortSignal.timeout(24_000);
  let response:Response;
  try{response=await this.fetcher()(this.base()+ADT_RUNTIME_SECURITY_TEST_PATH,{method:"POST",headers,body,signal,redirect:"manual"})}
  catch(error){
   const transport=transportError(error,signal);
   throw failure("connection_unavailable","ADT Runtime is unavailable.",{clientRequestId:requestId,elapsedMs:elapsed(started),...transport},
    "runtime_unavailable",undefined,runtimeRevision,runtimeReleaseRevision,{component:"worker",cause:transport.reason??"unknown"});
  }
  const diagnostics={clientRequestId:requestId,httpStatus:response.status,elapsedMs:elapsed(started),outcome:"response_received" as const};
  const unreadable=(cause:ExecutionFailureEvidence["cause"])=>failure("security_unavailable","Security enforcement is unavailable.",
   diagnostics,undefined,undefined,runtimeRevision,runtimeReleaseRevision,{component:"adt_runtime",cause,upstreamStatus:response.status});
  let value:unknown;
  try{value=await boundedJson(response)}
  catch(error){throw unreadable(error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable")}
  const wire=record(value),result=record(wire.result);
  if(response.ok&&wire.protocolVersion===ADT_RUNTIME_PROTOCOL&&wire.ok===true&&result.state==="ready")
   return{state:"ready" as const,runtimeRevision,runtimeReleaseRevision};
  const safe=parseSafeError(value);
  if(safe)throw new RemoteRuntimeFailure(safe.category,safe.safeMessage,diagnostics,safe.code,undefined,runtimeRevision,safe.diagnostic,
   runtimeReleaseRevision,safe.evidence);
  throw unreadable("response_schema_invalid");
 }
 async discoverMcp(server:{url:string;transport:"streamable-http"},credential?:string){
  const base=this.base(),path=ADT_RUNTIME_MCP_DISCOVER_PATH,started=Date.now();
  const wrapping=await this.wrappingKey(),requestId=nonce(),capability="mcp:streamable-http:discover";
  const wrapped=credential?await envelope(credential,wrapping.key,wrapping.keyId,`${ADT_RUNTIME_PROTOCOL}:${capability}:${requestId}`):undefined;
  const body=JSON.stringify({protocolVersion:ADT_RUNTIME_PROTOCOL,capability,requestId,server,...(wrapped?{credential:wrapped}:{})});
  const headers=await signedHeaders(this.config.authSecret!,"POST",path,body,nonce()),signal=AbortSignal.timeout(20_000);
  let response:Response;
  try{response=await this.fetcher()(base+path,{method:"POST",headers,body,redirect:"manual",signal})}
  catch(error){
   const diagnostics=transportError(error,signal);
   throw failure("connection_unavailable","The Worker could not reach Runtime for MCP discovery.",
    {clientRequestId:requestId,elapsedMs:elapsed(started),...diagnostics},undefined,undefined,undefined,undefined,
    diagnostics.reason?{cause:diagnostics.reason}:undefined);
  }
  const diagnostics={clientRequestId:requestId,elapsedMs:elapsed(started),httpStatus:response.status,outcome:"response_received" as const};
  let value:unknown;
  try{value=await boundedJson(response)}catch(error){
   throw failure("malformed_response","MCP discovery returned an unreadable response.",diagnostics,undefined,undefined,undefined,undefined,
    {cause:error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable"});
  }
  const wire=record(value);
  if(response.ok&&wire.protocolVersion===ADT_RUNTIME_PROTOCOL&&wire.ok===true&&Array.isArray(wire.result))return wire.result;
  const safe=parseSafeError(value);
  if(safe)throw failure(safe.category,safe.safeMessage,diagnostics,safe.code,undefined,undefined,undefined,safe.evidence);
  throw failure("malformed_response","MCP discovery returned an invalid response format.",diagnostics,undefined,undefined,undefined,undefined,{cause:"response_schema_invalid"});
 }
 private async readiness(expectedKeyId:string,requestNonce:string,options:{requireAgentCapability?:boolean;requireWrappingKey?:boolean}={}){
  const started=Date.now(),url=this.base()+ADT_RUNTIME_READINESS_PATH,signal=AbortSignal.timeout(5_000);
  const clientRequestId=await runtimeRequestId(requestNonce);
  const headers=await signedHeaders(this.config.authSecret!,"GET",ADT_RUNTIME_READINESS_PATH,"",requestNonce);
  const observed=(cause:ExecutionFailureEvidence["cause"],status?:number):ExecutionFailureEvidence=>({
   cause,operation:"runtime_readiness",component:status===undefined?"worker":"adt_runtime",outcome:"not_started",
   ...(status!==undefined?{upstreamStatus:status}:{}),
  });
  let response:Response;
  try{
   this.config.requestObserver?.("readiness");
   response=await this.fetcher()(url,{method:"GET",headers,signal,redirect:"manual"});
  }catch(error){
   const transport=transportError(error,signal);
   throw failure("connection_unavailable","ADT Runtime is unreachable.",{clientRequestId,elapsedMs:elapsed(started),...transport},
    undefined,undefined,undefined,undefined,observed(transport.reason??"unknown"));
  }
  const diagnostics={clientRequestId,httpStatus:response.status,elapsedMs:elapsed(started),outcome:"response_received" as const};
  let value:unknown;
  try{value=await boundedJson(response)}
  catch(error){
   throw failure("malformed_response","ADT Runtime readiness response could not be decoded.",diagnostics,"malformed_response",
    undefined,undefined,undefined,observed(error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable",response.status));
  }
  const wire=record(value);
  if(!response.ok){
   const safe=parseSafeError(value);
   if(safe)throw failure(safe.category,safe.safeMessage,diagnostics,safe.code,undefined,undefined,undefined,
    safe.evidence??observed("http_rejected",response.status));
   throw failure("malformed_response","ADT Runtime readiness error response is malformed.",diagnostics,"malformed_response",
    undefined,undefined,undefined,observed("response_schema_invalid",response.status));
  }
  if(wire.protocolVersion!==ADT_RUNTIME_PROTOCOL)throw failure("configuration_invalid","ADT Runtime protocol is incompatible.",diagnostics,"protocol_incompatible");
  const capabilities=wire.capabilities;
  if(!Array.isArray(capabilities)||capabilities.length>64||!capabilities.every(item=>typeof item==="string"&&item.length>0&&item.length<=128))
   throw failure("connection_unavailable","ADT Runtime readiness capabilities are invalid.",diagnostics,"capability_unavailable",
    undefined,undefined,undefined,observed("response_schema_invalid",response.status));
  if(options.requireAgentCapability!==false&&!capabilities.includes(this.kind))
   throw failure("connection_unavailable","ADT Runtime capability is unavailable.",diagnostics,"capability_unavailable");
  if(options.requireWrappingKey!==false&&wire.credentialWrappingKeyId!==expectedKeyId)
   throw failure("configuration_invalid","ADT Runtime credential wrapping key does not match.",diagnostics,"credential_invalid");
  return {value,diagnostics};
 }
 async validateLangGraph(plan:LangGraphAdvanceRequest["plan"]):Promise<void>{const wrapping=await this.wrappingKey();const readiness=await this.readiness(wrapping.keyId,nonce()),capabilities=record(readiness.value).capabilities as unknown[];if(!capabilities.includes("langgraph:graph"))throw failure("connection_unavailable","ADT Runtime LangGraph capability is unavailable.",readiness.diagnostics,"capability_unavailable");if(plan.nodes.some(node=>node.blockType==="approval")&&!capabilities.includes("langgraph:approval-interrupt"))throw failure("connection_unavailable","ADT Runtime Approval capability is unavailable.",readiness.diagnostics,"capability_unavailable");if(plan.nodes.some(node=>node.blockType==="agent"&&node.blockVersion===2)&&!capabilities.includes("langgraph:context-selection"))throw failure("connection_unavailable","ADT Runtime Workflow context capability is unavailable.",readiness.diagnostics,"capability_unavailable")}
 async advanceLangGraph(input:LangGraphAdvanceRequest,validation:{validated?:boolean}={}):Promise<LangGraphAdvanceResult>{const graphCapability="langgraph:graph";if(!validation.validated)await this.validateLangGraph(input.plan);const requestId=(await digest(`${input.runId}:langgraph`)).slice(0,43),body=JSON.stringify({protocolVersion:ADT_RUNTIME_PROTOCOL,capability:graphCapability,requestId,...input}),headers=await signedHeaders(this.config.authSecret!,"POST",ADT_RUNTIME_LANGGRAPH_PATH,body,nonce()),started=Date.now();let response:Response;try{this.config.requestObserver?.("langgraph_execution");response=await this.fetcher()(this.base()+ADT_RUNTIME_LANGGRAPH_PATH,{method:"POST",headers,body,signal:AbortSignal.timeout(ADT_RUNTIME_LANGGRAPH_TIMEOUT_MS)})}catch(error){throw failure("provider_unavailable","ADT Runtime LangGraph execution is temporarily unavailable.",{clientRequestId:requestId,elapsedMs:Date.now()-started,...transportError(error)})}const diagnostics={clientRequestId:requestId,httpStatus:response.status,elapsedMs:Date.now()-started,outcome:"response_received" as const};let value;try{value=await boundedJson(response)}catch(error){throw failure("malformed_response","ADT Runtime LangGraph response is malformed.",diagnostics,
 undefined,undefined,undefined,undefined,{cause:error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable",upstreamStatus:response.status})}const wire=record(value),result=record(wire.result),states=["admission_required","approval_required","advanced","completed","pending","failed","cancelled","execution_limit","graph_failure"];if(response.ok&&wire.protocolVersion===ADT_RUNTIME_PROTOCOL&&wire.ok===true&&states.includes(String(result.state))&&(result.state!=="approval_required"||validApprovalResult(result))&&(result.outputText===undefined||typeof result.outputText==="string")&&(result.frontier===undefined||(Array.isArray(result.frontier)&&result.frontier.length<=3&&result.frontier.every(value=>value&&typeof value.nodeId==="string"&&typeof value.activationId==="string")))&&(result.safeMessage===undefined||typeof result.safeMessage==="string")&&(result.retryAfterMs===undefined||(typeof result.retryAfterMs==="number"&&Number.isFinite(result.retryAfterMs)&&result.retryAfterMs>=1000&&result.retryAfterMs<=900000)))return result as LangGraphAdvanceResult;const safe=parseSafeError(value);if(safe)throw failure(safe.category,safe.safeMessage,diagnostics,safe.code,safe.orchestration,undefined,undefined,safe.evidence);
 throw failure("malformed_response","ADT Runtime LangGraph response is malformed.",diagnostics,undefined,undefined,undefined,undefined,
 {cause:"response_schema_invalid",upstreamStatus:response.status})}
 async diagnose(): Promise<ADTRuntimeDiagnostic> {
  const started = Date.now();
  const empty: ADTRuntimeDiagnostic = {
   configured: false, reachable: false, authenticationAccepted: null, protocolCompatible: false,
   capabilityAvailable: false, graphCapabilityAvailable: false, adrianSecurityCapabilityAvailable: false,
   adrianSecurityTestCapabilityAvailable: false, wrappingKeyMatches: false, redeployTargets: [], elapsedMs: 0,
  };
  if (!configured(this.config)) return empty;
  try {
   const { value, diagnostics } = await this.readiness("", nonce(), { requireAgentCapability: false, requireWrappingKey: false });
   const wire = record(value), capabilities = wire.capabilities as unknown[];
   const wrapping = await (this.config.wrappingPublicKey !== undefined ? this.wrappingKey() : this.readinessWrappingKey(wire)).catch(() => null);
   return {
    ...empty, configured: true, reachable: true, authenticationAccepted: true, protocolCompatible: true, readinessAccepted: true,
    capabilityAvailable: capabilities.includes(this.kind), graphCapabilityAvailable: capabilities.includes("langgraph:graph"),
    adrianSecurityCapabilityAvailable: capabilities.includes(ADT_RUNTIME_ADRIAN_SECURITY_CAPABILITY),
    adrianSecurityTestCapabilityAvailable: capabilities.includes(ADT_RUNTIME_ADRIAN_TEST_CAPABILITY),
    wrappingKeyMatches: wrapping !== null && wire.credentialWrappingKeyId === wrapping.keyId,
    redeployTargets: parseRuntimeRedeployTargets(wire.redeployTargets, capabilities),
    runtimeRevision: typeof wire.runtimeRevision === "string" ? wire.runtimeRevision.slice(0, 128) : undefined,
    runtimeReleaseRevision: Number.isInteger(wire.runtimeReleaseRevision) && Number(wire.runtimeReleaseRevision) >= 1 &&
     Number(wire.runtimeReleaseRevision) <= 1_000_000 ? Number(wire.runtimeReleaseRevision) : undefined,
    httpStatus: diagnostics.httpStatus, elapsedMs: Date.now() - started,
   };
  } catch (error) {
   const failure = error instanceof RemoteRuntimeFailure?error:undefined, httpStatus = failure?.transportDiagnostics?.httpStatus;
   const code = failure?.runtimeCode;
   return {
    ...empty, configured: true, reachable: httpStatus !== undefined, httpStatus, elapsedMs: Date.now() - started, readinessAccepted: false,
    ...(failure?.executionEvidence?{readinessFailure:failure.executionEvidence}:{}),
    readinessRequestId:failure?.transportDiagnostics?.clientRequestId,
    authenticationAccepted: code === "runtime_authentication_failed" ? false :
     code === "runtime_unavailable" || code === "capability_unavailable" ||
     (code === "protocol_incompatible" && httpStatus === 409) ? true : null,
    protocolCompatible: code === "runtime_unavailable" || code === "capability_unavailable",
   };
  }
 }
 async diagnoseExecutionPath():Promise<ExecutionPathDiagnostic>{
  const names:ExecutionPathTarget[]=["checkpoint","graph-node","artifact-search"];
  const empty=(target:ExecutionPathTarget,code:ExecutionPathDiagnosticResult["failureCode"]="not_configured"):ExecutionPathDiagnosticResult=>
   ({target,configured:Boolean(this.config.diagnosticTargets?.[target]),responseReceived:false,authorityAccepted:null,backendAvailable:null,elapsedMs:0,failureCode:code});
  const result=(state:ExecutionPathDiagnosticState,code?:ExecutionPathDiagnosticResult["failureCode"],
   diagnostic?:ExecutionPathDiagnostic["diagnostic"]):ExecutionPathDiagnostic=>
   ({state,results:names.map(target=>empty(target,code)),...(diagnostic?{diagnostic}:{})});
  const stateOf=(code:string|undefined,category:FailureCategory,unreachable=false):ExecutionPathDiagnosticState=>
   code==="runtime_authentication_failed"?"authentication_rejected":code==="protocol_incompatible"?"protocol_incompatible":
   code==="runtime_unavailable"?"runtime_unavailable":category==="malformed_response"?"malformed_response":unreachable?"unreachable":"configuration_invalid";
  if(!transportConfigured(this.config))return result("not_configured");
  let ready;
  try{ready=await this.readiness("",nonce(),{requireAgentCapability:false,requireWrappingKey:false})}
  catch(error){
   if(!(error instanceof RemoteRuntimeFailure))return result("configuration_invalid",undefined,{stage:"readiness"});
   const transport=error.transportDiagnostics,state=stateOf(error.runtimeCode,error.category,
    transport?.outcome==="network_error"||transport?.outcome==="timeout");
   return result(state,state==="malformed_response"?"malformed_response":transport?.outcome==="timeout"?"timeout":"network_error",
    {stage:"readiness",requestId:transport?.clientRequestId,runtimeCode:error.runtimeCode,cause:error.executionEvidence?.cause??transport?.reason,
     httpStatus:transport?.httpStatus,elapsedMs:transport?.elapsedMs});
  }
  const capabilities=record(ready.value).capabilities as unknown[];
  if(!capabilities.includes(ADT_RUNTIME_EXECUTION_PATH_DIAGNOSTIC_CAPABILITY))return result("unsupported","unsupported");
  const capability=capabilities.includes(ADT_RUNTIME_EXECUTION_PATH_EVIDENCE_CAPABILITY)?
   ADT_RUNTIME_EXECUTION_PATH_EVIDENCE_CAPABILITY:ADT_RUNTIME_EXECUTION_PATH_DIAGNOSTIC_CAPABILITY;
  const selected=names.filter(target=>this.config.diagnosticTargets?.[target]);
  if(!this.config.diagnosticAuthority)return result("configuration_invalid",undefined,{stage:"preparation"});
  const requestId=nonce();
  let body:string,headers:Awaited<ReturnType<typeof signedHeaders>>;
  try{
   const targets=Object.fromEntries(await Promise.all(selected.map(async target=>[target,{
    url:this.config.diagnosticTargets![target]!,authority:await this.config.diagnosticAuthority!(target)}])));
   body=JSON.stringify({protocolVersion:ADT_RUNTIME_PROTOCOL,capability,requestId,targets});
   headers=await signedHeaders(this.config.authSecret,"POST",ADT_RUNTIME_EXECUTION_PATH_DIAGNOSTIC_PATH,body,requestId);
  }catch{return result("configuration_invalid",undefined,{stage:"preparation",requestId})}
  const started=Date.now(),signal=AbortSignal.timeout(20_000);
  let response:Response;
  try{
   response=await this.fetcher()(this.base()+ADT_RUNTIME_EXECUTION_PATH_DIAGNOSTIC_PATH,{method:"POST",headers,body,signal,redirect:"manual"});
  }catch(error){
   const cause=signal.aborted?"timeout":classifyTransportException(error).reason;
   return result("unreachable",cause==="timeout"?"timeout":"network_error",{stage:"dispatch",requestId,cause,elapsedMs:elapsed(started)});
  }
  const observe=(cause?:ExecutionFailureEvidence["cause"],runtimeCode?:string)=>({stage:"response" as const,
   requestId,cause,runtimeCode,httpStatus:response.status,elapsedMs:elapsed(started)});
  let value:unknown;
  try{value=await readResponseJson(response,32_768)}
  catch(error){return result("malformed_response","malformed_response",observe(error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable"))}
  const wire=record(value),results=wire.results;
  if(!response.ok){
   const safe=parseSafeError(value);
   if(safe){const state=stateOf(safe.code,safe.category);return result(state,state==="malformed_response"?"malformed_response":"network_error",
    observe(safe.evidence?.cause??"http_rejected",safe.code))}
   return result("malformed_response","malformed_response",observe("response_schema_invalid"));
  }
  if(wire.protocolVersion!==ADT_RUNTIME_PROTOCOL||wire.ok!==true||!Array.isArray(results)||results.length>selected.length||
     !results.every(item=>validExecutionPathResult(item)&&selected.includes(item.target))||
     new Set(results.map(item=>item.target)).size!==results.length)
   return result("malformed_response","malformed_response",observe("response_schema_invalid"));
  const received=new Map((results as ExecutionPathDiagnosticResult[]).map(item=>[item.target,item]));
  return {state:"available",results:names.map(target=>received.get(target)??empty(target)),diagnostic:observe()};
 }
 async discoverProviderModels(configuration:unknown,credential?:string):Promise<string[]>{
  const policy=requireProviderConnectionType("ollama-chat");let safeConfiguration;try{safeConfiguration=normalizeProviderSafeConfiguration(policy,configuration)!;if(safeConfiguration.authMode==="bearer"?typeof credential!=="string"||!credential.trim()||credential.length>8192:credential!==undefined)throw Error()}catch{throw failure("configuration_invalid","Ollama commissioning configuration is invalid.")}
  const wrapping=await this.wrappingKey();
  const ready=await this.readiness(wrapping.keyId,nonce(),{requireAgentCapability:false}),capabilities=record(ready.value).capabilities as string[];
  if(!capabilities.includes("provider-model-discovery")||!capabilities.includes("ollama-chat"))throw failure("connection_unavailable","ADT Runtime provider model discovery capability is unavailable.",ready.diagnostics,"capability_unavailable");
  const requestId=nonce(),path="/v1/providers/models",capability="provider-model-discovery",wrapped=credential===undefined?undefined:await envelope(credential,wrapping.key,wrapping.keyId,`${ADT_RUNTIME_PROTOCOL}:${capability}:ollama-chat:${requestId}`),body=JSON.stringify({protocolVersion:ADT_RUNTIME_PROTOCOL,capability,provider:"ollama-chat",requestId,configuration:safeConfiguration,...(wrapped?{credential:wrapped}:{})}),headers=await signedHeaders(this.config.authSecret!,"POST",path,body,requestId);
  const started=Date.now(),signal=AbortSignal.timeout(21_000);
  const evidenceFor=(cause:ExecutionFailureEvidence["cause"],upstreamStatus?:number):ExecutionFailureEvidence=>({
   component:"adt_runtime",operation:"provider_discovery",cause,...(upstreamStatus!==undefined?{upstreamStatus}:{}),
  });
  let response:Response;
  try{response=await this.fetcher()(this.base()+path,{method:"POST",headers,body,redirect:"manual",signal})}
  catch(error){
   const transport=transportError(error,signal);
   const diagnostics={clientRequestId:requestId,elapsedMs:elapsed(started),...transport};
   throw failure(transport.outcome==="timeout"?"provider_timeout":"provider_unavailable",
    "Runtime provider model discovery is temporarily unavailable.",diagnostics,undefined,undefined,undefined,undefined,
    evidenceFor(transport.reason??"unknown"));
  }
  const diagnostics={clientRequestId:requestId,elapsedMs:elapsed(started),httpStatus:response.status,outcome:"response_received" as const};
  let value:unknown;
  try{value=await boundedJson(response)}catch(error){
   throw failure("malformed_response","Runtime model discovery returned an unreadable response.",diagnostics,undefined,undefined,undefined,undefined,
    evidenceFor(error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable",response.status));
  }
  const wire=record(value),models=record(wire.result).models;
  if(response.ok&&wire.protocolVersion===ADT_RUNTIME_PROTOCOL&&wire.ok===true&&Array.isArray(models)&&models.length<=256&&models.every(model=>typeof model==="string"&&model.length>0&&model.length<=120&&!/[\s\x00-\x1f\x7f]/.test(model))&&new Set(models).size===models.length)return models as string[];
  const safe=parseSafeError(value);
  if(safe)throw failure(safe.category,safe.safeMessage,diagnostics,safe.code,undefined,undefined,undefined,
   safe.evidence?{...evidenceFor(safe.evidence.cause),...safe.evidence}:evidenceFor("http_rejected",response.status));
  throw failure("malformed_response","Runtime model discovery returned an invalid response.",diagnostics,undefined,undefined,undefined,undefined,
   evidenceFor(response.ok?"response_schema_invalid":"unexpected_http_status",response.status));
 }
 async agentOperation(path:string,payload:Record<string,unknown>,credential?:string):Promise<unknown>{
  const operation=path===AGENT_PROGRESS_PATH?"model_progression":path===AGENT_TOOL_PATH?"tool_execution":path===AGENT_SECURITY_PATH?"security_decision":undefined;
  if(!operation)throw Error("agent_operation_invalid");
  const requestId=crypto.randomUUID(),started=Date.now(),capability=AGENT_PROGRESS_CAPABILITY;
  const prepared=():AgentOperationDiagnostics=>({operation,stage:"preparation" as const,clientRequestId:requestId,outcome:"not_dispatched" as const,elapsedMs:elapsed(started)});
  let url:string;
  try{url=this.base()+path}catch(error){
   if(!(error instanceof RemoteRuntimeFailure))throw error;
   throw new AgentOperationFailure(error.category,error.safeMessage,prepared(),false);
  }
  let wrapping;
  try{
   wrapping=await this.wrappingKey();
   const ready=await this.readiness(wrapping.keyId,nonce(),{requireAgentCapability:false});
   if(!(record(ready.value).capabilities as string[]).includes(capability))throw failure("configuration_invalid","Runtime Agent progression capability is unavailable.",ready.diagnostics,"capability_unavailable");
  }catch(error){
   const remote=error instanceof RemoteRuntimeFailure?error:undefined,diagnostics=remote?.transportDiagnostics;
   const runtimeCode=agentOperationDiagnosticsSchema.shape.runtimeCode.safeParse(remote?.runtimeCode).data;
   const stage=runtimeCode==="wrapping_key_invalid"&&!diagnostics?"preparation":"readiness";
   throw new AgentOperationFailure(remote?.category??"internal_error",remote?.safeMessage||"ADT Runtime readiness could not be established.",{
    ...prepared(),...diagnostics,stage,runtimeCode,
    ...(remote?.executionEvidence?{execution:remote.executionEvidence}:{}),
   },false);
  }
  let init:RequestInit,signal:AbortSignal;
  try{
   const wrapped=credential?await envelope(credential,wrapping.key,wrapping.keyId,`${ADT_RUNTIME_PROTOCOL}:${capability}:${requestId}`):undefined;
   const body=JSON.stringify({...payload,protocolVersion:ADT_RUNTIME_PROTOCOL,capability,requestId,credential:wrapped});
   if(encoder.encode(body).byteLength>1_100_000)throw failure("configuration_invalid","Agent request exceeds its bound.");
   const timeoutMs=operation==="model_progression"?Math.min(930_000,Number(record(payload.request).timeoutMs)+30_000):operation==="security_decision"?65_000:30_000;
   if(!Number.isInteger(timeoutMs)||timeoutMs<=0)throw failure("configuration_invalid","Agent request deadline is invalid.");
   const headers=await signedHeaders(this.config.authSecret!,"POST",path,body,requestId);
   signal=AbortSignal.timeout(timeoutMs);
   // workerd accepts only "follow" and "manual". Keep signed requests on the configured origin.
   init={method:"POST",headers,body,redirect:"manual",signal};
  }catch(error){
   throw new AgentOperationFailure("configuration_invalid",error instanceof RemoteRuntimeFailure?error.safeMessage:"Agent request could not be prepared.",prepared(),false);
  }
  const dispatched=Date.now();
  let response:Response;
  try{response=await this.fetcher()(url,init)}catch(error){
   const transport=transportError(error,signal);
   const local=transport.reason!==undefined&&(isLocalRuntimeTransportRejection(transport.reason)||transport.reason==="platform_subrequest_limit");
   throw new AgentOperationFailure(local?"provider_unavailable":"provider_start_ambiguous",
    local?"The Worker rejected the Agent request before it could be dispatched.":"Agent operation outcome is uncertain.",
    {...transport,operation,stage:"dispatch",clientRequestId:requestId,elapsedMs:elapsed(dispatched),...(local?{outcome:"not_dispatched" as const}:{})},!local);
  }
  const received=():AgentOperationDiagnostics=>({operation,stage:"response" as const,clientRequestId:requestId,outcome:"response_received" as const,elapsedMs:elapsed(dispatched),...(response.status>=100&&response.status<=599?{httpStatus:response.status}:{})});
  if(response.status>=300&&response.status<400){
   await response.body?.cancel().catch(()=>undefined);
   throw new AgentOperationFailure("provider_start_ambiguous","ADT Runtime returned an unexpected redirect.",{...received(),runtimeCode:"unexpected_redirect"},true);
  }
  const malformed=(cause:ExecutionFailureEvidence["cause"]="response_schema_invalid")=>new AgentOperationFailure("provider_start_ambiguous",
   "Agent operation returned an invalid outcome.",{...received(),runtimeCode:"malformed_response",
    execution:{component:"adt_runtime",cause,outcome:"unconfirmed"}},true);
  let wire:Record<string,unknown>;
  try{wire=record(await boundedJson(response))}catch(error){
   throw malformed(error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable");
  }
  if(response.ok&&wire.protocolVersion===ADT_RUNTIME_PROTOCOL&&wire.ok===true){
   if(operation==="model_progression"&&!modelProgressResultSchema.safeParse(wire.result).success)throw malformed();
   return wire.result;
  }
  const safe=!response.ok?parseSafeError(wire):undefined;
  const runtimeCode=agentOperationDiagnosticsSchema.shape.runtimeCode.safeParse(safe?.code).data;
  if(!safe||!runtimeCode||!safe.safeMessage.trim())throw malformed();
  const explicitAmbiguity=record(wire.error).ambiguous;
  if(explicitAmbiguity!==undefined&&typeof explicitAmbiguity!=="boolean")throw malformed();
  if(operation==="model_progression"&&explicitAmbiguity===true&&!safe.providerExecutionEntered)throw malformed();
  const rejectedBeforeOperation=["credential_invalid","runtime_authentication_failed","invalid_request","unsupported_operation","protocol_incompatible","runtime_unavailable"].includes(runtimeCode);
  const ambiguous=operation==="model_progression"?
   safe.providerExecutionEntered&&(explicitAmbiguity!==false||safe.category==="provider_start_ambiguous"):
   explicitAmbiguity??!rejectedBeforeOperation;
  const category=ambiguous&&operation==="model_progression"?"provider_start_ambiguous":!ambiguous&&safe.category==="provider_start_ambiguous"?"provider_unavailable":safe.category;
  throw new AgentOperationFailure(category,safe.safeMessage,{...received(),runtimeCode,execution:safe.evidence,
   ...(operation==="model_progression"?{providerExecutionEntered:safe.providerExecutionEntered}:{})},ambiguous);
 }
 async start(invocation:AdapterInvocation):Promise<AdapterResult>{
  const policy=requireProviderConnectionType(this.kind),connection=invocation.connection;
  if(invocation.tools?.some(grant=>isAdtDataTool(typeof grant==="string"?grant:grant.type==="builtin"?grant.name:"")))throw failure("configuration_invalid","Native ADT data tools require durable journaled Agent execution.");
  if(connection.adapter!==this.kind||!connection.enabled||(policy.endpoint!==undefined&&connection.endpoint!==policy.endpoint)||(policy.model.required&&!connection.defaultModel?.trim()))throw failure("configuration_invalid","The Runtime provider connection is invalid.");
  const requiredCredential=()=>{const value=connection.credential;if(typeof value!=="string"||!value.trim()||value.length>8192)throw failure("connection_unavailable","Connection is not configured.");return value};
  let credential:string|undefined;
  if(this.kind!=="openai-agents"&&(invocation.tools?.length||invocation.authorizedMcpTools?.length||invocation.runtimeSecurity))throw failure("configuration_invalid","This provider does not support tools or Runtime security.");
  let providerFields:Record<string,unknown>,timeoutMs:number;
  try{
   timeoutMs=providerExecutionTimeoutMs(this.kind,invocation.providerOptions)!;
   switch(this.kind){
    case "ollama-chat":{const configuration=normalizeProviderSafeConfiguration(policy,connection.providerConfiguration)!;if(configuration.authMode==="bearer")credential=requiredCredential();else if(connection.credential!==undefined)throw failure("configuration_invalid","Unauthenticated Ollama cannot receive a credential.");providerFields={model:connection.defaultModel!,configuration,options:ollamaChatOptionsSchema.parse(invocation.providerOptions??{})};break}
    case "openai-agents":credential=requiredCredential();openAIAgentsOptionsSchema.parse(invocation.providerOptions??{});providerFields={};break;
    case "anthropic-messages":credential=requiredCredential();providerFields={model:connection.defaultModel!,options:anthropicMessagesOptionsSchema.parse(invocation.providerOptions??{}),configuration:normalizeProviderSafeConfiguration(policy,connection.providerConfiguration)};break;
    case "work-iq-rest":credential=requiredCredential();providerFields={options:workIqRestOptionsSchema.parse(invocation.providerOptions??{})};break;
   }
  }catch(error){if(error instanceof RemoteRuntimeFailure)throw error;throw failure("configuration_invalid","The Runtime provider options are invalid.")}
  const wrapping=await this.wrappingKey();
  const readiness=await this.readiness(wrapping.keyId,nonce(),{requireAgentCapability:false}),capabilities=record(readiness.value).capabilities as string[],generic=capabilities.includes(ADT_RUNTIME_PROVIDER_CAPABILITY);
  if(!generic&&this.kind!=="openai-agents"){
   // Only authenticated, compatible, valid old readiness authorizes the release bridge.
   if(!["anthropic-messages","work-iq-rest"].includes(this.kind)||!this.legacyAdapter||this.legacyAdapter.kind!==this.kind)throw failure("connection_unavailable","ADT Runtime provider capability is unavailable.",readiness.diagnostics,"capability_unavailable");
   return this.legacyAdapter.start(invocation);
  }
  if(!capabilities.includes(this.kind))throw failure("connection_unavailable","ADT Runtime provider capability is unavailable.",readiness.diagnostics,"capability_unavailable");
  if(this.kind==="openai-agents"){
   const options=openAIAgentsOptionsSchema.parse(invocation.providerOptions??{}),executionTimeoutSeconds=agentExecutionTimeoutSeconds(options),customTimeout=executionTimeoutSeconds!==AGENT_EXECUTION_TIMEOUT_DEFAULT_SECONDS;
   if(invocation.runtimeSecurity&&!capabilities.includes(ADT_RUNTIME_ADRIAN_SECURITY_CAPABILITY))throw failure("security_unavailable","ADT Runtime does not support Adrian security enforcement.",readiness.diagnostics,"capability_unavailable");
   if(customTimeout&&!capabilities.includes(ADT_RUNTIME_TIMEOUT_CAPABILITY))throw failure("configuration_invalid","ADT Runtime does not support the configured Agent execution timeout.",readiness.diagnostics,"capability_unavailable");
   if(invocation.tools?.some(tool=>tool==="artifact_search"||(typeof tool!=="string"&&tool.type==="builtin"))&&!capabilities.includes("tool:artifact-search"))throw failure("configuration_invalid","ADT Runtime does not support the configured Agent tool.",readiness.diagnostics,"capability_unavailable");
   if(invocation.authorizedMcpTools?.length&&!capabilities.includes(ADT_RUNTIME_MCP_CALL_CAPABILITY))throw failure("configuration_invalid","ADT Runtime does not support MCP tool calls.",readiness.diagnostics,"capability_unavailable");
   let toolGateway:undefined|{url:string;authority:string};
   if(invocation.tools?.some(tool=>tool==="artifact_search"||(typeof tool!=="string"&&tool.type==="builtin"))){if(!this.config.toolGatewayUrl||!this.config.toolAuthority)throw failure("configuration_invalid","Artifact search gateway is not configured.");toolGateway={url:this.config.toolGatewayUrl,authority:await this.config.toolAuthority(invocation)}}
   providerFields={model:invocation.connection.defaultModel!,options:Object.fromEntries(Object.entries(options).filter(([key])=>key!=="executionTimeoutSeconds")),...(capabilities.includes(ADT_RUNTIME_TIMEOUT_CAPABILITY)?{executionTimeoutMs:executionTimeoutSeconds*1000}:{}),tools:invocation.tools?.some(tool=>tool==="artifact_search"||(typeof tool!=="string"&&tool.type==="builtin"))?["artifact_search"]:[],...(toolGateway?{toolGateway}:{}),mcpTools:await Promise.all((invocation.authorizedMcpTools??[]).map(async grant=>({...grant,credential:grant.credential?await envelope(grant.credential,wrapping.key,wrapping.keyId,`${ADT_RUNTIME_PROTOCOL}:openai-agents:${invocation.idempotencyKey}:mcp:${grant.alias}`):undefined}))),...(invocation.runtimeSecurity?{runtimeSecurity:{provider:"adrian",profileId:invocation.runtimeSecurity.profileId,endpointUrl:invocation.runtimeSecurity.endpointUrl,decisionTimeoutMs:invocation.runtimeSecurity.decisionTimeoutMs,credential:await envelope(invocation.runtimeSecurity.credential,wrapping.key,wrapping.keyId,`${ADT_RUNTIME_PROTOCOL}:openai-agents:${invocation.idempotencyKey}:security:adrian`)}}:{})};
  }
  const requestId=(await digest(invocation.idempotencyKey)).slice(0,43),path=generic?ADT_RUNTIME_PROVIDER_EXECUTE_PATH:ADT_RUNTIME_EXECUTE_PATH;
  const wrapped=credential===undefined?undefined:await envelope(credential,wrapping.key,wrapping.keyId,`${ADT_RUNTIME_PROTOCOL}:${this.kind}:${invocation.idempotencyKey}`);
  const body=JSON.stringify({protocolVersion:ADT_RUNTIME_PROTOCOL,capability:this.kind,requestId,idempotencyKey:invocation.idempotencyKey,agentName:invocation.agentName,instructions:invocation.masterPrompt,input:invocation.inputText,...(this.kind==="ollama-chat"&&invocation.outputSchema?{outputSchema:invocation.outputSchema}:{}),...providerFields,...(wrapped?{credential:wrapped}:{})});
  if(encoder.encode(body).byteLength>1_100_000)throw failure("configuration_invalid","Runtime request exceeds the permitted size.");
  const headers=await signedHeaders(this.config.authSecret!,"POST",path,body,requestId),started=Date.now();
  const signal=AbortSignal.timeout(timeoutMs+ADT_RUNTIME_TRANSPORT_ALLOWANCE_MS);
  let response:Response,value:unknown;
  try{response=await this.fetcher()(this.base()+path,{method:"POST",headers,body,signal,redirect:"manual"})}
  catch(error){
   const transport=transportError(error,signal);
   throw failure("provider_start_ambiguous","ADT Runtime execution outcome is unknown.",
    {clientRequestId:requestId,elapsedMs:elapsed(started),...transport},undefined,undefined,undefined,undefined,
    {component:"worker",cause:transport.reason??"unknown",outcome:"unconfirmed"});
  }
  const diagnostics={clientRequestId:requestId,httpStatus:response.status,elapsedMs:elapsed(started),outcome:"response_received" as const};
  const unconfirmed=(cause:ExecutionFailureEvidence["cause"])=>failure("provider_start_ambiguous","ADT Runtime execution response is ambiguous.",
   diagnostics,undefined,undefined,undefined,undefined,{component:"adt_runtime",cause,upstreamStatus:response.status,outcome:"unconfirmed"});
  if(response.status>=300&&response.status<400){
   void response.body?.cancel().catch(()=>undefined);
   throw unconfirmed("unexpected_http_status");
  }
  try{value=await boundedJson(response)}
  catch(error){throw unconfirmed(error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable")}
  const wire=record(value),result=record(wire.result);
  if(response.ok&&wire.protocolVersion===ADT_RUNTIME_PROTOCOL&&wire.ok===true&&result.state==="completed"&&typeof result.outputText==="string"&&encoder.encode(result.outputText).byteLength<=MAX_OUTPUT_BYTES)return{state:"completed",outputText:result.outputText,transportDiagnostics:diagnostics};
  const safe=!response.ok?parseSafeError(value):undefined;
  if(safe){
   // Runtime never retries. Preserve the control plane's existing Anthropic/Work IQ
   // category-based retry policy for known provider results (for example HTTP 429).
   if(this.kind!=="openai-agents"&&safe.code==="execution_failed")throw Object.assign(new Error(safe.category),{category:safe.category,safeMessage:safe.safeMessage,transportDiagnostics:diagnostics,runtimeCode:safe.code,executionEvidence:safe.evidence});
   throw failure(safe.category,safe.safeMessage,diagnostics,safe.code,undefined,undefined,undefined,safe.evidence);
  }
  throw unconfirmed("response_schema_invalid");
 }

 async check():Promise<never>{throw failure("configuration_invalid","The Agents runtime does not expose asynchronous tasks.")}async cancel(){return "unsupported" as const}
}

/** Compatibility export for existing orchestration and diagnostic callers. */
export class RemoteOpenAIAgentsRuntime extends RemoteProviderRuntime {}
