import { MAX_CODEX_RESOURCE_WIRE, parseCodexResources, parseCodexToolResult } from "./agent-resources-contract.js";
import {createServer,type IncomingMessage,type ServerResponse} from "node:http";
import {spawn} from "node:child_process";
import {timingSafeEqual} from "node:crypto";
import {AuthenticationService} from "./authentication.js";
import {codexTestResponse,executorCodexConfigOverrides,StdioAppServerClient,type AppServerClient} from "./app-server-client.js";
import {capabilities} from "./capabilities.js";
import {JOB_PROMPT_UTF8_LIMIT,JOB_REQUEST_BODY_LIMIT,loadConfiguration,type RunnerConfiguration} from "./configuration.js";
import {SafeError,safeError} from "./errors.js";
import {diagnoseAuthEnvironment,type AuthEnvironmentDiagnostics} from "./auth-environment-diagnostics.js";
import {diagnoseWorkspace,loadRunnerEnvironments,publicEnvironment} from "./environments.js";
import {PersistentCodexJobRunner,type CodexJobStartInput} from "./job-runner.js";
import {diagnoseSandbox,type SandboxDiagnostics} from "./sandbox-diagnostics.js";
import {createExecutorServer,RemoteExecutorClient} from "./executor.js";
import {EmergencyStopController,unsafeResume} from "./emergency-stop.js";
import type {RunnerFailureEvidence} from "./runner-failure-contract.js";
import {SqliteStorageManager} from "./sqlite-storage.js";
import {RUNNER_RELEASE} from "./release.js";
import {createRepositoryManagerServer,repositoryManagerFromConfiguration,RepositoryManagerClient} from "./repository-manager.js";

export const CONTROLLER_STORAGE_OPERATION_TIMEOUT_MS=105_000;
async function storageOperation<T>(operation:Promise<T>){let timer:NodeJS.Timeout|undefined;try{return await Promise.race([operation,new Promise<T>((_resolve,reject)=>{timer=setTimeout(()=>reject(new SafeError("storage_operation_result_unknown",503)),CONTROLLER_STORAGE_OPERATION_TIMEOUT_MS);timer.unref()})])}finally{if(timer)clearTimeout(timer)}}

export function safeAuthDiagnosticsLog(value:AuthEnvironmentDiagnostics){return{level:"info",event:"auth_environment_diagnostics",codexReady:value.codexAppServerReady,systemCaAvailable:value.systemCaBundlePresent&&value.systemCaBundleReadable&&value.systemCaBundleNonEmpty,ipv4Tls:value.ipv4TlsConnectivity,ipv6Tls:value.ipv6TlsConnectivity,proxyConfigured:value.httpProxyConfigured||value.httpsProxyConfigured||value.allProxyConfigured}}
function jobListLimit(url:URL){for(const key of url.searchParams.keys())if(key!=="limit")throw new SafeError("invalid_request",400);const values=url.searchParams.getAll("limit");if(values.length>1)throw new SafeError("invalid_request",400);if(!values.length)return 25;if(!/^[1-9][0-9]*$/.test(values[0]!)||Number(values[0])>100)throw new SafeError("invalid_request",400);return Number(values[0])}

const json=(response:ServerResponse,status:number,value:unknown)=>{response.writeHead(status,{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"});response.end(JSON.stringify(value));};
function authorized(request:IncomingMessage,secret:string){const supplied=request.headers["x-codex-runner-secret"];if(typeof supplied!=="string")return false;const a=Buffer.from(supplied),b=Buffer.from(secret);return a.length===b.length&&timingSafeEqual(a,b)}
const requestId=(request:IncomingMessage)=>{const value=request.headers["x-adt-request-id"];return typeof value==="string"&&/^adt-[a-f0-9-]{32,64}$/.test(value)&&value.length<=68?value:undefined};
function requestOperation(method:string|undefined,path:string){
 const staticPath=/^\/v1\/(?:capabilities|resource-capabilities|environments|jobs|models|repositories\/(?:publish|inspect|cleanup)|diagnostics\/auth-environment|sqlite-storage(?:\/(?:backups|restore))?|control\/(?:status|emergency-stop|resume)|auth\/(?:status|device\/start|logout)|codex\/test)$/;
 if((method==="GET"||method==="POST")&&staticPath.test(path))return `${method} ${path}`;
 return /^\/v1\/(environments|jobs)\//.exec(path)?.[1]??"unknown";
}
async function boundedBody(request:IncomingMessage,limit:number){let size=0;const chunks:Buffer[]=[];for await(const chunk of request){const value=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);size+=value.length;if(size>limit)throw new SafeError("request_too_large",413);chunks.push(value)}if(size>0&&!request.headers["content-type"]?.startsWith("application/json"))throw new SafeError("json_content_type_required",415);return{size,text:Buffer.concat(chunks).toString("utf8")}}
async function boundedBestEffort<T>(operation:Promise<T>,milliseconds:number):Promise<T|undefined>{let timer:NodeJS.Timeout|undefined;try{return await Promise.race([operation.catch(()=>undefined),new Promise<undefined>(resolve=>{timer=setTimeout(()=>resolve(undefined),milliseconds);timer.unref()})])}finally{if(timer)clearTimeout(timer)}}
type ParsedJob=CodexJobStartInput&{managedTask?:{taskId:string;credential:string;sourceBranch?:string;expectedSourceRevision?:string;expectedBaseRevision?:string;expectedRepository?:{owner:string;repo:string;baseBranch?:string}}};
function parseJob(text:string,withResources=false):ParsedJob{let value:unknown;try{value=JSON.parse(text)}catch{throw new SafeError("invalid_request",400)}if(!value||typeof value!=="object"||Array.isArray(value))throw new SafeError("invalid_request",400);const item=value as Record<string,unknown>,allowed=["idempotencyKey","environmentKey","prompt","model","reasoningEffort","managedTask","conversationRef",...(withResources?["resources"]:[])];if(Object.keys(item).some(key=>!allowed.includes(key))||typeof item.idempotencyKey!=="string"||item.idempotencyKey.length<1||item.idempotencyKey.length>300||typeof item.environmentKey!=="string"||item.environmentKey.length>80||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.environmentKey)||typeof item.prompt!=="string"||Buffer.byteLength(item.prompt)>JOB_PROMPT_UTF8_LIMIT||(item.model!==undefined&&(typeof item.model!=="string"||item.model.length<1||item.model.length>120))||(item.reasoningEffort!==undefined&&(typeof item.reasoningEffort!=="string"||item.reasoningEffort.length<1||item.reasoningEffort.length>40))||(item.conversationRef!==undefined&&(typeof item.conversationRef!=="string"||!/^[a-f0-9]{48}$/.test(item.conversationRef))))throw new SafeError("invalid_request",400);if(item.managedTask!==undefined){const m=item.managedTask as Record<string,unknown>;if(!m||typeof m!=="object"||Array.isArray(m)||Object.keys(m).some(k=>!["taskId","credential","sourceBranch","expectedSourceRevision","expectedBaseRevision","expectedRepository"].includes(k))||typeof m.taskId!=="string"||!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(m.taskId)||typeof m.credential!=="string"||!m.credential||m.credential.length>2048||(m.sourceBranch!==undefined&&(typeof m.sourceBranch!=="string"||!/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(m.sourceBranch)))||[m.expectedSourceRevision,m.expectedBaseRevision].some(value=>value!==undefined&&(typeof value!=="string"||!/^[a-f0-9]{40}$/.test(value)))||
      (m.expectedBaseRevision!==undefined&&(m.sourceBranch===undefined||m.expectedSourceRevision===undefined))||(m.expectedRepository!==undefined&&(!m.expectedRepository||typeof m.expectedRepository!=="object"||Array.isArray(m.expectedRepository)||Object.keys(m.expectedRepository).some(key=>!["owner","repo","baseBranch"].includes(key))||!Object.hasOwn(m.expectedRepository,"owner")||!Object.hasOwn(m.expectedRepository,"repo")||typeof (m.expectedRepository as Record<string,unknown>).owner!=="string"||typeof (m.expectedRepository as Record<string,unknown>).repo!=="string"||(Object.hasOwn(m.expectedRepository,"baseBranch")&&(typeof (m.expectedRepository as Record<string,unknown>).baseBranch!=="string"||!(m.expectedRepository as Record<string,string>).baseBranch||String((m.expectedRepository as Record<string,unknown>).baseBranch).length>255)))))throw new SafeError("invalid_request",400)}if(withResources)item.resources=parseCodexResources(item.resources);return item as unknown as ParsedJob}
export function createRunnerServer(configuration:RunnerConfiguration,appServer:AppServerClient=configuration.role==="controller"?new RemoteExecutorClient(configuration.executorBaseUrl!,configuration.executorSigningPrivateKey!):new StdioAppServerClient(configuration.codexCommand,configuration.runnerVersion),diagnostics:()=>Promise<AuthEnvironmentDiagnostics>=()=>diagnoseAuthEnvironment({environment:{...process.env,CODEX_HOME:configuration.codexHome,CODEX_SQLITE_HOME:configuration.sqliteHome,
 CODEX_RUNNER_SQLITE_BACKUP_ROOT:configuration.sqliteBackupRoot},codexCommand:configuration.codexCommand,codexAppServerReady:()=>appServer.readiness(),...((appServer as StdioAppServerClient).startupDiagnostic?{appServerStartup:()=>(appServer as StdioAppServerClient).startupDiagnostic()}: {})}),sandboxDiagnostics:(environment:import("./environments.js").RunnerEnvironment)=>Promise<SandboxDiagnostics>=environment=>diagnoseSandbox(environment,configuration.codexCommand)){
 const stateDirectory=configuration.stateDirectory??`/tmp/adt-codex-runner-${process.pid}`,auth=new AuthenticationService(appServer),emergency=EmergencyStopController.create(stateDirectory,configuration.redeployWebhook),repositoryClient=configuration.role==="controller"?new RepositoryManagerClient(configuration.repositoryManagerBaseUrl!,configuration.executorSigningPrivateKey!):undefined;void emergency.catch(error=>{
  const failure=safeError(error);
  console.error(JSON.stringify({event:"runner_control_state_unavailable",code:failure.code,...failure.details}));
 });if(configuration.role==="controller"&&appServer instanceof RemoteExecutorClient)appServer.setUncertainExecutionHandler(async()=>{await (await emergency).triggerAutomaticHardRestart()});const resources=loadRunnerEnvironments(configuration.environmentsFile,configuration.role!=="controller").then(async environments=>({environments,jobs:await PersistentCodexJobRunner.create(appServer,environments,stateDirectory,configuration.jobDurationMs??7_000_000,30_000,undefined,configuration.environmentsFile!==undefined,configuration.role==="controller",configuration.role==="controller"?async()=>{await (await emergency).triggerAutomaticHardRestart()}:undefined)})).then(value=>({value}),error=>({error:new SafeError("workflow_resources_unavailable",503,safeError(error).details)})),workflowResources=async()=>{const result=await resources;if("error" in result)throw result.error;return result.value},refreshEnvironment=async(environment:import("./environments.js").RunnerEnvironment)=>{
  if(configuration.role!=="controller")return environment;
  delete environment.readinessFailure;
  try{
   const executor=await (appServer as RemoteExecutorClient).workspaceDiagnostics(environment.key,environment.cwd,environment.sandbox);
   const repository=environment.repository?await repositoryClient!.status({environmentKey:environment.key}):undefined;
   environment.ready=environment.enabled&&environment.sandbox==="workspace-write"&&executor.filesystemReady&&(repository?.ready??true);
   if(repository?.diagnostic)environment.readinessFailure=repository.diagnostic;
  }catch(error){environment.ready=false;environment.readinessFailure=safeError(error).details}
  return environment;
 },controlStatus=async(includeEvidence=false)=>{
  const stop=await emergency;
  let executor:Awaited<ReturnType<RemoteExecutorClient["executorStatus"]>>|null=null;
  let executorFailure:RunnerFailureEvidence|undefined;
  if(configuration.role==="controller"){
   try{
    executor=await (appServer as RemoteExecutorClient).executorStatus();
   }catch(error){
    executorFailure={origin:"executor",...safeError(error).details};
   }
  }
  const snapshot=stop.snapshot();
  if(!includeEvidence)delete snapshot.hardRestart.failure;
  return{...snapshot,role:configuration.role??"integrated",
   executor:executor?{healthy:executor.healthy,generation:executor.generation,activeExecutionId:executor.activeExecutionId,
    activity:executor.activity,boundary:executor.boundary}:null,
   ...(includeEvidence&&executorFailure?{executorFailure}:{}),
  };
 };
 return createServer({requestTimeout:65_000,headersTimeout:10_000},async(request,response)=>{const url=URL.parse(request.url??"/","http://runner.invalid");if(!url)return json(response,400,{error:"invalid_request"});const path=url.pathname,includeDiagnostics=request.headers["x-adt-runner-diagnostics"]==="1";try{
  if(request.method==="GET"&&path==="/health")return json(response,200,{ok:true});if(!path.startsWith("/v1/")||!authorized(request,configuration.sharedSecret!))throw new SafeError("unauthorized",401);
  const limit=request.method==="POST"&&path==="/v1/jobs/resources"?MAX_CODEX_RESOURCE_WIRE:request.method==="POST"&&path==="/v1/jobs"?(configuration.jobRequestBodyLimit??JOB_REQUEST_BODY_LIMIT):configuration.requestBodyLimit,body=await boundedBody(request,limit);
  if(request.method==="GET"&&path==="/v1/capabilities")return json(response,200,capabilities(configuration.runnerVersion,await appServer.readiness(),configuration.deviceAuthCompatible));
  if(request.method==="GET"&&path==="/v1/resource-capabilities"){
   if(configuration.role!=="controller"||!await appServer.resourceExecutionAvailable?.())throw new SafeError("operation_unavailable",409);
   return json(response,200,{version:1,approvalBudget:true,deliveryAcknowledgement:true,...(await appServer.planReportingAvailable?.()?{planReporting:true}:{})});
  }
  if(request.method==="GET"&&path==="/v1/environments"){const value=await workflowResources();for(const environment of value.environments)await refreshEnvironment(environment);return json(response,200,{environments:value.environments.map(environment=>publicEnvironment(environment,request.headers["x-adt-runner-evidence"]==="1"))})}
  const managedDescriptor=/^\/v1\/environments\/([a-z0-9]+(?:-[a-z0-9]+)*)\/managed-repository$/.exec(path);if(request.method==="GET"&&managedDescriptor){const value=await workflowResources(),environment=value.environments.find(item=>item.key===managedDescriptor[1]);if(!environment)throw new SafeError("unknown_environment",404);if(!environment.repository)throw new SafeError("managed_repository_unavailable",409);return json(response,200,{environmentKey:environment.key,managed:true,owner:environment.repository.owner,repository:environment.repository.repo,baseBranch:environment.repository.baseBranch})}
  const environmentDiagnostics=/^\/v1\/environments\/([a-z0-9]+(?:-[a-z0-9]+)*)\/diagnostics$/.exec(path);if(request.method==="GET"&&environmentDiagnostics){const value=await workflowResources(),environment=value.environments.find(item=>item.key===environmentDiagnostics[1]);if(!environment)throw new SafeError("unknown_environment",404);return json(response,200,configuration.role==="controller"?await (appServer as RemoteExecutorClient).workspaceDiagnostics(environment.key,environment.cwd,environment.sandbox):await diagnoseWorkspace(environment))}
  const repositoryDiagnostics=/^\/v1\/environments\/([a-z0-9]+(?:-[a-z0-9]+)*)\/repository-diagnostics$/.exec(path);if(request.method==="GET"&&repositoryDiagnostics){const value=await workflowResources(),environment=value.environments.find(item=>item.key===repositoryDiagnostics[1]);if(!environment)throw new SafeError("unknown_environment",404);if(!environment.repository||!repositoryClient)throw new SafeError("operation_unavailable",409);return json(response,200,await repositoryClient.status({environmentKey:environment.key}))}
  const sandboxRoute=/^\/v1\/environments\/([a-z0-9]+(?:-[a-z0-9]+)*)\/sandbox-diagnostics$/.exec(path);if(request.method==="GET"&&sandboxRoute){const value=await workflowResources(),environment=value.environments.find(item=>item.key===sandboxRoute[1]);if(!environment)throw new SafeError("unknown_environment",404);const result=configuration.role==="controller"?await (appServer as RemoteExecutorClient).executionBoundaryDiagnostics(environment.key,environment.sandbox):await sandboxDiagnostics(environment);if(result.status!=="available")console.log(JSON.stringify({level:"info",event:"runner_sandbox_diagnostic",...(requestId(request)?{clientRequestId:requestId(request)}:{}),environmentKey:environment.key,status:result.status,backend:result.backend,reason:result.reason}));return json(response,200,result)}
  if(request.method==="GET"&&path==="/v1/models"){const status=await appServer.status() as {account?:unknown};if(!status?.account)throw new SafeError("authentication_failed",401);if(!appServer.listModels)throw new SafeError("app_server_unavailable",503);return json(response,200,{models:(await appServer.listModels()).map(model=>({id:model.id,displayName:model.displayName,isDefault:model.isDefault,defaultReasoningEffort:model.defaultReasoningEffort,supportedReasoningEfforts:model.supportedReasoningEfforts}))})}
  if(request.method==="POST"&&(path==="/v1/jobs"||path==="/v1/jobs/resources")){if(path.endsWith("/resources")&&(configuration.role!=="controller"||!await appServer.resourceExecutionAvailable?.()))throw new SafeError("operation_unavailable",409);if((await emergency).snapshot().emergencyStopped)throw new SafeError("emergency_stopped",503);const value=await workflowResources(),input=parseJob(body.text,path.endsWith("/resources")),environment=value.environments.find(item=>item.key===input.environmentKey);if(input.resources?.planReporting&&!await appServer.planReportingAvailable?.())throw new SafeError("operation_unavailable",409);if(environment)await refreshEnvironment(environment);if(environment?.repository&&(!input.managedTask||!repositoryClient))throw new SafeError("managed_task_required",409);if(!environment?.repository&&input.managedTask)throw new SafeError("invalid_request",400);const stop=await emergency,safeInput={idempotencyKey:input.idempotencyKey,environmentKey:input.environmentKey,prompt:input.prompt,...(input.resources?{resources:input.resources}:{}),...(input.model?{model:input.model}:{}),...(input.reasoningEffort?{reasoningEffort:input.reasoningEffort}:{}),...(input.conversationRef?{conversationRef:input.conversationRef}:{}),...(input.managedTask?{managedTaskId:input.managedTask.taskId,...(input.managedTask.sourceBranch?{sourceBranch:input.managedTask.sourceBranch}:{}),...(input.managedTask.expectedSourceRevision?{expectedSourceRevision:input.managedTask.expectedSourceRevision}:{}),...(input.managedTask.expectedBaseRevision?{expectedBaseRevision:input.managedTask.expectedBaseRevision}:{})}:{})},job=await value.jobs.start(safeInput,undefined,environment?.repository?async admitted=>{const prepared=await repositoryClient!.prepare({environmentKey:input.environmentKey,...input.managedTask!}) as {cwd:unknown;branch:unknown};if(typeof prepared.cwd!=="string"||typeof prepared.branch!=="string"||!/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(prepared.branch))throw new SafeError("repository_manager_invalid_response",503,{origin:"repository_manager",failureCause:"repository_manager_response_invalid"});return{...admitted,cwd:prepared.cwd,ready:true,preparedManagedBranch:prepared.branch}}:undefined,()=>!stop.snapshot().emergencyStopped);console.log(JSON.stringify({level:"info",event:"runner_job_admitted",...(requestId(request)?{clientRequestId:requestId(request)}:{}),jobId:job.jobId,environmentKey:input.environmentKey}));return json(response,202,job)}
  if(request.method==="POST"&&path==="/v1/repositories/publish"){if(!repositoryClient)throw new SafeError("operation_unavailable",409);let value:unknown;try{value=JSON.parse(body.text)}catch{throw new SafeError("invalid_request",400)}return json(response,200,await repositoryClient.publish(value))}
  if(request.method==="POST"&&path==="/v1/repositories/inspect"){if(!repositoryClient)throw new SafeError("operation_unavailable",409);let value:unknown;try{value=JSON.parse(body.text)}catch{throw new SafeError("invalid_request",400)}return json(response,200,await repositoryClient.inspect(value))}
  if(request.method==="POST"&&path==="/v1/repositories/cleanup"){if(!repositoryClient)throw new SafeError("operation_unavailable",409);let value:unknown;try{value=JSON.parse(body.text)}catch{throw new SafeError("invalid_request",400)}return json(response,200,await repositoryClient.cleanup(value))}
  if(request.method==="GET"&&path==="/v1/jobs"){if(body.size)throw new SafeError("invalid_request",400);return json(response,200,(await workflowResources()).jobs.list(jobListLimit(url),request.headers["x-adt-runner-diagnostics"]==="1"))}
  const lookup=/^\/v1\/jobs\/by-idempotency\/([a-f0-9]{64})$/.exec(path);if(request.method==="GET"&&lookup){const value=await workflowResources();const found=value.jobs.lookup(lookup[1]!,includeDiagnostics);return found?json(response,200,found):json(response,404,{error:"not_found"})}
  const integration=/^\/v1\/jobs\/([a-f0-9]{48})\/(tool|approval-wait|deliverables)$/.exec(path);
  if(integration){
   if(configuration.role!=="controller")throw new SafeError("operation_unavailable",409);
   if(integration[2]!=="deliverables"&&(await emergency).snapshot().emergencyStopped)throw new SafeError("emergency_stopped",503);
   const {jobs}=await workflowResources(),jobId=integration[1]!;
   if(integration[2]==="deliverables"&&request.method==="GET")return json(response,200,{jobId,delivery:await jobs.delivery(jobId)});
   if(integration[2]==="deliverables"&&request.method==="POST"){
    let value:unknown;
    try{value=JSON.parse(body.text)}catch{throw new SafeError("invalid_request",400)}
    if(!value||typeof value!=="object"||Object.keys(value).length!==1||!("digest" in value)||typeof value.digest!=="string")
     throw new SafeError("invalid_request",400);
    await jobs.acknowledgeDelivery(jobId,value.digest);
    return json(response,200,{jobId});
   }
   if(integration[2]==="tool"&&request.method==="GET")return json(response,200,{jobId,call:await jobs.toolCall(jobId)});
   if(integration[2]==="approval-wait"&&request.method==="POST"){
    let value:Record<string,unknown>;
    try{value=JSON.parse(body.text)}catch{throw new SafeError("invalid_request",400)}
    if(!value||typeof value!=="object"||Object.keys(value).length!==4||
      !Object.hasOwn(value,"until")||value.until!==null&&!Number.isSafeInteger(value.until))
     throw new SafeError("invalid_request",400);
    const {until,...identity}=value;
    const call=parseCodexToolResult({...identity,text:"",success:false});
    await jobs.toolApprovalWait(jobId,call,until as number|null);
    return json(response,200,{jobId});
   }
   if(integration[2]==="tool"&&request.method==="POST"){
    let value:unknown;try{value=JSON.parse(body.text)}catch{throw new SafeError("invalid_request",400)}
    await jobs.toolResult(jobId,parseCodexToolResult(value));
    return json(response,200,{jobId});
   }
   throw new SafeError("not_found",404);
  }
  const job=/^\/v1\/jobs\/([a-f0-9]{48})(\/cancel)?$/.exec(path);if(job&&request.method==="GET"&&!job[2])return json(response,200,(await workflowResources()).jobs.get(job[1]!,includeDiagnostics));if(job&&request.method==="POST"&&job[2]){if(body.size)throw new SafeError("invalid_request",400);return json(response,200,await (await workflowResources()).jobs.cancel(job[1]!,includeDiagnostics))}
  if(request.method==="GET"&&path==="/v1/diagnostics/auth-environment"){const result=configuration.role==="controller"?await (appServer as RemoteExecutorClient).authEnvironmentDiagnostics():await diagnostics();console.log(JSON.stringify(safeAuthDiagnosticsLog(result)));return json(response,200,result)}
  if(request.method==="GET"&&path==="/v1/sqlite-storage"){
   const report=configuration.role==="controller"?await (appServer as RemoteExecutorClient).sqliteStorage():
    {status:await new SqliteStorageManager(configuration,RUNNER_RELEASE.codexVersion).status(),backups:[]};
   const status={...report.status};
   if(request.headers["x-adt-runner-evidence"]!=="1"){
    delete status.omittedBackupSets;
    delete status.lastBackupFailure;
   }
   return json(response,200,{...report,status});
  }
  if(request.method==="POST"&&path==="/v1/sqlite-storage/backups"){if(body.size)throw new SafeError("invalid_request",400);if(configuration.role!=="controller")throw new SafeError("operation_unavailable",409);return json(response,201,{backup:await storageOperation((appServer as RemoteExecutorClient).createSqliteBackup())})}
  if(request.method==="POST"&&path==="/v1/sqlite-storage/restore"){let value:unknown;try{value=JSON.parse(body.text)}catch{throw new SafeError("invalid_request",400)}if(!value||typeof value!=="object"||Array.isArray(value)||Object.keys(value).length!==1||typeof (value as {backupId?:unknown}).backupId!=="string")throw new SafeError("invalid_request",400);if(configuration.role!=="controller")throw new SafeError("operation_unavailable",409);return json(response,200,await storageOperation((appServer as RemoteExecutorClient).restoreSqliteBackup((value as {backupId:string}).backupId)))}
  if(request.method==="GET"&&path==="/v1/control/status")return json(response,200,await controlStatus(request.headers["x-adt-runner-evidence"]==="1"))
  if(request.method==="POST"&&path==="/v1/control/emergency-stop"){if(body.size)throw new SafeError("invalid_request",400);const stop=await emergency;await stop.latch();let executor:Awaited<ReturnType<RemoteExecutorClient["executorStatus"]>>|undefined;try{if(configuration.role==="controller"){executor=await boundedBestEffort((appServer as RemoteExecutorClient).executorStatus(),500);if(executor?.generation)await stop.recordStoppedGeneration(executor.generation).catch(()=>undefined)}const value=await boundedBestEffort(workflowResources(),500),current=value?.jobs.list(1).capacity.activeJobId;if(value&&current){await boundedBestEffort(value.jobs.cancel(current),500);const deadline=Date.now()+1_500;while(value.jobs.list(1).capacity.activeJobId&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,50))}}finally{if(configuration.role==="controller")await stop.triggerHardRestart()}const snapshot=stop.snapshot();if(request.headers["x-adt-runner-evidence"]!=="1")delete snapshot.hardRestart.failure;return json(response,200,{...snapshot,role:configuration.role??"integrated",executor:executor?{healthy:executor.healthy,generation:executor.generation,activeExecutionId:executor.activeExecutionId,activity:executor.activity,boundary:executor.boundary}:null})}
  if(request.method==="POST"&&path==="/v1/control/resume"){
   if(body.size)throw new SafeError("invalid_request",400);
   const stop=await emergency;
   if(stop.snapshot().emergencyStopped&&!stop.restartPhaseComplete())throw unsafeResume("control_restart_pending");
   let executor:Awaited<ReturnType<RemoteExecutorClient["executorStatus"]>>|null=null;
   if(configuration.role==="controller"){
    try{
     executor=await (appServer as RemoteExecutorClient).executorStatus();
    }catch(error){
     if(stop.snapshot().emergencyStopped){
      const details=safeError(error).details;
      throw new SafeError("unsafe_resume",409,{origin:"executor",failureCause:"executor_status_unavailable",...details});
     }
    }
   }
   const jobs=(await workflowResources()).jobs.list(1);
   const generation=configuration.role==="controller"?(executor?.healthy?executor.generation:undefined):"integrated";
   const idle=configuration.role==="controller"?executor?.healthy===true&&executor.activeExecutionId===null:jobs.capacity.activeJobId===null;
   await stop.resume(generation,idle);
   return json(response,200,await controlStatus(request.headers["x-adt-runner-evidence"]==="1"));
  }
  if(request.method==="GET"&&path==="/v1/auth/status")return json(response,200,await auth.status());if(request.method==="POST"&&path==="/v1/auth/device/start")return json(response,200,await auth.startDevice());if(request.method==="POST"&&path==="/v1/auth/logout")return json(response,200,await auth.logout());if(request.method==="POST"&&path==="/v1/codex/test"){if(body.size!==0)throw new SafeError("invalid_request",400);if(!appServer.testCodex)return json(response,503,{ok:false,reason:"app_server_unavailable"});return json(response,200,codexTestResponse(await appServer.testCodex(),request.headers["x-adt-runner-diagnostics"]==="1"))}throw new SafeError("not_found",404);
 }catch(error){const safe=safeError(error),details=safe.details;console.error(JSON.stringify({level:"error",event:"runner_operation_failed",operation:requestOperation(request.method,path),category:safe.code,...(requestId(request)?{clientRequestId:requestId(request)}:{}),...details}));const publicDetails=request.headers["x-adt-runner-diagnostics"]==="1"?details:
  details.deviceAuthReason?{deviceAuthReason:details.deviceAuthReason,jsonRpcCode:details.jsonRpcCode,upstreamHttpStatus:details.upstreamHttpStatus}:{};
  json(response,safe.status,{error:safe.code,...(safe.status===401?{}:publicDetails)});}}).on("close",()=>void appServer.close().catch(()=>undefined));
}
if(process.argv[1]===new URL(import.meta.url).pathname){const config=await loadConfiguration();
 if(config.redeployConfigurationInvalid)console.error(JSON.stringify({level:"error",event:"runner_capability_configuration_invalid",capability:"executor_redeploy"}));
 if(config.role==="repository-manager"){const server=createRepositoryManagerServer(config,await repositoryManagerFromConfiguration(config));server.listen(config.port,config.host,()=>console.log(JSON.stringify({level:"info",event:"runner_started",role:config.role,port:config.port,externalSecretLoaded:false})));const stop=()=>server.close(()=>process.exit(0));process.on("SIGTERM",stop);process.on("SIGINT",stop)}else{const storage=new SqliteStorageManager(config,RUNNER_RELEASE.codexVersion);if(config.role!=="controller"){await storage.initialize().catch(error=>{
 const failure=safeError(error);
 console.error(JSON.stringify({level:"error",event:"runner_sqlite_startup_failed",role:config.role,code:failure.code,...failure.details}));
 throw new Error(failure.code);
});storage.startScheduler()}const app=config.role==="controller"?new RemoteExecutorClient(config.executorBaseUrl!,config.executorSigningPrivateKey!):new StdioAppServerClient(config.codexCommand,config.runnerVersion,8_000,spawn,52_000,2_000,config.role==="executor"?executorCodexConfigOverrides({...process.env,CODEX_SQLITE_HOME:config.sqliteHome}):[]),server=config.role==="executor"?createExecutorServer(config,app,undefined,storage):createRunnerServer(config,app);server.listen(config.port,config.host,()=>console.log(JSON.stringify({level:"info",event:"runner_started",role:config.role,port:config.port,externalSecretLoaded:config.role!=="executor"})));const stop=()=>server.close(()=>process.exit(0));process.on("SIGTERM",stop);process.on("SIGINT",stop)}}
