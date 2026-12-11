import { normalizeCodexPlan, type CodexPlan } from "./agent-plan.js";
import { parseCodexToolCall, type CodexDelivery, type CodexResources, type CodexToolCall, type CodexToolResult } from "./agent-resources-contract.js";
import type { RunnerFailureCause, RunnerFailureEvidence, RunnerJobDiagnostic } from "./runner-failure-contract.js";
import {spawn,type ChildProcessWithoutNullStreams} from "node:child_process";
import {STATUS_CODES} from "node:http";
import {createInterface,type Interface} from "node:readline";
import {randomBytes} from "node:crypto";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";

export interface AccountSnapshot {connected:boolean;authMode?:string;planType?:string;runtime:"app-server-ready"}
export interface DeviceCeremony {loginId:string;verificationUrl:string;userCode:string}
export type CodexTestFailureReason="codex_not_connected"|"app_server_unavailable"|"thread_start_failed"|"turn_start_failed"|"turn_failed"|"timeout"|"unexpected_output"|"unexpected_tool_activity"|"test_in_progress";
export const APP_SERVER_REQUEST_TIMEOUT_MS=8_000;
export type AppServerStartupCategory="ready"|"spawn_failed"|"process_exited"|"initialize_timeout"|"initialize_rpc_error"|"stdin_failure"|"stdout_closed"|"unknown";
export interface AppServerStartupDiagnostic{category:AppServerStartupCategory;elapsedMs:number;exitCode?:number;signal?:string;stderrTail:string[]}
export const APP_SERVER_STDERR_MAX_LINES=12,APP_SERVER_STDERR_MAX_LINE=512,APP_SERVER_SHUTDOWN_MS=5_000;
export function sanitizeAppServerStderr(value:string){return value.replace(/\x1B(?:[@-_][0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g,"").replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g,"").replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/ig,"$1[REDACTED]@").replace(/\bbearer\s+[^\s,;"']+/ig,"Bearer [REDACTED]").replace(/(["']?(?:api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|credential)s?["']?\s*[:=]\s*)["']?[^\s,;}"']+["']?/ig,"$1[REDACTED]").slice(0,APP_SERVER_STDERR_MAX_LINE)}
export function preserveStartupDiagnostic(current:AppServerStartupDiagnostic,category:AppServerStartupCategory,elapsedMs:number,details:Partial<AppServerStartupDiagnostic>={}){return current.category==="unknown"?{...current,...details,category,elapsedMs:Math.max(0,elapsedMs)}:current}
export type CodexTestResult={ok:true;durationMs:number}|{ok:false;reason:CodexTestFailureReason;evidence?:RunnerFailureEvidence};
export function codexTestResponse(result:CodexTestResult,includeEvidence:boolean){
 return result.ok||includeEvidence?result:{ok:false as const,reason:result.reason};
}
export interface SafeCodexModel{id:string;threadModel:string;displayName:string;isDefault:boolean;defaultReasoningEffort:string;supportedReasoningEfforts:{reasoningEffort:string;description:string}[]}
export type WorkflowLifecycleEvent={event:"thread_started"|"turn_started"|"turn_start_ambiguous"|"turn_start_reconciled"|"transport_failure";category?:"rpc_rejection"|"request_timeout"|"transport_loss"|"invalid_response";elapsedMs:number};
export type WorkflowTurnResult={ok:true;outputText:string;threadId:string;turnId:string;delivery?:CodexDelivery}|{ok:false;reason:"runner_restarted"|"thread_start_failed"|"turn_start_failed"|"turn_start_ambiguous"|"turn_failed"|"interaction_required"|"output_too_large"|"conversation_unavailable";threadId?:string;turnId?:string;diagnostic?:RunnerJobDiagnostic};
const EXECUTOR_SHELL_NAMES=["PATH","LANG","LC_ALL","TERM","HTTP_PROXY","HTTPS_PROXY","ALL_PROXY","NO_PROXY"] as const;
export function executorShellEnvironment(environment:NodeJS.ProcessEnv=process.env){const safe:Record<string,string>={HOME:"/nonexistent",XDG_CONFIG_HOME:"/nonexistent",XDG_DATA_HOME:"/nonexistent",GIT_CONFIG_NOSYSTEM:"1",GIT_TERMINAL_PROMPT:"0"};for(const name of EXECUTOR_SHELL_NAMES){const value=environment[name]??environment[name.toLowerCase()];if(!value||value.length>2048)continue;if(name.endsWith("PROXY")&&name!=="NO_PROXY"){try{const url=new URL(value);if(url.protocol!=="http:"||url.username||url.password)continue}catch{continue}}safe[name]=value}return safe}
export function executorCodexConfigOverrides(environment:NodeJS.ProcessEnv=process.env){const safe=executorShellEnvironment(environment),set=Object.entries(safe).map(([key,value])=>`${JSON.stringify(key)}=${JSON.stringify(value)}`).join(","),sqliteHome=environment.CODEX_SQLITE_HOME?.trim();return[...(sqliteHome?[`sqlite_home=${JSON.stringify(sqliteHome)}`]:[]),"allow_login_shell=false",'web_search="disabled"','mcp_servers={}','features.apps=false','features.enable_mcp_apps=false','features.remote_control=false','features.web_search_request=false','features.web_search_cached=false','features.standalone_web_search=false','shell_environment_policy.inherit="none"',`shell_environment_policy.set={${set}}`,'shell_environment_policy.exclude=["*KEY*","*SECRET*","*TOKEN*","*PASSWORD*","*CREDENTIAL*","*AUTH*"]']}
export type WorkflowTurnInput = {onPlan?:(plan:CodexPlan)=>void;cwd:string;sandbox:"read-only"|"workspace-write"|"danger-full-access";prompt:string;model?:string;reasoningEffort?:string;managedTaskId?:string;expectedManagedBranch?:string;resumeThreadId?:string;onStarted?:(threadId:string,turnId:string)=>void;onActivity?:(category:"model"|"tool"|"interaction")=>void;onLifecycle?:(event:WorkflowLifecycleEvent)=>void;resources?:CodexResources;onResourcesPrepared?:()=>void;resourceContext?:{skills?:string;selected:{type:"skill";name:string;path:string}[]};onToolCall?:(call:CodexToolCall)=>Promise<CodexToolResult>};
export interface AppServerClient {readiness():Promise<boolean>;status():Promise<unknown>;startDeviceLogin():Promise<unknown>;logout():Promise<unknown>;testCodex?(sandbox?:"read-only"|"workspace-write"|"danger-full-access"):Promise<CodexTestResult>;listModels?():Promise<SafeCodexModel[]>;runWorkflowTurn?(input:WorkflowTurnInput):Promise<WorkflowTurnResult>;observeWorkflowTurn?(generation:string,executionId:string,onResourcesPrepared?:()=>void,onPlan?:(plan:CodexPlan)=>void):Promise<WorkflowTurnResult>;resourceExecutionAvailable?():Promise<boolean>;planReportingAvailable?():Promise<boolean>;acknowledgeCodexDelivery?(generation:string,executionId:string):Promise<void>;codexDelivery?(generation:string,executionId:string):Promise<CodexDelivery>;codexToolCall?(generation:string,executionId:string):Promise<CodexToolCall | null>;codexToolResult?(generation:string,executionId:string,result:CodexToolResult):Promise<void>;reconcileUnknownExecution?():Promise<WorkflowTurnResult>;interruptWorkflowTurn?(threadId:string,turnId:string):Promise<void>;closeAndWait?():Promise<void>;close():Promise<void>}
type Pending={method:string;resolve:(value:unknown)=>void;reject:(error:Error)=>void;timer?:NodeJS.Timeout};
type Spawn=typeof spawn;
class HealthDeadlineError extends Error{constructor(){super("health_deadline")}}
export class AppServerProtocolFailure extends Error{
 constructor(readonly causeCode:RunnerFailureCause,readonly jsonRpcCode?:number,readonly exitCode?:number){super(causeCode==="app_server_rpc_response_invalid"||causeCode==="app_server_rpc_rejected"?"app_server_request_failed":causeCode)}
}
class RequestTimeoutError extends AppServerProtocolFailure{constructor(){super("app_server_rpc_timeout")}}
class RpcRejectionError extends AppServerProtocolFailure{constructor(code?:number){super("app_server_rpc_rejected",code)}}
function failedCodexProbe(reason:CodexTestFailureReason,error:unknown):CodexTestResult{
 if(error instanceof HealthDeadlineError)return {ok:false,reason:"timeout"};
 if(error instanceof AppServerProtocolFailure)return {ok:false,reason,evidence:{origin:"app_server",failureCause:error.causeCode,
  jsonRpcCode:error.jsonRpcCode,exitCode:error.exitCode}};
 return {ok:false,reason};
}
function rpcDiagnostic(error:unknown, executionOutcome:RunnerJobDiagnostic["executionOutcome"],
 cause:RunnerFailureCause="app_server_rpc_response_invalid"):RunnerJobDiagnostic {
 return error instanceof AppServerProtocolFailure?
  {cause:error.causeCode,origin:"app_server",executionOutcome,jsonRpcCode:error.jsonRpcCode,exitCode:error.exitCode}:
  {cause,origin:"app_server",executionOutcome};
}
function workflowRpcFailure(error:unknown):WorkflowLifecycleEvent["category"]{
 if(error instanceof RpcRejectionError||error instanceof AppServerRequestError)return "rpc_rejection";
 if(error instanceof RequestTimeoutError||error instanceof AppServerProtocolFailure&&error.causeCode==="app_server_initialize_timeout")return "request_timeout";
 if(error instanceof AppServerProtocolFailure&&error.causeCode==="app_server_rpc_response_invalid")return "invalid_response";
 return "transport_loss";
}

export type DeviceAuthFailureReason="chatgpt_login_disabled"|"device_auth_not_enabled"|"device_auth_upstream_forbidden"|"device_auth_rate_limited"|"device_auth_upstream_unavailable"|"device_auth_upstream_rejected"|"device_auth_transport_error"|"device_auth_ca_configuration"|"device_auth_http_client_configuration"|"device_auth_internal"|"device_auth_unknown";
export class AppServerRequestError extends Error{
  constructor(public readonly reason:DeviceAuthFailureReason,public readonly jsonRpcCode:number,public readonly upstreamHttpStatus?:number){super("app_server_request_failed")}
}
function appServerError(value:unknown,method:string):Error{
  if(!value||typeof value!=="object"||Array.isArray(value))return new AppServerProtocolFailure("app_server_rpc_response_invalid");
  const {code,message}=value as {code?:unknown;message?:unknown};
  if(typeof code!=="number"||!Number.isInteger(code)||code< -2147483648||code>2147483647||typeof message!=="string")return new AppServerProtocolFailure("app_server_rpc_response_invalid");
  if(method!=="account/login/start")return new RpcRejectionError(code);
  if(message==="ChatGPT login is disabled. Use API key login instead.")return new AppServerRequestError("chatgpt_login_disabled",code);
  if(message==="device code login is not enabled for this Codex server. Use the browser login or verify the server URL.")return new AppServerRequestError("device_auth_not_enabled",code);
  const statusMatch=/^failed to request device code: device code request failed with status ([1-5]\d\d)(?: (.+))?$/.exec(message);
  if(statusMatch){const status=Number(statusMatch[1]);const reasonPhrase=statusMatch[2];if(reasonPhrase===undefined||reasonPhrase===STATUS_CODES[status]){const reason=status===403?"device_auth_upstream_forbidden":status===429?"device_auth_rate_limited":status>=500?"device_auth_upstream_unavailable":"device_auth_upstream_rejected";return new AppServerRequestError(reason,code,status)}}
  if(message==="failed to request device code: error sending request for url (https://auth.openai.com/api/accounts/deviceauth/usercode)")return new AppServerRequestError("device_auth_transport_error",code);
  const caPrefix="failed to request device code: ",caEnvironment="(?:CODEX_CA_CERTIFICATE|SSL_CERT_FILE)",caPath=".+";
  const caConfiguration=new RegExp(`^${caPrefix}(?:Failed to read CA certificate file ${caPath} selected by ${caEnvironment}: .+|Failed to load CA certificates from ${caPath} selected by ${caEnvironment}: .+|Failed to parse certificate #\\d+ from ${caPath} selected by ${caEnvironment}: .+|Failed to register certificate #\\d+ from ${caPath} selected by ${caEnvironment} in rustls root store: .+)$`);
  if(caConfiguration.test(message))return new AppServerRequestError("device_auth_ca_configuration",code);
  const clientConfiguration=new RegExp(`^${caPrefix}(?:Failed to build HTTP client while using CA bundle from ${caPath} selected by ${caEnvironment}: .+|Failed to build HTTP client while using system root certificates: .+)$`);
  if(clientConfiguration.test(message))return new AppServerRequestError("device_auth_http_client_configuration",code);
  return new AppServerRequestError(code===-32603?"device_auth_internal":"device_auth_unknown",code);
}

export class StdioAppServerClient implements AppServerClient{
  private process?:ChildProcessWithoutNullStreams;
  private lines?:Interface;
  private initialization?:Promise<void>;
  private id=0;
  private pending=new Map<number,Pending>();
  private turnLifecycle?:{threadId:string;turnId?:string;agentText?:string;tool:boolean;resolve:(result:"completed"|"failed"|"tool")=>void};
  private testRunning=false;
  private workflowLifecycle?:{onPlan?:WorkflowTurnInput["onPlan"];plan?:CodexPlan;threadId:string;turnId?:string;agentText?:string;onActivity?:(category:"model"|"tool"|"interaction")=>void;resolve:(result:"completed"|"failed"|"interaction")=>void;observeStart:(turnId?:string)=>void;onToolCall?:WorkflowTurnInput["onToolCall"];tools?:Set<string>;maxTokens?:number};
  private startup:AppServerStartupDiagnostic={category:"unknown",elapsedMs:0,stderrTail:[]};private startupAt=0;
  constructor(private readonly command="codex",private readonly runnerVersion="development",private readonly timeoutMs=APP_SERVER_REQUEST_TIMEOUT_MS,private readonly spawnProcess:Spawn=spawn,private readonly healthTimeoutMs=52_000,private readonly cleanupReserveMs=2_000,private readonly configOverrides:string[]=[],private readonly shutdownGraceMs=APP_SERVER_SHUTDOWN_MS,private readonly shutdownKillMs=1_000,private readonly turnStartReconciliationMs=30_000){ }

  async readiness(){try{await this.ready();return true}catch{return false}}
  startupDiagnostic(){return{...this.startup,stderrTail:[...this.startup.stderrTail]}}
  private recordStartup(category:AppServerStartupCategory,details:Partial<AppServerStartupDiagnostic>={}){this.startup=preserveStartupDiagnostic(this.startup,category,Date.now()-this.startupAt,details)}
  status(){return this.afterReady("account/read",{refreshToken:false})}
  startDeviceLogin(){return this.afterReady("account/login/start",{type:"chatgptDeviceCode"})}
  logout(){return this.afterReady("account/logout")}
  async testCodex(sandbox:"read-only"|"workspace-write"|"danger-full-access"="read-only"):Promise<CodexTestResult>{
    if(this.testRunning)return{ok:false,reason:"test_in_progress"};
    this.testRunning=true;
    const started=Date.now(),deadline=started+this.healthTimeoutMs,operationDeadline=deadline-Math.min(this.cleanupReserveMs,Math.floor(this.healthTimeoutMs/4));let cwd:string|undefined,threadId:string|undefined,turnId:string|undefined;
    try{
      let status:unknown;try{status=await this.healthRequest("account/read",{refreshToken:false},operationDeadline)}catch(error){return failedCodexProbe("app_server_unavailable",error)}
      if(!status||typeof status!=="object"||Array.isArray(status))return failedCodexProbe("app_server_unavailable",new AppServerProtocolFailure("app_server_rpc_response_invalid"));
      if(!(status as {account?:unknown}).account)return{ok:false,reason:"codex_not_connected"};
      cwd=await this.within(mkdtemp(join(tmpdir(),"adt-codex-test-")),operationDeadline);
      const nonce=`ADT_CODEX_TEST_${randomBytes(18).toString("hex")}`;
      let thread:unknown;try{thread=await this.healthRequest("thread/start",{cwd,approvalPolicy:"never",sandbox:sandbox==="workspace-write"?"danger-full-access":sandbox,ephemeral:true},operationDeadline)}catch(error){return failedCodexProbe("thread_start_failed",error)}
      threadId=this.identifier(thread,"thread");if(!threadId)return failedCodexProbe("thread_start_failed",new AppServerProtocolFailure("app_server_rpc_response_invalid"));const activeThreadId=threadId;
      const completion=new Promise<"completed"|"failed"|"tool">(resolve=>{this.turnLifecycle={threadId:activeThreadId,tool:false,resolve}});
      const prompt=`Return exactly the following text and nothing else:\n${nonce}\nDo not use tools, shell commands, filesystem access, network tools, or make changes.`;
      let turn:unknown;try{turn=await this.healthRequest("turn/start",{threadId,input:[{type:"text",text:prompt}]},operationDeadline)}catch(error){return failedCodexProbe("turn_start_failed",error)}
      turnId=this.identifier(turn,"turn");if(!turnId)return failedCodexProbe("turn_start_failed",new AppServerProtocolFailure("app_server_rpc_response_invalid"));this.turnLifecycle!.turnId=turnId;
      let outcome:"completed"|"failed"|"tool";try{outcome=await this.within(completion,operationDeadline)}catch{await this.interrupt(threadId,turnId,deadline);return{ok:false,reason:"timeout"}}
      if(outcome==="tool"){await this.interrupt(threadId,turnId,deadline);return{ok:false,reason:"unexpected_tool_activity"}}
      if(outcome==="failed")return{ok:false,reason:"turn_failed"};
      if(this.turnLifecycle?.agentText!==nonce)return{ok:false,reason:"unexpected_output"};
      const durationMs=Date.now()-started;if(durationMs>=operationDeadline-started)return{ok:false,reason:"timeout"};return{ok:true,durationMs};
    }catch(error){return failedCodexProbe("app_server_unavailable",error)}
    finally{this.turnLifecycle=undefined;if(cwd)try{await this.within(rm(cwd,{recursive:true,force:true}),deadline)}catch{/* Cleanup consumed its reserved budget. */}this.testRunning=false}
  }
  async listModels():Promise<SafeCodexModel[]>{
    const output:SafeCodexModel[]=[];let cursor:string|undefined;
    for(let page=0;page<10&&output.length<25;page++){const value=await this.afterReady("model/list",{includeHidden:false,limit:25,...(cursor?{cursor}:{})}) as Record<string,unknown>,data=value.data;if(!Array.isArray(data))throw new Error("invalid_model_catalog");for(const raw of data){if(!raw||typeof raw!=="object"||Array.isArray(raw))throw new Error("invalid_model_catalog");const model=raw as Record<string,unknown>,efforts=model.supportedReasoningEfforts;if(typeof model.id!=="string"||!model.id||model.id.length>120||typeof model.model!=="string"||!model.model||model.model.length>120||typeof model.displayName!=="string"||!model.displayName||model.displayName.length>120||typeof model.isDefault!=="boolean"||typeof model.defaultReasoningEffort!=="string"||model.defaultReasoningEffort.length>40||!Array.isArray(efforts)||efforts.length>12)throw new Error("invalid_model_catalog");const safeEfforts=efforts.map(item=>{if(!item||typeof item!=="object"||Array.isArray(item)||typeof (item as Record<string,unknown>).reasoningEffort!=="string"||typeof (item as Record<string,unknown>).description!=="string")throw new Error("invalid_model_catalog");return{reasoningEffort:String((item as Record<string,unknown>).reasoningEffort).slice(0,40),description:String((item as Record<string,unknown>).description).slice(0,240)}});output.push({id:model.id,threadModel:model.model,displayName:model.displayName,isDefault:model.isDefault,defaultReasoningEffort:model.defaultReasoningEffort,supportedReasoningEfforts:safeEfforts});if(output.length>=25)break}cursor=typeof value.nextCursor==="string"&&value.nextCursor.length<=200?value.nextCursor:undefined;if(!cursor)break}return output;
  }
  async runWorkflowTurn(input:WorkflowTurnInput):Promise<WorkflowTurnResult>{
    if(this.workflowLifecycle)throw new Error("runner_busy");let threadId:string|undefined,turnId:string|undefined;
    const startedAt=Date.now(),emit=(event:WorkflowLifecycleEvent["event"],category?:WorkflowLifecycleEvent["category"])=>input.onLifecycle?.({event,...(category?{category}:{}),elapsedMs:Math.max(0,Date.now()-startedAt)});
    let installedSkillRoot=false;
    try{
      if(input.resourceContext?.skills){
        installedSkillRoot=true;
        try{await this.afterReady("skills/extraRoots/set",{extraRoots:[input.resourceContext.skills]})}
        catch(error){return{ok:false,reason:"thread_start_failed",diagnostic:rpcDiagnostic(error,"not_started")}}
      }
      let thread:unknown;const resuming=Boolean(input.resumeThreadId);try{thread=await this.afterReady(resuming?"thread/resume":"thread/start",resuming?{threadId:input.resumeThreadId,cwd:input.cwd,approvalPolicy:"never",sandbox:input.managedTaskId?"danger-full-access":input.sandbox,...(input.model?{model:input.model}:{})}:{cwd:input.cwd,approvalPolicy:"never",sandbox:input.managedTaskId?"danger-full-access":input.sandbox,
        ...(input.resources?{ephemeral:true}:{}),
        ...(input.resources?.tools.length?{dynamicTools:input.resources.tools.map(tool=>({type:"function",...tool}))}:{}),
        ...(input.model?{model:input.model}:{})})}catch(error){emit("transport_failure",workflowRpcFailure(error));return{ok:false,reason:resuming?"conversation_unavailable":"thread_start_failed",
       diagnostic:rpcDiagnostic(error,"not_started","job_execution_failed")}}threadId=this.identifier(thread,"thread");if(!threadId||(resuming&&threadId!==input.resumeThreadId)){emit("transport_failure","invalid_response");return{ok:false,reason:resuming?"conversation_unavailable":"thread_start_failed",
       diagnostic:rpcDiagnostic(undefined,"not_started")}}emit("thread_started");
      const active=threadId;let observeStart!:(value:string|undefined)=>void;const startObserved=new Promise<string|undefined>(resolve=>{observeStart=resolve}),completion=new Promise<"completed"|"failed"|"interaction">(resolve=>{this.workflowLifecycle={threadId:active,onPlan:input.onPlan,onActivity:input.onActivity,resolve,observeStart,onToolCall:input.onToolCall,tools:new Set(input.resources?.tools.map(tool=>tool.name)),maxTokens:input.resources?.limits.totalTokens}}),dispatched=await this.dispatch("turn/start",{threadId,input:[{type:"text",text:input.prompt},...(input.resourceContext?.selected??[])],...(input.reasoningEffort?{effort:input.reasoningEffort}:{})});
      let turn:unknown,acknowledgementTimer:NodeJS.Timeout|undefined;const acknowledgement=dispatched.promise.then(value=>({kind:"response" as const,value}),error=>({kind:"error" as const,error})),deadline=new Promise<{kind:"timeout"}>(resolve=>{acknowledgementTimer=setTimeout(()=>resolve({kind:"timeout"}),this.timeoutMs)});const first=await Promise.race([acknowledgement,deadline,startObserved.then(id=>({kind:"observed" as const,id}))]);if(acknowledgementTimer)clearTimeout(acknowledgementTimer);
      if(first.kind==="error"&&(first.error instanceof RpcRejectionError||first.error instanceof AppServerRequestError)){emit("transport_failure","rpc_rejection");return{ok:false,reason:"turn_start_failed",threadId,diagnostic:rpcDiagnostic(first.error,"not_started","app_server_rpc_rejected")}}
      let ambiguous=first.kind!=="response"&&first.kind!=="observed";if(first.kind==="response"){turn=first.value;turnId=this.identifier(turn,"turn");if(!turnId)ambiguous=true}else if(first.kind==="observed")turnId=first.id;
      if(ambiguous){emit("turn_start_ambiguous",first.kind==="timeout"?"request_timeout":first.kind==="error"?workflowRpcFailure(first.error):"invalid_response");let reconciliationTimer:NodeJS.Timeout|undefined;const reconciliationTimeout=new Promise<{kind:"unresolved"}>(resolve=>{reconciliationTimer=setTimeout(()=>resolve({kind:"unresolved"}),this.turnStartReconciliationMs)}),advancingEvidence=first.kind==="timeout"?[acknowledgement,startObserved.then(id=>({kind:"observed" as const,id})),reconciliationTimeout]:[startObserved.then(id=>({kind:"observed" as const,id})),reconciliationTimeout],reconciled=await Promise.race(advancingEvidence);if(reconciliationTimer)clearTimeout(reconciliationTimer);if(reconciled.kind==="response")turnId=this.identifier(reconciled.value,"turn");else if(reconciled.kind==="observed")turnId=reconciled.id;if(!turnId){this.abandon(dispatched.id);return{ok:false,reason:"turn_start_ambiguous",threadId,
       diagnostic:rpcDiagnostic(first.kind==="error"?first.error:undefined,"unconfirmed",first.kind==="timeout"?"app_server_rpc_timeout":"app_server_rpc_response_invalid")}}emit("turn_start_reconciled")}
      this.abandon(dispatched.id);if(turnId)this.workflowLifecycle!.turnId=turnId;else turnId=this.workflowLifecycle!.turnId;if(!turnId)return{ok:false,reason:"turn_start_ambiguous",threadId};input.onStarted?.(threadId,turnId);emit("turn_started");const outcome=await completion;if(outcome==="interaction"){let diagnostic:RunnerJobDiagnostic|undefined;
       try{await this.interruptWorkflowTurn(threadId,turnId)}catch(error){
        diagnostic={cause:"job_execution_failed",origin:"app_server",executionOutcome:"failed",secondaryCause:rpcDiagnostic(error,"unconfirmed","job_cancellation_failed").cause};
       }
       return{ok:false,reason:"interaction_required",threadId,turnId,...(diagnostic?{diagnostic}:{})}}if(outcome==="failed")return{ok:false,reason:"turn_failed",threadId,turnId};const text=(this.workflowLifecycle as {agentText?:string}|undefined)?.agentText;if(typeof text!=="string")return{ok:false,reason:"turn_failed",threadId,turnId,diagnostic:rpcDiagnostic(undefined,"failed")};if(Buffer.byteLength(text)>262_144)return{ok:false,reason:"output_too_large",threadId,turnId};return{ok:true,outputText:text,threadId,turnId}}finally{
      this.workflowLifecycle=undefined;
      if(installedSkillRoot){
        try{await this.afterReady("skills/extraRoots/set",{extraRoots:[]})}
        catch{await this.closeAndWait()}
      }
    }
  }
  async interruptWorkflowTurn(threadId:string,turnId:string){await this.afterReady("turn/interrupt",{threadId,turnId})}
  private identifier(value:unknown,key:"thread"|"turn"){const wrapped=value&&typeof value==="object"?(value as Record<string,unknown>)[key]:undefined;return wrapped&&typeof wrapped==="object"&&typeof (wrapped as {id?:unknown}).id==="string"?(wrapped as {id:string}).id:undefined}
  private remaining(deadline:number){return Math.max(0,deadline-Date.now())}
  private within<T>(operation:Promise<T>,deadline:number){const remaining=this.remaining(deadline);if(remaining<=0)return Promise.reject(new HealthDeadlineError());return new Promise<T>((resolve,reject)=>{const timer=setTimeout(()=>reject(new HealthDeadlineError()),remaining);operation.then(value=>{clearTimeout(timer);resolve(value)},error=>{clearTimeout(timer);reject(error)})})}
  private async healthRequest(method:string,params:unknown,deadline:number){await this.within(this.ready(),deadline);const remaining=this.remaining(deadline);if(remaining<=0)throw new HealthDeadlineError();const deadlineConstrained=remaining<=this.timeoutMs,rpcTimeout=Math.min(this.timeoutMs,remaining);try{return await this.within(this.request(method,params,rpcTimeout),deadline)}catch(error){if(error instanceof HealthDeadlineError||(deadlineConstrained&&error instanceof RequestTimeoutError))throw new HealthDeadlineError();throw error}}
  private async interrupt(threadId:string,turnId:string,deadline:number){const remaining=this.remaining(deadline),interruptDeadline=Date.now()+Math.min(1_000,Math.max(1,Math.floor(remaining/2)));try{await this.healthRequest("turn/interrupt",{threadId,turnId},interruptDeadline)}catch{/* Interruption is best effort and leaves budget for filesystem cleanup. */}}

  private async afterReady(method:string,params?:unknown){await this.ready();return this.request(method,params)}
  private ready(){if(this.initialization)return this.initialization;this.start();this.initialization=this.initialize();return this.initialization}
  private start(){
    let child:ChildProcessWithoutNullStreams;
    const args=this.configOverrides.flatMap(value=>["-c",value]);
    this.startupAt=Date.now();this.startup={category:"unknown",elapsedMs:0,stderrTail:[]};
    try{child=this.spawnProcess(this.command,[...args,"app-server"],{stdio:["pipe","pipe","pipe"],env:process.env})}catch(error){this.startup={category:"spawn_failed",elapsedMs:Date.now()-this.startupAt,stderrTail:[]};throw new AppServerProtocolFailure((error as NodeJS.ErrnoException)?.code==="ENOENT"?"app_server_executable_missing":"app_server_spawn_failed")}
    this.process=child;
    this.lines=createInterface({input:child.stdout});
    this.lines.on("line",line=>this.receive(line));
    child.stderr.setEncoding("utf8");child.stderr.on("data",chunk=>{for(const line of String(chunk).split(/\r?\n/)){if(!line)continue;this.startup.stderrTail.push(sanitizeAppServerStderr(line));if(this.startup.stderrTail.length>APP_SERVER_STDERR_MAX_LINES)this.startup.stderrTail.shift()}});
    child.once("error",error=>{if(this.process!==child)return;this.recordStartup("spawn_failed");this.failProcess(new AppServerProtocolFailure((error as NodeJS.ErrnoException).code==="ENOENT"?"app_server_executable_missing":"app_server_spawn_failed"))});
    child.once("exit",(code,signal)=>{if(this.process!==child)return;this.recordStartup("process_exited",{...(code===null?{}:{exitCode:code}),...(signal?{signal}:{})});this.failProcess(new AppServerProtocolFailure("app_server_process_exited",undefined,code??undefined))});
    child.stdin.once("error",()=>{if(this.process!==child)return;this.recordStartup("stdin_failure");this.failProcess(new AppServerProtocolFailure("app_server_stdin_failed"))});
    child.stdout.once("close",()=>{if(this.process!==child)return;this.recordStartup("stdout_closed");this.failProcess(new AppServerProtocolFailure("app_server_stdout_closed"))});
  }
  private async initialize(){try{await this.request("initialize",{clientInfo:{name:"adt_codex_runner",title:"ADT Codex Runner",version:this.runnerVersion},capabilities:{experimentalApi:true}});await this.write({method:"initialized"});this.recordStartup("ready");}catch(error){this.recordStartup(error instanceof RequestTimeoutError?"initialize_timeout":"initialize_rpc_error");this.failProcess();
   if(error instanceof RequestTimeoutError)throw new AppServerProtocolFailure("app_server_initialize_timeout");
   if(error instanceof RpcRejectionError)throw new AppServerProtocolFailure("app_server_initialize_rejected",error.jsonRpcCode);
   if(error instanceof AppServerProtocolFailure)throw error;
   throw new AppServerProtocolFailure("app_server_rpc_response_invalid")}}
  private receive(line:string){try{const message=JSON.parse(line) as {id?:unknown;method?:unknown;params?:unknown;result?:unknown;error?:unknown};const hasId=Object.hasOwn(message,"id");if(typeof message.method==="string"){if(hasId)this.receiveServerRequest(message.id,message.method,message.params);else this.receiveTurnNotification(message.method,message.params);return}if(typeof message.id!=="number")return;const pending=this.pending.get(message.id);if(!pending)return;this.pending.delete(message.id);clearTimeout(pending.timer);const hasResult=Object.hasOwn(message,"result"),hasError=Object.hasOwn(message,"error");
   if(hasResult===hasError)pending.reject(new AppServerProtocolFailure("app_server_rpc_response_invalid"));
   else if(hasError)pending.reject(appServerError(message.error,pending.method));
   else pending.resolve(message.result)}catch{/* Raw protocol messages are intentionally discarded. */}}
  private receiveServerRequest(id:unknown,method:string,params:unknown){
    const workflow=this.workflowLifecycle;
    if(workflow&&params&&typeof params==="object"){
      const value=params as Record<string,unknown>;
      if(value.threadId===workflow.threadId&&(!workflow.turnId||value.turnId===undefined||value.turnId===workflow.turnId)){
        if(method==="item/tool/call"&&workflow.onToolCall&&(typeof id==="number"||typeof id==="string")){
          let call:CodexToolCall;
          try{call=parseCodexToolCall(params,true)}catch{
            void this.write({id,result:{success:false,contentItems:[{type:"inputText",text:"Invalid ADT tool proposal."}]}})
              .catch(()=>workflow.resolve("failed"));
            return;
          }
          workflow.turnId??=call.turnId;
          workflow.observeStart(call.turnId);
          workflow.onActivity?.("tool");
          const reply=(text:string,success:boolean)=>this.workflowLifecycle===workflow?
            this.write({id,result:{success,contentItems:[{type:"inputText",text}]}}):Promise.resolve();
          if(!workflow.tools?.has(call.tool)){
            void reply("Tool denied. The tool is outside the admitted ADT grants.",false).catch(()=>workflow.resolve("failed"));
            return;
          }
          void workflow.onToolCall(call).then(result=>reply(result.text,result.success)).catch(()=>workflow.resolve("failed"));
          return;
        }
        workflow.onActivity?.("interaction");
        workflow.resolve("interaction");
        return;
      }
    }
    const active=this.turnLifecycle;
    if(!active||!params||typeof params!=="object")return;
    const value=params as Record<string,unknown>;
    if(value.threadId!==active.threadId||(active.turnId&&value.turnId!==undefined&&value.turnId!==active.turnId))return;
    active.tool=true;
    active.resolve("tool");
  }
  private receiveTurnNotification(method:unknown,params:unknown){if(typeof method!=="string"||!params||typeof params!=="object")return;const value=params as Record<string,unknown>,workflow=this.workflowLifecycle;if(workflow&&value.threadId===workflow.threadId&&(!workflow.turnId||value.turnId===undefined||value.turnId===workflow.turnId)){const turn=value.turn&&typeof value.turn==="object"?value.turn as Record<string,unknown>:undefined,observedId=typeof value.turnId==="string"&&value.turnId?value.turnId:typeof turn?.id==="string"&&turn.id?turn.id:undefined;if(observedId){if(!workflow.turnId)workflow.turnId=observedId;workflow.observeStart(observedId)}const item=value.item&&typeof value.item==="object"?value.item as Record<string,unknown>:undefined;if(method==="turn/plan/updated"&&workflow.onPlan&&typeof value.turnId==="string"&&value.turnId===workflow.turnId){
    const plan=normalizeCodexPlan(value.plan,workflow.plan);
    if(plan){workflow.plan=plan;workflow.onPlan(plan)}
   }if(method==="item/started"&&typeof item?.type==="string")workflow.onActivity?.(["userMessage","agentMessage","reasoning"].includes(item.type)?"model":"tool");if(method==="item/completed"&&item?.type==="agentMessage"&&typeof item.text==="string")workflow.agentText=item.text;if(method==="thread/tokenUsage/updated"&&workflow.maxTokens&&value.tokenUsage&&typeof value.tokenUsage==="object"){
   const total=(value.tokenUsage as {total?:{totalTokens?:unknown}}).total?.totalTokens;
   if(typeof total==="number"&&Number.isSafeInteger(total)&&total>=workflow.maxTokens)workflow.resolve("interaction");
  }if(method==="turn/completed")workflow.resolve(turn?.status==="completed"?"completed":"failed");return}const active=this.turnLifecycle;if(!active)return;if(value.threadId!==active.threadId||(active.turnId&&value.turnId!==undefined&&value.turnId!==active.turnId))return;const item=value.item&&typeof value.item==="object"?value.item as Record<string,unknown>:undefined,type=item?.type;if(method==="item/started"&&typeof type==="string"&&!["userMessage","agentMessage","reasoning"].includes(type)){active.tool=true;active.resolve("tool");return}if(method==="item/completed"&&type==="agentMessage"&&typeof item?.text==="string")active.agentText=item.text;if(method==="turn/completed"){const turn=value.turn as Record<string,unknown>|undefined;if(turn&&typeof turn.id==="string"&&!active.turnId)active.turnId=turn.id;active.resolve(turn?.status==="completed"?"completed":"failed")}}
  private dispatch(method:string,params?:unknown){const id=++this.id,message=params===undefined?{method,id}:{method,id,params};let resolve!:(value:unknown)=>void,reject!:(error:Error)=>void;const promise=new Promise<unknown>((yes,no)=>{resolve=yes;reject=no});this.pending.set(id,{method,resolve,reject});void this.write(message).catch(()=>{const pending=this.pending.get(id);if(!pending)return;this.pending.delete(id);pending.reject(new AppServerProtocolFailure("app_server_stdin_failed"));this.failProcess()});return Promise.resolve({id,promise})}
  private abandon(id:number){const pending=this.pending.get(id);if(!pending)return;if(pending.timer)clearTimeout(pending.timer);this.pending.delete(id)}
  private request(method:string,params?:unknown,timeoutMs=this.timeoutMs):Promise<unknown>{const id=++this.id,message=params===undefined?{method,id}:{method,id,params};return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{this.pending.delete(id);reject(new RequestTimeoutError());},timeoutMs);this.pending.set(id,{method,resolve,reject,timer});this.write(message).catch(()=>{const pending=this.pending.get(id);if(!pending)return;this.pending.delete(id);clearTimeout(pending.timer);pending.reject(new AppServerProtocolFailure("app_server_stdin_failed"));this.failProcess();});})}
  private notify(method:string){void this.write({method}).catch(()=>this.failProcess())}
  private write(message:unknown){return new Promise<void>((resolve,reject)=>{const process=this.process;if(!process||process.stdin.destroyed)return reject(new AppServerProtocolFailure("app_server_stdin_failed"));process.stdin.write(`${JSON.stringify(message)}\n`,error=>error?reject(new AppServerProtocolFailure("app_server_stdin_failed")):resolve());})}
  private failProcess(failure=new AppServerProtocolFailure("app_server_process_exited")){this.workflowLifecycle?.resolve("failed");this.turnLifecycle?.resolve("failed");const process=this.process;this.process=undefined;this.initialization=undefined;this.lines?.close();this.lines=undefined;for(const pending of this.pending.values()){clearTimeout(pending.timer);pending.reject(failure);}this.pending.clear();if(process&&!process.killed)process.kill("SIGTERM")}
  async closeAndWait(){const process=this.process;if(!process)return;let observed=false;const exited=new Promise<void>(resolve=>{const done=()=>{observed=true;resolve()};process.once("exit",done);process.once("close",done)});const wait=async(ms:number)=>{let timer:NodeJS.Timeout|undefined;const result=await Promise.race([exited.then(()=>true),new Promise<false>(resolve=>{timer=setTimeout(()=>resolve(false),ms);timer.unref()})]);if(timer)clearTimeout(timer);return result};this.failProcess();if(await wait(this.shutdownGraceMs))return;process.kill("SIGKILL");if(await wait(this.shutdownKillMs))return;if(!observed)throw new Error("app_server_shutdown_unconfirmed")}
  async close(){await this.closeAndWait()}
}
