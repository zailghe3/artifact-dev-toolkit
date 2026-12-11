import { parseCodexPlan, type CodexPlan } from "./agent-plan.js";
import { tmpdir } from "node:os";
import { MAX_CODEX_RESOURCE_WIRE, parseCodexDelivery, parseCodexResources, parseCodexToolCall, parseCodexToolResult, type CodexToolResult, type CodexDelivery } from "./agent-resources-contract.js";
import { clearCodexResources, collectCodexDeliverables, prepareCodexResources } from "./agent-resources.js";
import { CodexToolMailbox } from "./agent-tool-mailbox.js";
import {parseRunnerJobDiagnostic,readRunnerFailureEvidence,type RunnerFailureCause,type RunnerFailureEvidence} from "./runner-failure-contract.js";
import {readRunnerResponseJson,RunnerResponseError} from "./response-json.js";
import {createServer,type IncomingMessage,type ServerResponse} from "node:http";
import {createHash,createPrivateKey,createPublicKey,randomBytes,randomUUID,sign,verify,type KeyObject} from "node:crypto";
import {lstat,readdir,realpath} from "node:fs/promises";
import {isAbsolute,join,relative,sep} from "node:path";
import {codexTestResponse,type AppServerClient,type CodexTestResult,type WorkflowTurnResult} from "./app-server-client.js";
import {SafeError,safeError,readSafeRunnerErrorDetails} from "./errors.js";
import {diagnoseWorkspace,workspaceReadiness} from "./environments.js";
import {diagnoseProxyAuthEnvironment,type AuthEnvironmentDiagnostics} from "./auth-environment-diagnostics.js";
import type {RunnerConfiguration} from "./configuration.js";
import {SqliteStorageManager,parseBackupMetadata,type SqliteStorageStatus,type BackupMetadata} from "./sqlite-storage.js";
import {RUNNER_RELEASE} from "./release.js";

const MAX_BODY=1_100_000,ID=/^[a-f0-9-]{36}$/,NONCE=/^[a-f0-9]{48}$/,AUTH_WINDOW_MS=30_000,json=(r:ServerResponse,s:number,v:unknown)=>{r.writeHead(s,{"content-type":"application/json","cache-control":"no-store","x-content-type-options":"nosniff"});r.end(JSON.stringify(v))};
const canonicalRequest=(method:string,path:string,timestamp:string,nonce:string,raw:Buffer)=>Buffer.from(`adt-executor-v1\n${method}\n${path}\n${timestamp}\n${nonce}\n${createHash("sha256").update(raw).digest("hex")}`,"utf8");
export function executorRequestHeaders(privateKey:string,method:string,path:string,raw:Buffer,now=Date.now(),nonce=randomBytes(24).toString("hex")){let key:KeyObject;try{key=createPrivateKey(privateKey)}catch{throw new Error("invalid_executor_signing_key")}if(key.asymmetricKeyType!=="ed25519")throw new Error("invalid_executor_signing_key");const timestamp=String(now),signature=sign(null,canonicalRequest(method,path,timestamp,nonce,raw),key).toString("base64url");return{"x-codex-executor-timestamp":timestamp,"x-codex-executor-nonce":nonce,"x-codex-executor-signature":signature}}
async function rawBody(req:IncomingMessage,limit=MAX_BODY){let n=0;const chunks:Buffer[]=[];for await(const chunk of req){const b=Buffer.from(chunk);n+=b.length;if(n>limit)throw new SafeError("request_too_large",413);chunks.push(b)}return Buffer.concat(chunks)}
function parsedBody(req:IncomingMessage,raw:Buffer){if(raw.length&&!req.headers["content-type"]?.startsWith("application/json"))throw new SafeError("json_content_type_required",415);try{return raw.length?JSON.parse(raw.toString("utf8")):undefined}catch{throw new SafeError("invalid_request",400)}}
function object(value:unknown,allowed:string[]){if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).some(k=>!allowed.includes(k)))throw new SafeError("invalid_request",400);return value as Record<string,unknown>}
export async function managedWorkspaceInvariant(cwd:string){const pending=[{path:cwd,depth:0}];let visited=0;while(pending.length){const current=pending.pop()!;if(current.depth>32||++visited>10_000)throw new SafeError("managed_repository_boundary_violated",409);for(const entry of await readdir(current.path,{withFileTypes:true})){if(entry.name===".git")throw new SafeError("managed_repository_boundary_violated",409);if(entry.isDirectory()&&!entry.isSymbolicLink())pending.push({path:`${current.path}/${entry.name}`,depth:current.depth+1})}}}
export async function safeCwd(candidate:string,root:string){const canonicalRoot=await realpath(root),canonical=await realpath(candidate),rel=relative(canonicalRoot,canonical);if(rel===""||(!isAbsolute(rel)&&rel!==".."&&!rel.startsWith(`..${sep}`)))return canonical;throw new SafeError("workspace_outside_root",400)}
export class ExecutorAdmissionGate{
 private owner:"idle"|"execution"|"restore"|"unsafe"="idle";
 reserveExecution(){if(this.owner!=="idle")throw new SafeError("runner_busy",409);this.owner="execution"}
 releaseExecution(){if(this.owner==="execution")this.owner="idle"}
 reserveRestore(){if(this.owner!=="idle")throw new SafeError("runner_busy",409);this.owner="restore"}
 releaseRestore(){if(this.owner==="restore")this.owner="idle"}
 failClosed(){if(this.owner!=="idle")this.owner="unsafe"}
 restoring(){return this.owner==="restore"||this.owner==="unsafe"}
}
type Execution={plan?:CodexPlan;state:"running"|"cancelling"|"completed"|"failed"|"cancelled";result?:WorkflowTurnResult;threadId?:string;turnId?:string;cancellationRequested:boolean;interruptSent:boolean;startedAt:string;updatedAt:string;activityCount:number;activityCategory:"model"|"tool"|"interaction";lastActivityAt:string;mailbox?:CodexToolMailbox;delivery?:CodexDelivery;resourcesPrepared?:true};
function publicExecution(execution:Execution,includeJobEvidence:boolean){
 const result=execution.result;
 const safeResult=result?.ok===false&&!includeJobEvidence?(({diagnostic:_,...legacy})=>legacy)(result):result;
 return{state:execution.state,...(execution.plan?{plan:execution.plan}:{}),...(safeResult?{result:safeResult}:{}),...(execution.mailbox?.pending()?{toolPending:true}:{}),...(execution.delivery?{delivery:true}:{}),...(execution.resourcesPrepared?{resourcesPrepared:true}:{}),...(execution.threadId?{threadId:execution.threadId}:{}),...(execution.turnId?{turnId:execution.turnId}:{}),startedAt:execution.startedAt,updatedAt:execution.updatedAt,activityCount:execution.activityCount}}
export function createExecutorServer(configuration:RunnerConfiguration,app:AppServerClient,authDiagnostics=()=>diagnoseProxyAuthEnvironment({environment:{...process.env,CODEX_HOME:configuration.codexHome,CODEX_SQLITE_HOME:configuration.sqliteHome,
 CODEX_RUNNER_SQLITE_BACKUP_ROOT:configuration.sqliteBackupRoot},codexCommand:configuration.codexCommand,codexAppServerReady:()=>app.readiness(),...((app as import("./app-server-client.js").StdioAppServerClient).startupDiagnostic?{appServerStartup:()=>(app as import("./app-server-client.js").StdioAppServerClient).startupDiagnostic()}: {})}),storage=new SqliteStorageManager(configuration,RUNNER_RELEASE.codexVersion),gate=new ExecutorAdmissionGate()){
 const generation=randomUUID(),executions=new Map<string,Execution>(),seenNonces=new Map<string,number>();let active:string|undefined;
 const resourceRoot=join(tmpdir(),`adt-codex-resources-${createHash("sha256").update(configuration.workspaceRoot??"/workspaces").digest("hex").slice(0,16)}`);
 let verifyingKey:KeyObject;try{verifyingKey=createPublicKey(configuration.executorVerifyingPublicKey!);if(verifyingKey.asymmetricKeyType!=="ed25519")throw new Error()}catch{throw new Error("invalid_executor_verifying_key")}
 return createServer({requestTimeout:65_000,headersTimeout:10_000},async(req,res)=>{const path=new URL(req.url??"/","http://executor.invalid").pathname;try{
  if(req.method==="GET"&&path==="/health")return json(res,200,{ok:true,role:"executor",generation});const timestamp=req.headers["x-codex-executor-timestamp"],nonce=req.headers["x-codex-executor-nonce"],signature=req.headers["x-codex-executor-signature"],now=Date.now();for(const [key,expiry] of seenNonces)if(expiry<now)seenNonces.delete(key);if(typeof timestamp!=="string"||!/^[0-9]{13}$/.test(timestamp)||Math.abs(now-Number(timestamp))>AUTH_WINDOW_MS||typeof nonce!=="string"||!NONCE.test(nonce)||seenNonces.has(nonce)||typeof signature!=="string"||signature.length>128)throw new SafeError("unauthorized",401);let signatureBytes:Buffer;try{signatureBytes=Buffer.from(signature,"base64url")}catch{throw new SafeError("unauthorized",401)}const raw=await rawBody(req,path==="/internal/v1/executions/resources"?MAX_CODEX_RESOURCE_WIRE:MAX_BODY);if(seenNonces.has(nonce)||Math.abs(Date.now()-Number(timestamp))>AUTH_WINDOW_MS||signatureBytes.length!==64||!verify(null,canonicalRequest(req.method??"",path,timestamp,nonce,raw),verifyingKey,signatureBytes))throw new SafeError("unauthorized",401);seenNonces.set(nonce,now+AUTH_WINDOW_MS);const value=parsedBody(req,raw);
  if(req.method==="GET"&&path==="/internal/v1/plan-capabilities")return json(res,200,{version:1});
  if(req.method==="GET"&&path==="/internal/v1/resource-capabilities")return json(res,200,{version:1,retainedDirectoryIdentity:true});
  if(req.method==="GET"&&path==="/internal/v1/status"){const maintenance=gate.restoring();return json(res,200,{generation,healthy:maintenance?false:await app.readiness(),activeExecutionId:maintenance?null:active??null,activity:maintenance?null:active?{category:executions.get(active)!.activityCategory,count:executions.get(active)!.activityCount,lastActivityAt:executions.get(active)!.lastActivityAt,startedAt:executions.get(active)!.startedAt,durationMs:Math.max(0,Date.now()-Date.parse(executions.get(active)!.startedAt))}:null,boundary:"container",release:{runnerVersion:configuration.runnerVersion}})}
  if(gate.restoring()&&["/internal/v1/account","/internal/v1/auth/device/start","/internal/v1/auth/logout","/internal/v1/models","/internal/v1/test","/internal/v1/diagnostics/auth-environment","/internal/v1/diagnostics/execution-boundary"].includes(path))throw new SafeError("runner_busy",409);
  if(req.method==="GET"&&path==="/internal/v1/account"){const raw=await app.status() as {account?:Record<string,unknown>|null},account=raw?.account;if(!account)return json(res,200,{account:null});const string=(v:unknown)=>typeof v==="string"&&v.length>0&&v.length<=80?v:undefined,type=string(account.type),authMode=string(account.authMode),planType=string(account.planType);return json(res,200,{account:{...(type?{type}:{}),...(authMode?{authMode}:{}),...(planType?{planType}:{})}})}
  if(req.method==="POST"&&path==="/internal/v1/auth/device/start"){if(value!==undefined)throw new SafeError("invalid_request",400);const raw=await app.startDeviceLogin() as Record<string,unknown>;if(typeof raw.loginId!=="string"||raw.loginId.length>256||typeof raw.verificationUrl!=="string"||raw.verificationUrl.length>2048||typeof raw.userCode!=="string"||raw.userCode.length>128)throw new SafeError("app_server_unavailable",503);return json(res,200,{loginId:raw.loginId,verificationUrl:raw.verificationUrl,userCode:raw.userCode})}
  if(req.method==="POST"&&path==="/internal/v1/auth/logout"){if(value!==undefined)throw new SafeError("invalid_request",400);await app.logout();return json(res,200,{connected:false})}
  if(req.method==="GET"&&path==="/internal/v1/models")return json(res,200,{models:await app.listModels?.()??[]});
  if(req.method==="POST"&&path==="/internal/v1/test"){if(value!==undefined)throw new SafeError("invalid_request",400);if(active)return json(res,200,{ok:false,reason:"test_in_progress"});const result=await app.testCodex?.("danger-full-access")??{ok:false,reason:"app_server_unavailable"};return json(res,200,codexTestResponse(result,req.headers["x-adt-runner-diagnostics"]==="1"))}
  if(req.method==="GET"&&path==="/internal/v1/diagnostics/auth-environment")return json(res,200,{generation,diagnostics:await authDiagnostics()});
  if(req.method==="GET"&&path==="/internal/v1/sqlite-storage"){const {backups,omittedBackupSets}=await storage.inventory();
 const status=await storage.status(backups,req.headers["x-adt-runner-job-evidence"]==="1"?omittedBackupSets:undefined);
 if(req.headers["x-adt-runner-job-evidence"]!=="1")delete status.lastBackupFailure;
 return json(res,200,{generation,status,backups})}
  if(req.method==="POST"&&path==="/internal/v1/sqlite-storage/backups"){if(value!==undefined)throw new SafeError("invalid_request",400);return json(res,201,{generation,backup:await storage.createBackup()})}
  if(req.method==="POST"&&path==="/internal/v1/sqlite-storage/restore"){const v=object(value,["backupId"]);if(typeof v.backupId!=="string"||(v.backupId!=="latest"&&!/^b-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/.test(v.backupId)))throw new SafeError("invalid_request",400);gate.reserveRestore();try{return json(res,200,{generation,...await storage.restore(v.backupId,{closeAndWait:()=>app.closeAndWait?.()??app.close(),ready:()=>app.readiness()})})}catch(error){if(error instanceof SafeError&&["restore_rollback_failed","app_server_shutdown_unconfirmed","sqlite_restore_cleanup_failed"].includes(error.code))gate.failClosed();throw error}finally{gate.releaseRestore()}}
  if(req.method==="POST"&&path==="/internal/v1/diagnostics/execution-boundary"){const v=object(value,["environmentKey","sandbox"]);if(typeof v.environmentKey!=="string"||v.environmentKey.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v.environmentKey)||(v.sandbox!=="read-only"&&v.sandbox!=="workspace-write"))throw new SafeError("invalid_request",400);if(v.sandbox==="read-only")return json(res,200,{generation,diagnostics:{environmentKey:v.environmentKey,status:"unavailable",backend:"container",reason:"read_only_not_supported"}});if(active)return json(res,200,{generation,diagnostics:{environmentKey:v.environmentKey,status:"unavailable",backend:"container",reason:"execution_in_progress"}});const result=await app.testCodex?.("workspace-write");return json(res,200,{generation,diagnostics:{environmentKey:v.environmentKey,status:result?.ok?"available":"unavailable",backend:"container",reason:result?.ok?"ok":"execution_probe_failed"}})}
  if(req.method==="POST"&&path==="/internal/v1/workspace/diagnostics"){const v=object(value,["environmentKey","cwd","sandbox"]);if(typeof v.environmentKey!=="string"||v.environmentKey.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v.environmentKey)||typeof v.cwd!=="string"||v.cwd.length>4096||(v.sandbox!=="read-only"&&v.sandbox!=="workspace-write"))throw new SafeError("invalid_request",400);const cwd=await safeCwd(v.cwd,configuration.workspaceRoot??"/workspaces"),ready=v.sandbox==="workspace-write"&&await workspaceReadiness(cwd,"workspace-write");return json(res,200,{generation,diagnostics:await diagnoseWorkspace({key:v.environmentKey,name:"Executor workspace",cwd,enabled:true,ready,sandbox:v.sandbox})})}
  if(req.method==="POST"&&(path==="/internal/v1/executions"||path==="/internal/v1/executions/resources")){gate.reserveExecution();let retained=false;try{if(active)throw new SafeError("runner_busy",409);const v=object(value,["cwd","sandbox","prompt","model","reasoningEffort","managedTaskId","expectedManagedBranch","resumeThreadId",...(path.endsWith("/resources")?["resources"]:[])]),resources=path.endsWith("/resources")?parseCodexResources(v.resources):undefined;if(resources&&v.resumeThreadId)throw new SafeError("invalid_request",400);if(typeof v.cwd!=="string"||typeof v.prompt!=="string"||Buffer.byteLength(v.prompt)>524_320||v.sandbox!=="workspace-write"||(v.model!==undefined&&(typeof v.model!=="string"||v.model.length>120))||(v.reasoningEffort!==undefined&&(typeof v.reasoningEffort!=="string"||v.reasoningEffort.length>40))||(v.resumeThreadId!==undefined&&(typeof v.resumeThreadId!=="string"||v.resumeThreadId.length<1||v.resumeThreadId.length>256)))throw new SafeError(v.sandbox==="read-only"?"read_only_not_supported": "invalid_request",v.sandbox==="read-only"?409:400);const cwd=await safeCwd(v.cwd,configuration.workspaceRoot??"/workspaces"),managed=typeof v.managedTaskId==="string"&&/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(v.managedTaskId)&&typeof v.expectedManagedBranch==="string"&&/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(v.expectedManagedBranch);if((v.managedTaskId!==undefined||v.expectedManagedBranch!==undefined)&&!managed)throw new SafeError("invalid_request",400);if(managed)await managedWorkspaceInvariant(cwd);if(!await workspaceReadiness(cwd,"workspace-write"))throw new SafeError("environment_not_ready",409);const id=randomUUID(),now=new Date().toISOString(),record:Execution={state:"running",cancellationRequested:false,interruptSent:false,startedAt:now,updatedAt:now,activityCount:0,activityCategory:"model",lastActivityAt:now,...(resources?.tools.length?{mailbox:new CodexToolMailbox()}: {})},activityLogged={value:false},log=(event:string,extra:Record<string,unknown>={})=>console.log(JSON.stringify({level:"info",event,generation,executionId:id,elapsedMs:Math.max(0,Date.now()-Date.parse(record.startedAt)),...extra}));executions.set(id,record);active=id;log("runner_execution_admitted");
   const execute=async()=>{
    let context:Awaited<ReturnType<typeof prepareCodexResources>>|undefined;
    try{
     await clearCodexResources(resourceRoot);
     context=resources?await prepareCodexResources(resources,resourceRoot):undefined;
     if(context)record.resourcesPrepared=true;
     if(record.cancellationRequested)return {ok:false,reason:"turn_failed"} as const;
     const result=await app.runWorkflowTurn!({cwd,sandbox:"workspace-write",
       prompt:context?.instructions?`${v.prompt}\n\n${context.instructions}`:v.prompt as string,
       ...(resources?{resources,resourceContext:context}:{}),
       ...(resources?.planReporting?{onPlan:(plan:CodexPlan)=>{record.plan=plan}}:{}),
       ...(record.mailbox?{onToolCall:call=>record.mailbox!.propose(call)}:{}),...(managed?{managedTaskId:v.managedTaskId as string,expectedManagedBranch:v.expectedManagedBranch as string}:{}),...(v.model?{model:v.model as string}:{}),...(v.reasoningEffort?{reasoningEffort:v.reasoningEffort as string}:{}),...(v.resumeThreadId?{resumeThreadId:v.resumeThreadId as string}:{}),onStarted:(threadId,turnId)=>{record.threadId=threadId;record.turnId=turnId;if(record.cancellationRequested&&!record.interruptSent){record.interruptSent=true;void app.interruptWorkflowTurn?.(threadId,turnId).catch(()=>{})}record.activityCount++;record.lastActivityAt=record.updatedAt=new Date().toISOString()},onActivity:category=>{const first=!activityLogged.value;activityLogged.value=true;record.activityCategory=category;record.activityCount=Math.min(1_000_000,record.activityCount+1);record.lastActivityAt=record.updatedAt=new Date().toISOString();if(first)log("runner_turn_activity_observed",{activityCategory:category,activityCount:record.activityCount})},onLifecycle:lifecycle=>log(`runner_app_server_${lifecycle.event}`,{...(lifecycle.category?{category:lifecycle.category}:{})})});
     if(result.ok&&context?.outputs&&!record.cancellationRequested){
      try{record.delivery=await collectCodexDeliverables(context.outputs)}
      catch{record.delivery={status:"collection_failed"}}
      if(record.cancellationRequested)delete record.delivery;
     }
     return result;
    }finally{
     record.mailbox?.close();
     await context?.close().catch(()=>gate.failClosed());
     await clearCodexResources(resourceRoot).catch(()=>gate.failClosed());
    }
   };
   void execute().then(async result=>{if(managed){try{await managedWorkspaceInvariant(cwd);log("runner_managed_repository_invariant_passed",{managed:true,managedTaskId:v.managedTaskId,expectedManagedBranch:v.expectedManagedBranch})}catch{result={ok:false,reason:"turn_failed"};log("runner_managed_repository_invariant_failed",{managed:true,managedTaskId:v.managedTaskId,expectedManagedBranch:v.expectedManagedBranch})}}record.result=result;record.updatedAt=new Date().toISOString();if(record.cancellationRequested&&!record.interruptSent&&!result.ok&&result.reason==="turn_start_ambiguous"){log("runner_execution_cancellation_unresolved",{state:"cancelling",reason:result.reason});return new Promise<void>(()=>{})}record.state=record.cancellationRequested?"cancelled":result.ok?"completed":"failed";log("runner_execution_terminal",{state:record.state,...(!result.ok?{reason:result.reason}:{})})}).catch(()=>{record.result={ok:false,reason:"turn_failed"};record.state=record.cancellationRequested?"cancelled":"failed";record.updatedAt=new Date().toISOString();log("runner_execution_terminal",{state:record.state,reason:"internal_error"})}).finally(()=>{if(active===id)active=undefined;gate.releaseExecution()});retained=true;return json(res,202,{executionId:id,generation})}finally{if(!retained)gate.releaseExecution()}}
  const integration=/^\/internal\/v1\/executions\/([a-f0-9-]{36})\/(tool|deliverables)$/.exec(path);
  if(integration){
   const execution=executions.get(integration[1]!);
   if(!execution)throw new SafeError("not_found",404);
   if(integration[2]==="deliverables"&&req.method==="GET"&&execution.state==="completed"){
    if(!execution.delivery)throw new SafeError("not_found",404);
    return json(res,200,{generation,executionId:integration[1],delivery:execution.delivery});
   }
   if(integration[2]==="deliverables"&&req.method==="POST"&&value===undefined&&execution.state==="completed"){
    delete execution.delivery;
    return json(res,200,{generation,executionId:integration[1]});
   }
   if(integration[2]==="tool"&&req.method==="GET")
    return json(res,200,{generation,executionId:integration[1],call:execution.state==="running"?execution.mailbox?.pending()??null:null});
   if(integration[2]==="tool"&&req.method==="POST"&&execution.mailbox&&execution.state==="running"){
    execution.mailbox.settle(parseCodexToolResult(value));
    return json(res,200,{generation,executionId:integration[1]});
   }
   throw new SafeError("tool_call_unavailable",409);
  }
  const match=/^\/internal\/v1\/executions\/([a-f0-9-]{36})(\/cancel)?$/.exec(path);if(match&&!ID.test(match[1]!))throw new SafeError("not_found",404);if(match&&req.method==="GET"&&!match[2]){const execution=executions.get(match[1]!);if(!execution)throw new SafeError("not_found",404);return json(res,200,{executionId:match[1],generation,...publicExecution(execution,req.headers["x-adt-runner-job-evidence"]==="1")})}if(match&&req.method==="POST"&&match[2]){if(value!==undefined)throw new SafeError("invalid_request",400);const execution=executions.get(match[1]!);if(!execution)throw new SafeError("not_found",404);if(execution.state==="running"){execution.cancellationRequested=true;execution.state="cancelling";execution.mailbox?.close();execution.updatedAt=new Date().toISOString();console.log(JSON.stringify({level:"info",event:"runner_execution_cancellation_requested",generation,executionId:match[1],elapsedMs:Math.max(0,Date.now()-Date.parse(execution.startedAt))}));if(execution.threadId&&execution.turnId&&!execution.interruptSent){execution.interruptSent=true;await app.interruptWorkflowTurn?.(execution.threadId,execution.turnId)}}return json(res,200,{executionId:match[1],generation,state:execution.state})}
  throw new SafeError("not_found",404);
 }catch(error){const safe=safeError(error),{origin,secondaryCause,...legacyDetails}=safe.details;
 const details=req.headers["x-adt-runner-job-evidence"]==="1"?safe.details:legacyDetails;
 json(res,safe.status,{error:safe.code,...(safe.status!==401&&req.headers["x-adt-runner-diagnostics"]==="1"?details:{})})}}).on("close",()=>{storage.stopScheduler();void app.close().catch(()=>undefined)});
}

export class ExecutorTransportError extends SafeError {
 constructor(timeout=false,details:RunnerFailureEvidence={}){
  super("executor_transport",503,{origin:"executor",failureCause:timeout?"executor_request_timeout":"executor_transport_failed",...details});
 }
}
export class ExecutorGenerationError extends Error{constructor(){super("executor_generation")}}
export class ExecutorProtocolError extends SafeError {
 constructor(failureCause:RunnerFailureCause="executor_response_invalid",upstreamHttpStatus?:number){
  super("executor_protocol",502,{origin:"executor",failureCause,...(upstreamHttpStatus!==undefined?{upstreamHttpStatus}:{})});
 }
}
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,MAX_RESPONSE=300_000;
// This outer controller request budget leaves transport time after the executor's
// default 8s Codex App Server readiness deadline has completed.
export const EXECUTOR_REQUEST_TIMEOUT_MS=10_000;
export const EXECUTOR_STORAGE_OPERATION_TIMEOUT_MS=90_000;
function exact(value:unknown,required:string[],optional:string[]=[]){if(!value||typeof value!=="object"||Array.isArray(value)||required.some(k=>!Object.hasOwn(value,k))||Object.keys(value).some(k=>![...required,...optional].includes(k)))throw new ExecutorProtocolError();return value as Record<string,unknown>}
function id(value:unknown){if(typeof value!=="string"||!UUID.test(value))throw new ExecutorProtocolError();return value}
function safeString(value:unknown,max:number,empty=false){if(typeof value!=="string"||value.length>max||(!empty&&!value))throw new ExecutorProtocolError();return value}
function status(value:unknown){const v=exact(value,["generation","healthy","activeExecutionId","activity","boundary","release"]),release=exact(v.release,["runnerVersion"]);const activity=v.activity===null?null:exact(v.activity,["category","count","lastActivityAt","startedAt","durationMs"]);if(activity&&( !["model","tool","interaction"].includes(String(activity.category))||!Number.isInteger(activity.count)||Number(activity.count)<0||Number(activity.count)>1_000_000||typeof activity.lastActivityAt!=="string"||!Number.isFinite(Date.parse(activity.lastActivityAt))||typeof activity.startedAt!=="string"||!Number.isFinite(Date.parse(activity.startedAt))||!Number.isInteger(activity.durationMs)||Number(activity.durationMs)<0||Number(activity.durationMs)>7_200_000))throw new ExecutorProtocolError();if(typeof v.healthy!=="boolean"||(v.activeExecutionId!==null&&(typeof v.activeExecutionId!=="string"||!UUID.test(v.activeExecutionId)))||(v.activeExecutionId===null)!==(activity===null)||v.boundary!=="container")throw new ExecutorProtocolError();return{generation:id(v.generation),healthy:v.healthy,activeExecutionId:v.activeExecutionId as string|null,activity:activity as null|{category:"model"|"tool"|"interaction";count:number;lastActivityAt:string;startedAt:string;durationMs:number},boundary:"container" as const,release:{runnerVersion:safeString(release.runnerVersion,64)}}}
function workspace(value:unknown){const v=exact(value,["environmentKey","filesystemReady","gitAvailable","gitRepository","headCommit","dirty"]);safeString(v.environmentKey,80);if(typeof v.filesystemReady!=="boolean"||typeof v.gitAvailable!=="boolean"||typeof v.gitRepository!=="boolean"||(v.headCommit!==null&&(typeof v.headCommit!=="string"||!/^[a-f0-9]{40}$/.test(v.headCommit)))||(v.dirty!==null&&typeof v.dirty!=="boolean"))throw new ExecutorProtocolError();return v as unknown as import("./environments.js").WorkspaceDiagnostics}
export type ExecutionBoundaryDiagnostics={environmentKey:string;status:"available"|"unavailable";backend:"container";reason:"ok"|"read_only_not_supported"|"execution_probe_failed"|"execution_in_progress"};
function boundary(value:unknown){const v=exact(value,["environmentKey","status","backend","reason"]);safeString(v.environmentKey,80);if(!["available","unavailable"].includes(String(v.status))||v.backend!=="container"||!["ok","read_only_not_supported","execution_probe_failed","execution_in_progress"].includes(String(v.reason))||(v.status==="available")!==(v.reason==="ok"))throw new ExecutorProtocolError();return v as unknown as ExecutionBoundaryDiagnostics}
function backupMetadata(value:unknown):BackupMetadata{try{return parseBackupMetadata(value)}catch{throw new ExecutorProtocolError()}}
function storageStatus(value:unknown):SqliteStorageStatus{const v=exact(value,["separateSqliteHomeConfigured","sqliteFilesystemClass","sqliteHomeReadable","sqliteHomeWritable","codexHomeFilesystemClass","backupDirectoryAvailable","backupDirectoryWritable","retainedBackupCount","retention","operation"],["lastSuccessfulBackupAt","lastBackupFailureCategory","latestBackupId","warning","omittedBackupSets","lastBackupFailure"]),bools=["separateSqliteHomeConfigured","sqliteHomeReadable","sqliteHomeWritable","backupDirectoryAvailable","backupDirectoryWritable"];if(bools.some(k=>typeof v[k]!=="boolean")||![v.sqliteFilesystemClass,v.codexHomeFilesystemClass].every(x=>["local","network","unknown"].includes(String(x)))||!Number.isInteger(v.retainedBackupCount)||Number(v.retainedBackupCount)<0||Number(v.retainedBackupCount)>365||!Number.isInteger(v.retention)||Number(v.retention)<1||Number(v.retention)>365||!["idle","backup","restore"].includes(String(v.operation))||(v.lastSuccessfulBackupAt!==undefined&&(typeof v.lastSuccessfulBackupAt!=="string"||!Number.isFinite(Date.parse(v.lastSuccessfulBackupAt))))||(v.latestBackupId!==undefined&&!/^b-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/.test(String(v.latestBackupId)))||(v.lastBackupFailureCategory!==undefined&&!['no_sqlite_databases','sqlite_backup_failed','backup_verification_failed','sqlite_backup_insufficient_space'].includes(String(v.lastBackupFailureCategory)))||(v.warning!==undefined&&!['network_filesystem_unsupported_for_sqlite','sqlite_home_not_separated','restore_recovery_required'].includes(String(v.warning))))throw new ExecutorProtocolError();if(v.omittedBackupSets!==undefined){
 const omitted=exact(v.omittedBackupSets,["unreadable","invalid"]);
 if(Object.values(omitted).some(n=>!Number.isSafeInteger(n)||Number(n)<0))throw new ExecutorProtocolError();
 }
 if(v.lastBackupFailure!==undefined){
  const failure=readRunnerFailureEvidence(exact(v.lastBackupFailure,["failureCause"],["origin","secondaryCause","incidentId","upstreamHttpStatus","jsonRpcCode","exitCode"]));
  if(!failure.failureCause)throw new ExecutorProtocolError();
  v.lastBackupFailure=failure;
 }
 return v as unknown as SqliteStorageStatus;
}
function startupDiagnostic(value:unknown){const v=exact(value,["category","elapsedMs","stderrTail"],["exitCode","signal"]);if(!["ready","spawn_failed","process_exited","initialize_timeout","initialize_rpc_error","stdin_failure","stdout_closed","unknown"].includes(String(v.category))||!Number.isInteger(v.elapsedMs)||Number(v.elapsedMs)<0||Number(v.elapsedMs)>3_600_000||(v.exitCode!==undefined&&(!Number.isInteger(v.exitCode)||Number(v.exitCode)<0||Number(v.exitCode)>255))||(v.signal!==undefined&&(typeof v.signal!=="string"||!/^SIG[A-Z0-9]{1,12}$/.test(v.signal)))||!Array.isArray(v.stderrTail)||v.stderrTail.length>12||v.stderrTail.some(x=>typeof x!=="string"||x.length>512||/[\r\n]/.test(x)))throw new ExecutorProtocolError();return v}
function storageDiagnostic(value:unknown){const v=exact(value,["codexHomeFilesystemClass","sqliteHomeConfigured","sqliteHomeFilesystemClass","sqliteHomeReadable","sqliteHomeWritable","tmpWritable","runMounted","backupDirectoryReadable","backupDirectoryWritable"],["reason","backupDirectoryState"]);if(v.backupDirectoryState!==undefined&&!["ready","not_initialized","unavailable"].includes(String(v.backupDirectoryState))||![v.codexHomeFilesystemClass,v.sqliteHomeFilesystemClass].every(x=>["local","network","unknown"].includes(String(x)))||["sqliteHomeConfigured","sqliteHomeReadable","sqliteHomeWritable","tmpWritable","runMounted","backupDirectoryReadable","backupDirectoryWritable"].some(k=>typeof v[k]!=="boolean")||(v.reason!==undefined&&v.reason!=="network_filesystem_unsupported_for_sqlite"))throw new ExecutorProtocolError();return v}
function authEnvironment(value:unknown){const v=value as Record<string,unknown>,required=["runnerReachable","codexAppServerReady","codexVersionMatchesExpected","codexNativeLibc","codexAddressPolicyApplies","customCaSource","systemCaBundlePresent","systemCaBundleReadable","systemCaBundleNonEmpty","httpProxyConfigured","httpsProxyConfigured","allProxyConfigured","noProxyConfigured","dnsResolution","ipv4Available","ipv6Available","systemResolverFirstFamily","runnerAddressPolicy","runnerAddressPolicyEffective","kernelIpv6Disabled","ipv4TcpConnectivity","ipv6TcpConnectivity","ipv4TlsConnectivity","ipv6TlsConnectivity","deviceAuthRoute","codexHomeReadable","codexHomeWritable","summary"],optional=["storage","appServerStartup","codexVersion","customCaFileReadable","ipv4TcpFailureReason","ipv6TcpFailureReason","ipv4TlsFailureReason","ipv6TlsFailureReason"];exact(value,required,optional);const booleans=["codexAppServerReady","codexVersionMatchesExpected","systemCaBundlePresent","systemCaBundleReadable","systemCaBundleNonEmpty","httpProxyConfigured","httpsProxyConfigured","allProxyConfigured","noProxyConfigured","ipv4Available","ipv6Available","kernelIpv6Disabled","codexHomeReadable","codexHomeWritable"],connectivity=new Set(["ok","timeout","failed","unavailable"]),reasons=new Set(["network_unreachable","address_unavailable","connection_refused","connection_reset","certificate","tls_protocol","timeout","other"]),route=exact(v.deviceAuthRoute,["responseReceived"],["status"]);if(v.storage!==undefined)storageDiagnostic(v.storage);if(v.appServerStartup!==undefined)startupDiagnostic(v.appServerStartup);if(v.runnerReachable!==true||booleans.some(k=>typeof v[k]!=="boolean")||(v.codexVersion!==undefined&&(typeof v.codexVersion!=="string"||!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(v.codexVersion)))||!["glibc","musl","unknown"].includes(String(v.codexNativeLibc))||(v.codexAddressPolicyApplies!==null&&typeof v.codexAddressPolicyApplies!=="boolean")||!["none","codex_ca_certificate","ssl_cert_file"].includes(String(v.customCaSource))||!["ok","failed"].includes(String(v.dnsResolution))||!["ipv4","ipv6","none"].includes(String(v.systemResolverFirstFamily))||!["system_default","ipv4_preferred"].includes(String(v.runnerAddressPolicy))||(v.runnerAddressPolicyEffective!==null&&typeof v.runnerAddressPolicyEffective!=="boolean")||![v.ipv4TcpConnectivity,v.ipv6TcpConnectivity,v.ipv4TlsConnectivity,v.ipv6TlsConnectivity].every(x=>connectivity.has(String(x)))||![v.ipv4TcpFailureReason,v.ipv6TcpFailureReason,v.ipv4TlsFailureReason,v.ipv6TlsFailureReason].every(x=>x===undefined||reasons.has(String(x)))||typeof route.responseReceived!=="boolean"||(route.status!==undefined&&(!Number.isInteger(route.status)||Number(route.status)<100||Number(route.status)>599))||!Array.isArray(v.summary)||v.summary.length>20||v.summary.some(x=>typeof x!=="string"||x.length>240))throw new ExecutorProtocolError();return v as unknown as AuthEnvironmentDiagnostics}
const executorErrors=new Set(["tool_call_unavailable","runner_busy","backup_not_found","invalid_backup","sqlite_backup_failed","sqlite_backup_insufficient_space","app_server_shutdown_unconfirmed","restore_failed_rolled_back","restore_rollback_failed","sqlite_restore_cleanup_failed","sqlite_home_not_configured","backup_inventory_unavailable","codex_auth_unavailable","codex_logout_failed","app_server_unavailable","workspace_unavailable","workspace_outside_root","workspace_not_ready",
 "environment_not_ready","read_only_not_supported","invalid_request","runner_internal_error"]);

export class RemoteExecutorClient implements AppServerClient{
 private uncertain?:()=>Promise<void>;private readonly reconcileAfterMs=10_000;private readonly base:string;private readonly signingPrivateKey:string;private generation?:string;private readonly timeouts:{requestMs:number;storageMs:number};
 constructor(base:string,signingPrivateKey:string,generation?:string,timeouts={requestMs:EXECUTOR_REQUEST_TIMEOUT_MS,storageMs:EXECUTOR_STORAGE_OPERATION_TIMEOUT_MS}){this.base=base;this.signingPrivateKey=signingPrivateKey;this.generation=generation;this.timeouts=timeouts}
 setUncertainExecutionHandler(handler:()=>Promise<void>){this.uncertain=handler}
 private async request(path:string,method="GET",payload?:unknown,timeoutMs=this.timeouts.requestMs){
  const signal=AbortSignal.timeout(timeoutMs),bodyText=payload===undefined?undefined:JSON.stringify(payload);
  const raw=Buffer.from(bodyText??"","utf8"),auth=executorRequestHeaders(this.signingPrivateKey,method,path,raw);
  let response:Response;
  try{
   response=await fetch(new URL(path,this.base),{method,headers:{
    accept:"application/json","x-adt-runner-diagnostics":"1","x-adt-runner-job-evidence":"1",...auth,
    ...(payload===undefined?{}:{"content-type":"application/json"}),
   },body:bodyText,redirect:"manual",signal});
  }catch{
   throw new ExecutorTransportError(signal.aborted);
  }
  const upstreamHttpStatus=response.status;
  if(upstreamHttpStatus===401){
   void response.body?.cancel().catch(()=>undefined);
   throw new SafeError("unauthorized",401,{origin:"executor",failureCause:"executor_authentication_rejected",upstreamHttpStatus});
  }
  let value:unknown;
  try{
   value=await readRunnerResponseJson(response,path.endsWith("/deliverables")?MAX_CODEX_RESOURCE_WIRE:MAX_RESPONSE);
  }catch(error){
   if(signal.aborted)throw new ExecutorTransportError(true,{upstreamHttpStatus});
   if(!(error instanceof RunnerResponseError))throw new ExecutorProtocolError("executor_response_invalid",upstreamHttpStatus);
   if(error.causeCode==="runner_response_body_unreadable"){
    throw new ExecutorTransportError(false,{failureCause:error.causeCode,upstreamHttpStatus});
   }
   throw new ExecutorProtocolError(error.causeCode,upstreamHttpStatus);
  }
  if(response.ok)return value;
  const error=exact(value,["error"],[
   "failureCause","incidentId","exitCode","upstreamHttpStatus","jsonRpcCode","deviceAuthReason","origin","secondaryCause",
  ]);
  if(upstreamHttpStatus===404&&error.error==="not_found")throw new ExecutorGenerationError();
  if(typeof error.error==="string"&&executorErrors.has(error.error)&&[400,403,404,409,500,503].includes(upstreamHttpStatus)){
   throw new SafeError(error.error,upstreamHttpStatus,readSafeRunnerErrorDetails(error));
  }
  throw new ExecutorTransportError(false,{failureCause:"executor_http_rejected",upstreamHttpStatus});
 }
 private observe(value:string){if(this.generation&&this.generation!==value)throw new ExecutorGenerationError();this.generation=value}
 async readiness(){try{const s=status(await this.request("/internal/v1/status"));this.observe(s.generation);return s.healthy}catch{return false}}
 async status(){const v=exact(await this.request("/internal/v1/account"),["account"]);if(v.account!==null){const account=exact(v.account,[],["type","authMode","planType"]);for(const value of Object.values(account))safeString(value,80)}return v}
 async startDeviceLogin(){const v=exact(await this.request("/internal/v1/auth/device/start","POST"),["loginId","verificationUrl","userCode"]);return{loginId:safeString(v.loginId,256),verificationUrl:safeString(v.verificationUrl,2048),userCode:safeString(v.userCode,128)}}
 async logout(){const v=exact(await this.request("/internal/v1/auth/logout","POST"),["connected"]);if(v.connected!==false)throw new ExecutorProtocolError();return{connected:false}}
 async listModels(){const wrapper=exact(await this.request("/internal/v1/models"),["models"]);if(!Array.isArray(wrapper.models)||wrapper.models.length>25)throw new ExecutorProtocolError();return wrapper.models.map(raw=>{const v=exact(raw,["id","threadModel","displayName","isDefault","defaultReasoningEffort","supportedReasoningEfforts"]);if(typeof v.isDefault!=="boolean"||!Array.isArray(v.supportedReasoningEfforts)||v.supportedReasoningEfforts.length>12)throw new ExecutorProtocolError();return{id:safeString(v.id,120),threadModel:safeString(v.threadModel,120),displayName:safeString(v.displayName,120),isDefault:v.isDefault,defaultReasoningEffort:safeString(v.defaultReasoningEffort,40),supportedReasoningEfforts:v.supportedReasoningEfforts.map(raw=>{const e=exact(raw,["reasoningEffort","description"]);return{reasoningEffort:safeString(e.reasoningEffort,40),description:safeString(e.description,240,true)}})}})}
 async testCodex():Promise<CodexTestResult>{
  const value=await this.request("/internal/v1/test","POST");
  const ok=value&&typeof value==="object"&&!Array.isArray(value)&&(value as Record<string,unknown>).ok===true;
  const v=exact(value,["ok",ok?"durationMs":"reason"],ok?[]:["evidence"]);
  const reasons=new Set(["codex_not_connected","app_server_unavailable","thread_start_failed","turn_start_failed","turn_failed",
   "timeout","unexpected_output","unexpected_tool_activity","test_in_progress"]);
  if(v.ok===true&&Number.isInteger(v.durationMs)&&Number(v.durationMs)>=0&&Number(v.durationMs)<=60_000)
   return{ok:true,durationMs:Number(v.durationMs)};
  if(v.ok!==false||!reasons.has(String(v.reason)))throw new ExecutorProtocolError();
  const evidence=v.evidence===undefined?undefined:readRunnerFailureEvidence(exact(v.evidence,["failureCause"],
   ["origin","secondaryCause","incidentId","upstreamHttpStatus","jsonRpcCode","exitCode"]));
  if(evidence&&!evidence.failureCause)throw new ExecutorProtocolError();
  return{ok:false,reason:v.reason as import("./app-server-client.js").CodexTestFailureReason,...(evidence?{evidence}:{})};
 }
 async workspaceDiagnostics(environmentKey:string,cwd:string,sandbox:"read-only"|"workspace-write"){const current=await this.executorStatus(),wrapper=exact(await this.request("/internal/v1/workspace/diagnostics","POST",{environmentKey,cwd,sandbox}),["generation","diagnostics"]);if(id(wrapper.generation)!==current.generation)throw new ExecutorGenerationError();return workspace(wrapper.diagnostics)}
 async executionBoundaryDiagnostics(environmentKey:string,sandbox:"read-only"|"workspace-write"){const current=await this.executorStatus(),wrapper=exact(await this.request("/internal/v1/diagnostics/execution-boundary","POST",{environmentKey,sandbox}),["generation","diagnostics"]);if(id(wrapper.generation)!==current.generation)throw new ExecutorGenerationError();return boundary(wrapper.diagnostics)}
 async authEnvironmentDiagnostics(){const current=await this.executorStatus(),wrapper=exact(await this.request("/internal/v1/diagnostics/auth-environment"),["generation","diagnostics"]);if(id(wrapper.generation)!==current.generation)throw new ExecutorGenerationError();return authEnvironment(wrapper.diagnostics)}
 async sqliteStorage(){const wrapper=exact(await this.request("/internal/v1/sqlite-storage"),["generation","status","backups"]);this.observe(id(wrapper.generation));if(!Array.isArray(wrapper.backups)||wrapper.backups.length>365)throw new ExecutorProtocolError();return{status:storageStatus(wrapper.status),backups:wrapper.backups.map(backupMetadata)}}
 async createSqliteBackup(){try{const wrapper=exact(await this.request("/internal/v1/sqlite-storage/backups","POST",undefined,this.timeouts.storageMs),["generation","backup"]);this.observe(id(wrapper.generation));return backupMetadata(wrapper.backup)}catch(error){if(error instanceof ExecutorTransportError){await this.sqliteStorage().catch(()=>undefined);throw new SafeError("storage_operation_result_unknown",503,error.details)}throw error}}
 async restoreSqliteBackup(backupId:string){try{const wrapper=exact(await this.request("/internal/v1/sqlite-storage/restore","POST",{backupId},this.timeouts.storageMs),["generation","backupId","rollbackOccurred"]);this.observe(id(wrapper.generation));if(typeof wrapper.backupId!=="string"||!/^b-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{12}$/.test(wrapper.backupId)||(backupId!=="latest"&&wrapper.backupId!==backupId)||wrapper.rollbackOccurred!==false)throw new ExecutorProtocolError();return{backupId:wrapper.backupId,rollbackOccurred:false}}catch(error){if(error instanceof ExecutorTransportError){await this.sqliteStorage().catch(()=>undefined);throw new SafeError("storage_operation_result_unknown",503,error.details)}throw error}}
 async executorStatus(){const value=status(await this.request("/internal/v1/status"));this.generation=value.generation;return value}
 async observeWorkflowTurn(generation:string,executionId:string,onResourcesPrepared?:()=>void,onPlan?:(plan:CodexPlan)=>void):Promise<WorkflowTurnResult>{let planRevision=0,lostAt:number|undefined,escalated=false;for(;;){await new Promise(r=>setTimeout(r,250));let value:unknown;try{value=await this.request(`/internal/v1/executions/${executionId}`);lostAt=undefined}catch(error){if(error instanceof ExecutorGenerationError)return{ok:false,reason:"runner_restarted"};if(error instanceof ExecutorTransportError||error instanceof ExecutorProtocolError){lostAt??=Date.now();try{const current=status(await this.request("/internal/v1/status"));if(current.generation!==generation)return{ok:false,reason:"runner_restarted"}}catch(statusError){if(!(statusError instanceof ExecutorTransportError)&&!(statusError instanceof ExecutorProtocolError))throw statusError}if(!escalated&&Date.now()-lostAt>=this.reconcileAfterMs){escalated=true;await this.uncertain?.().catch(()=>{})}continue}throw error}const v=exact(value,["executionId","generation","state","startedAt","updatedAt","activityCount"],["result","threadId","turnId","delivery","toolPending","resourcesPrepared","plan"]);if(id(v.executionId)!==executionId||id(v.generation)!==generation)return{ok:false,reason:"runner_restarted"};if(!["running","cancelling","completed","failed","cancelled"].includes(String(v.state))||!Number.isInteger(v.activityCount)||Number(v.activityCount)<0||Number(v.activityCount)>1_000_000||typeof v.startedAt!=="string"||typeof v.updatedAt!=="string"||!Number.isFinite(Date.parse(v.startedAt))||!Number.isFinite(Date.parse(v.updatedAt)))throw new ExecutorProtocolError();const plan=parseCodexPlan(v.plan);if(plan&&plan.revision>planRevision){planRevision=plan.revision;onPlan?.(plan)}if(v.resourcesPrepared===true){onResourcesPrepared?.();onResourcesPrepared=undefined}if(v.state==="running"||v.state==="cancelling")continue;if(!v.result||typeof v.result!=="object")return{ok:false,reason:"turn_failed"};const raw=v.result as Record<string,unknown>,success=raw.ok===true,result=exact(raw,success?["ok","outputText","threadId","turnId"]:["ok","reason"],success?[]:["threadId","turnId","diagnostic"]) as unknown as WorkflowTurnResult;if(!result.ok&&result.diagnostic!==undefined&&!parseRunnerJobDiagnostic(result.diagnostic))throw new ExecutorProtocolError();if(result.ok){if(typeof result.outputText!=="string"||Buffer.byteLength(result.outputText)>262_144||!safeString(result.threadId,256)||!safeString(result.turnId,256))throw new ExecutorProtocolError()}else if(!["thread_start_failed","turn_start_failed","turn_start_ambiguous","turn_failed","interaction_required","output_too_large","runner_restarted","conversation_unavailable"].includes(result.reason)||(result.threadId!==undefined&&!safeString(result.threadId,256))||(result.turnId!==undefined&&!safeString(result.turnId,256)))throw new ExecutorProtocolError();if(result.ok&&v.delivery===true){
    try{return {...result,delivery:await this.codexDelivery(generation,executionId)}}catch{return result}
   }
   return result}}
 async planReportingAvailable(){
  try{return exact(await this.request("/internal/v1/plan-capabilities"),["version"]).version===1}
  catch{return false}
 }
 async resourceExecutionAvailable(){
  try{const value=exact(await this.request("/internal/v1/resource-capabilities"),["version","retainedDirectoryIdentity"]);return value.version===1&&value.retainedDirectoryIdentity===true}
  catch{return false}
 }
 async acknowledgeCodexDelivery(generation:string,executionId:string){
  const value=exact(await this.request(`/internal/v1/executions/${executionId}/deliverables`,"POST"),
   ["generation","executionId"]);
  if(value.generation!==generation||value.executionId!==executionId)throw new ExecutorGenerationError();
 }
 async codexDelivery(generation:string,executionId:string){
  const bundle=exact(await this.request(`/internal/v1/executions/${executionId}/deliverables`,"GET",undefined,this.timeouts.storageMs),
   ["generation","executionId","delivery"]);
  if(bundle.generation!==generation||bundle.executionId!==executionId)throw new ExecutorGenerationError();
  return parseCodexDelivery(bundle.delivery);
 }
 async codexToolCall(generation:string,executionId:string){
  const value=exact(await this.request(`/internal/v1/executions/${executionId}/tool`),["generation","executionId","call"]);
  if(value.generation!==generation||value.executionId!==executionId)throw new ExecutorGenerationError();
  return value.call===null?null:parseCodexToolCall(value.call);
 }
 async codexToolResult(generation:string,executionId:string,result:CodexToolResult){
  const value=exact(await this.request(`/internal/v1/executions/${executionId}/tool`,"POST",result),["generation","executionId"]);
  if(value.generation!==generation||value.executionId!==executionId)throw new ExecutorGenerationError();
 }
 private async reconcileAmbiguousStart(
  generation:string,
  primary:ExecutorTransportError|ExecutorProtocolError,
 ):Promise<WorkflowTurnResult>{
  const lostAt=Date.now();
  let escalated=false;
  let secondaryCause:RunnerFailureCause|undefined;
  const unconfirmed=(reason:"runner_restarted"|"turn_start_ambiguous"):WorkflowTurnResult=>{
   const {failureCause,upstreamHttpStatus}=primary.details;
   return {ok:false,reason,diagnostic:{
    origin:"executor",cause:failureCause??"job_reconciliation_failed",executionOutcome:"unconfirmed",
    ...(upstreamHttpStatus!==undefined?{upstreamHttpStatus}:{}),...(secondaryCause?{secondaryCause}:{}),
   }};
  };
  for(;;){
   await new Promise(resolve=>setTimeout(resolve,250));
   try{
    const current=status(await this.request("/internal/v1/status"));
    if(current.generation!==generation)return unconfirmed("runner_restarted");
    // Observing an idle executor after a lost receipt cannot identify the submitted execution.
    if(current.activeExecutionId===null)return unconfirmed("turn_start_ambiguous");
   }catch(error){
    if(error instanceof ExecutorGenerationError)return unconfirmed("runner_restarted");
    if(!(error instanceof ExecutorTransportError)&&!(error instanceof ExecutorProtocolError))throw error;
    secondaryCause=error.details.failureCause;
   }
   if(!escalated&&Date.now()-lostAt>=this.reconcileAfterMs){
    escalated=true;
    await this.uncertain?.().catch(()=>{secondaryCause??="job_reconciliation_failed"});
   }
  }
 }
 async reconcileUnknownExecution():Promise<WorkflowTurnResult>{let observedGeneration:string|undefined,escalated=false;const started=Date.now();for(;;){try{const current=status(await this.request("/internal/v1/status"));observedGeneration??=current.generation;if(current.generation!==observedGeneration||current.activeExecutionId===null)return{ok:false,reason:"runner_restarted"}}catch(error){if(!(error instanceof ExecutorTransportError)&&!(error instanceof ExecutorProtocolError)&&!(error instanceof ExecutorGenerationError))throw error}if(!escalated&&Date.now()-started>=this.reconcileAfterMs){escalated=true;await this.uncertain?.().catch(()=>{})}await new Promise(resolve=>setTimeout(resolve,250))}}
 async runWorkflowTurn(input:Parameters<NonNullable<AppServerClient["runWorkflowTurn"]>>[0]){const current=await this.executorStatus();try{const start=exact(await this.request(input.resources?"/internal/v1/executions/resources":"/internal/v1/executions","POST",input,input.resources?this.timeouts.storageMs:this.timeouts.requestMs),["executionId","generation"]),executionId=id(start.executionId),generation=id(start.generation);if(generation!==current.generation)return{ok:false,reason:"runner_restarted"} as WorkflowTurnResult;this.observe(generation);input.onStarted?.(generation,executionId);return await this.observeWorkflowTurn(generation,executionId,input.onResourcesPrepared,input.onPlan)}catch(error){if(error instanceof ExecutorGenerationError)return{ok:false,reason:"runner_restarted"} as WorkflowTurnResult;if(error instanceof ExecutorTransportError||error instanceof ExecutorProtocolError)return this.reconcileAmbiguousStart(current.generation,error);throw error}}

 async interruptWorkflowTurn(generation:string,executionId:string){try{const v=exact(await this.request(`/internal/v1/executions/${executionId}/cancel`,"POST"),["executionId","generation","state"]);if(id(v.executionId)!==executionId||id(v.generation)!==generation||!["running","cancelling","completed","failed","cancelled"].includes(String(v.state)))throw new ExecutorProtocolError()}catch(error){if(error instanceof ExecutorGenerationError)throw new SafeError("execution_unavailable",503,{origin:"executor",failureCause:"job_reconciliation_failed"});throw error}}
 async close(){}
}
