import { parseCodexDelivery, MAX_CODEX_RESOURCE_WIRE, type CodexDelivery, type CodexResources, type CodexToolResult } from "./agent-resources-contract.js";
import {createHash,randomBytes} from "node:crypto";
import {readFile,readdir,rename,stat,writeFile} from "node:fs/promises";
import {join} from "node:path";
import type {AppServerClient,WorkflowTurnResult} from "./app-server-client.js";
import type {RunnerEnvironment} from "./environments.js";
import {ensureStateDirectory} from "./environments.js";
import {SafeError,safeError} from "./errors.js";
import {jobFailureReasons,parseRunnerJobDiagnostic,type JobFailureReason,type RunnerFailureCause,type RunnerJobDiagnostic} from "./runner-failure-contract.js";
export type {JobFailureReason} from "./runner-failure-contract.js";

export interface CodexJobStartInput{idempotencyKey:string;environmentKey:string;prompt:string;model?:string;reasoningEffort?:string;managedTaskId?:string;sourceBranch?:string;expectedSourceRevision?:string;expectedBaseRevision?:string;conversationRef?:string;resources?:CodexResources}
export type PreparedCodexJobEnvironment=RunnerEnvironment&{preparedManagedBranch?:string};
export type CodexJobEnvironmentPreparation=(environment:RunnerEnvironment)=>Promise<PreparedCodexJobEnvironment>;
export type CodexJobStatus=({jobId:string;state:"queued"|"running"}|{jobId:string;state:"completed";outputText:string}
 |{jobId:string;state:"failed";reason:JobFailureReason}|{jobId:string;state:"cancelled"})&{diagnostic?:RunnerJobDiagnostic;resourcesPrepared?:true};
export type CodexJobCancellation=CodexJobStatus|{jobId:string;state:"cancellation_pending";diagnostic?:RunnerJobDiagnostic};
type RecordState="queued"|"running"|"cancelling"|"completed"|"failed"|"cancelled";
export type CodexJobOperationalSummary={jobId:string;idempotencyDigest:string;environmentKey:string;state:RecordState;reason?:JobFailureReason;diagnostic?:RunnerJobDiagnostic;createdAt:string;updatedAt:string};
export type CodexJobOperationalList={capacity:{maxActive:1;activeJobId:string|null};jobs:CodexJobOperationalSummary[]};
type JobRecord={schemaVersion:1|2;revision:number;diagnostic?:RunnerJobDiagnostic;jobId:string;idempotencyDigest:string;fingerprint:string;environmentKey:string;state:RecordState;outputText?:string;reason?:JobFailureReason;threadId?:string;turnId?:string;conversationThreadId?:string;createdAt:string;updatedAt:string;resourceExecution?:true;deliverables?:true;resourcesPrepared?:true};
type RuntimeControl={interruptIntent:boolean;interruptSent:boolean;forcedTerminal:boolean;terminalPending?:boolean;liveDiagnostic?:RunnerJobDiagnostic;escalationTimer?:NodeJS.Timeout;startedWrite?:Promise<void>;persistenceError?:unknown};
type PersistenceHook=(snapshot:Readonly<JobRecord>)=>Promise<void>;
const JOB_ID=/^[a-f0-9]{48}$/,DIGEST=/^[a-f0-9]{64}$/;
const digest=(value:string)=>createHash("sha256").update(value,"utf8").digest("hex");
const fingerprint=(input:CodexJobStartInput)=>digest(JSON.stringify({environmentKey:input.environmentKey,prompt:input.prompt,model:input.model??null,reasoningEffort:input.reasoningEffort??null,...(input.managedTaskId?{managedTaskId:input.managedTaskId,sourceBranch:input.sourceBranch??null,...(input.expectedSourceRevision?{expectedSourceRevision:input.expectedSourceRevision}:{}),...(input.expectedBaseRevision?{expectedBaseRevision:input.expectedBaseRevision}:{})}:{}),conversationRef:input.conversationRef??null,...(input.resources?{resources:digest(JSON.stringify(input.resources))}:{})}));
export const idempotencyDigest=digest;
export class PersistentCodexJobRunner{
 private readonly app:AppServerClient;private readonly environments:RunnerEnvironment[];private readonly stateDirectory:string;private readonly durationMs:number;private readonly cleanupMs:number;private readonly persistenceHook?:PersistenceHook;private readonly environmentsConfigured:boolean;private readonly boundedExecutionPlane:boolean;private readonly hardStop?:()=>Promise<void>;
 private records=new Map<string,JobRecord>();private byDigest=new Map<string,string>();private writes=new Map<string,Promise<void>>();private controls=new Map<string,RuntimeControl>();private activeJob?:string;private admission=Promise.resolve();private storageHealthy=true;
 private constructor(app:AppServerClient,environments:RunnerEnvironment[],stateDirectory:string,durationMs:number,cleanupMs:number,persistenceHook:PersistenceHook|undefined,environmentsConfigured:boolean,boundedExecutionPlane:boolean,hardStop?:()=>Promise<void>){this.app=app;this.environments=environments;this.stateDirectory=stateDirectory;this.durationMs=durationMs;this.cleanupMs=cleanupMs;this.persistenceHook=persistenceHook;this.environmentsConfigured=environmentsConfigured;this.boundedExecutionPlane=boundedExecutionPlane;this.hardStop=hardStop}
 static async create(app:AppServerClient,environments:RunnerEnvironment[],stateDirectory:string,durationMs=7_000_000,cleanupMs=30_000,persistenceHook?:PersistenceHook,environmentsConfigured=true,boundedExecutionPlane=false,hardStop?:()=>Promise<void>){const value=new PersistentCodexJobRunner(app,environments,stateDirectory,durationMs,cleanupMs,persistenceHook,environmentsConfigured,boundedExecutionPlane,hardStop);try{await ensureStateDirectory(stateDirectory);await value.load();return value}
  catch(error){
   const invalid=error instanceof Error&&error.message==="job_state_untrusted";
   throw new SafeError("workflow_resources_unavailable",503,{...safeError(error).details,failureCause:invalid?"job_state_invalid":"job_state_read_failed"});
  }}
 private path(id:string){return join(this.stateDirectory,`${id}.json`)}
 private persist(record:JobRecord){record.schemaVersion=record.diagnostic?2:1;record.revision++;record.updatedAt=new Date().toISOString();const immutable={...record},snapshot=JSON.stringify(immutable),previous=this.writes.get(record.jobId)??Promise.resolve();const write=previous.then(async()=>{await this.persistenceHook?.(immutable);const path=this.path(record.jobId),temp=`${path}.${immutable.revision}.${randomBytes(8).toString("hex")}.tmp`;if(Buffer.byteLength(snapshot)>300_000)throw new Error("job_state_too_large");await writeFile(temp,snapshot,{mode:0o600,flag:"wx"});await rename(temp,path)});this.writes.set(record.jobId,write);return write}
 private parsePersisted(raw:string,file:string):JobRecord{if(Buffer.byteLength(raw)>300_000)throw new Error("job_state_untrusted");let value:unknown;try{value=JSON.parse(raw)}catch{throw new Error("job_state_untrusted")}if(!value||typeof value!=="object"||Array.isArray(value))throw new Error("job_state_untrusted");const v=value as Record<string,unknown>,allowed=new Set(["schemaVersion","revision","jobId","idempotencyDigest","fingerprint","environmentKey","state","outputText","reason","threadId","turnId","conversationThreadId","createdAt","updatedAt","diagnostic","resourceExecution","deliverables","resourcesPrepared"]),states=new Set<RecordState>(["queued","running","cancelling","completed","failed","cancelled"]),reasons=new Set<JobFailureReason>(jobFailureReasons);if(Object.keys(v).some(key=>!allowed.has(key))||![1,2].includes(Number(v.schemaVersion))||typeof v.schemaVersion!=="number"||!Number.isSafeInteger(v.revision)||(v.revision as number)<0||typeof v.jobId!=="string"||`${v.jobId}.json`!==file||!JOB_ID.test(v.jobId)||typeof v.idempotencyDigest!=="string"||!DIGEST.test(v.idempotencyDigest)||typeof v.fingerprint!=="string"||!DIGEST.test(v.fingerprint)||typeof v.environmentKey!=="string"||!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v.environmentKey)||v.environmentKey.length>80||typeof v.state!=="string"||!states.has(v.state as RecordState)||typeof v.createdAt!=="string"||!Number.isFinite(Date.parse(v.createdAt))||typeof v.updatedAt!=="string"||!Number.isFinite(Date.parse(v.updatedAt)))throw new Error("job_state_untrusted");if((v.conversationThreadId!==undefined&&(typeof v.conversationThreadId!=="string"||v.conversationThreadId.length<1||v.conversationThreadId.length>256))||(v.threadId!==undefined&&(typeof v.threadId!=="string"||v.threadId.length<1||v.threadId.length>256))||(v.turnId!==undefined&&(typeof v.turnId!=="string"||v.turnId.length<1||v.turnId.length>256)))throw new Error("job_state_untrusted");if(v.state==="completed"?(typeof v.outputText!=="string"||Buffer.byteLength(v.outputText)>262_144||v.reason!==undefined):(v.outputText!==undefined))throw new Error("job_state_untrusted");if(v.state==="failed"?(typeof v.reason!=="string"||!reasons.has(v.reason as JobFailureReason)):(v.reason!==undefined))throw new Error("job_state_untrusted");
  if((v.resourceExecution!==undefined&&v.resourceExecution!==true)||
     (v.deliverables!==undefined&&(v.deliverables!==true||v.resourceExecution!==true))||
     (v.resourcesPrepared!==undefined&&(v.resourcesPrepared!==true||v.resourceExecution!==true))||
     (v.resourceExecution&&v.conversationThreadId!==undefined))throw new Error("job_state_untrusted");
  const diagnostic=parseRunnerJobDiagnostic(v.diagnostic);
  if(v.schemaVersion===1?v.diagnostic!==undefined:!diagnostic||diagnostic.persistence!==undefined)
   throw new Error("job_state_untrusted");
  return v as JobRecord;
 }
 private async load(){const resume:JobRecord[]=[];for(const file of await readdir(this.stateDirectory)){if(!/^[a-f0-9]{48}\.json$/.test(file))continue;const value=this.parsePersisted(await readFile(join(this.stateDirectory,file),"utf8"),file);if(this.records.has(value.jobId)||this.byDigest.has(value.idempotencyDigest))throw new Error("job_state_untrusted");if(["queued","running","cancelling"].includes(value.state)){if(this.boundedExecutionPlane&&((value.threadId&&value.turnId&&this.app.observeWorkflowTurn)||this.app.reconcileUnknownExecution)){if(this.activeJob)throw new Error("job_state_untrusted");this.activeJob=value.jobId;this.controls.set(value.jobId,{interruptIntent:value.state==="cancelling",interruptSent:false,forcedTerminal:false});resume.push(value)}else{this.note(value,{origin:"runner",cause:"job_reconciliation_failed",executionOutcome:value.state==="queued"?"not_started":"unconfirmed",primaryReason:"runner_restarted"});
   value.state="failed";value.reason="runner_restarted";delete value.threadId;delete value.turnId;await this.persist(value)}}this.records.set(value.jobId,value);this.byDigest.set(value.idempotencyDigest,value.jobId)}for(const value of resume)void this.resumePersisted(value)}
 private note(record:JobRecord,diagnostic:RunnerJobDiagnostic){
  console.error(JSON.stringify({level:"error",event:"runner_job_failure_observed",jobId:record.jobId,...diagnostic}));
  if(diagnostic.persistence==="unavailable"){
   const control=this.controls.get(record.jobId);
   if(control)control.liveDiagnostic=diagnostic;
  }else record.diagnostic=diagnostic;
 }
 private failureEvidence(error:unknown,fallback:RunnerFailureCause,executionOutcome:RunnerJobDiagnostic["executionOutcome"]):RunnerJobDiagnostic{
  const {failureCause,origin="runner",incidentId,upstreamHttpStatus,jsonRpcCode,exitCode,secondaryCause}=safeError(error).details;
  return parseRunnerJobDiagnostic({cause:failureCause&&failureCause!=="unexpected_runner_failure"?failureCause:fallback,
   origin,executionOutcome,incidentId,upstreamHttpStatus,jsonRpcCode,exitCode,secondaryCause})??{cause:fallback,origin:"runner",executionOutcome};
 }
 private executionFailure(result:Extract<WorkflowTurnResult,{ok:false}>):RunnerJobDiagnostic{
  const executionOutcome=result.reason==="turn_start_ambiguous"||result.reason==="runner_restarted"?"unconfirmed":
   ["thread_start_failed","turn_start_failed","conversation_unavailable"].includes(result.reason)?"not_started":"failed";
  return {cause:"job_execution_failed",origin:"app_server",executionOutcome,...parseRunnerJobDiagnostic(result.diagnostic),
   primaryReason:result.reason,persistence:undefined};
 }
 private recordExecutionFailure(record:JobRecord,result:Extract<WorkflowTurnResult,{ok:false}>){
  const diagnostic=this.executionFailure(result);
  this.note(record,{...diagnostic,secondaryCause:record.diagnostic?.secondaryCause??diagnostic.secondaryCause});
 }
 private async resumePersisted(record:JobRecord){
  const control=this.controls.get(record.jobId)!;
  try{
   if(record.state==="cancelling")await this.requestInterrupt(record,control);
   const result=record.threadId&&record.turnId&&this.app.observeWorkflowTurn?
    await this.app.observeWorkflowTurn(record.threadId,record.turnId,()=>this.recordResourcesPrepared(record,control)):await this.app.reconcileUnknownExecution!();
   if(record.state==="cancelling")record.state="cancelled";
   else if(result.ok){record.state="completed";record.outputText=result.outputText;if(!record.resourceExecution)record.conversationThreadId=result.threadId;await this.saveDelivery(record,result.delivery)}
   else{record.state="failed";record.reason=result.reason;this.recordExecutionFailure(record,result)}
   await this.persistTerminal(record);
  }catch(error){
   this.note(record,{...this.failureEvidence(error,"job_reconciliation_failed","unconfirmed"),secondaryCause:record.diagnostic?.secondaryCause});
   record.state="failed";record.reason="internal_error";await this.persistTerminal(record);
  }finally{if(this.storageHealthy&&this.activeJob===record.jobId)this.activeJob=undefined}
 }
 private exclusive<T>(operation:()=>Promise<T>):Promise<T>{const result=this.admission.then(operation,operation);this.admission=result.then(()=>{},()=>{});return result}
 private diagnostic(record:JobRecord){const control=this.controls.get(record.jobId);return control?.liveDiagnostic??record.diagnostic}
 private public(record:JobRecord,includeDiagnostics=false):CodexJobStatus {
  const state=this.controls.get(record.jobId)?.terminalPending?"running":record.state;
  const diagnostic=includeDiagnostics?this.diagnostic(record):undefined;
  const base={jobId:record.jobId,...(record.resourcesPrepared?{resourcesPrepared:true as const}:{}),...(diagnostic?{diagnostic}:{})};
  if(state==="completed")return {...base,state,outputText:record.outputText!};
  if(state==="failed")return {...base,state,reason:record.reason??"internal_error"};
  if(state==="cancelled")return {...base,state};
  return {...base,state:state==="queued"?"queued":"running"};
 }
 get(jobId:string,includeDiagnostics=false){
  if(!JOB_ID.test(jobId)||!this.records.has(jobId))throw new SafeError("not_found",404);
  return this.public(this.records.get(jobId)!,includeDiagnostics);
 }
 lookup(idempotencyDigest:string,includeDiagnostics=false){
  if(!DIGEST.test(idempotencyDigest))throw new SafeError("invalid_request",400);
  const id=this.byDigest.get(idempotencyDigest);return id?this.get(id,includeDiagnostics):undefined;
 }
 list(limit:number,includeDiagnostics=false):CodexJobOperationalList{
  const jobs=[...this.records.values()].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt)||b.createdAt.localeCompare(a.createdAt)||b.jobId.localeCompare(a.jobId))
   .slice(0,limit).map(record=>{
    const state=this.controls.get(record.jobId)?.terminalPending?"running":record.state;
    const diagnostic=includeDiagnostics?this.diagnostic(record):undefined;
    return {jobId:record.jobId,idempotencyDigest:record.idempotencyDigest,environmentKey:record.environmentKey,state,
     ...(diagnostic?{diagnostic}:{}),...(state==="failed"?{reason:record.reason??"internal_error"}:{}),createdAt:record.createdAt,updatedAt:record.updatedAt};
   });
  return {capacity:{maxActive:1,activeJobId:this.activeJob??null},jobs};
 }
 start(input:CodexJobStartInput,environmentOverride?:RunnerEnvironment,prepareEnvironment?:CodexJobEnvironmentPreparation,admissionAllowed:()=>boolean=()=>true){return this.exclusive(()=>this.admit(input,environmentOverride,prepareEnvironment,admissionAllowed))}
 private async admit(input:CodexJobStartInput,environmentOverride:RunnerEnvironment|undefined,prepareEnvironment:CodexJobEnvironmentPreparation|undefined,admissionAllowed:()=>boolean){
  if(!this.storageHealthy)throw new SafeError("workflow_storage_unavailable",503);if(input.conversationRef!==undefined&&!JOB_ID.test(input.conversationRef))throw new SafeError("invalid_request",400);if((input.managedTaskId!==undefined&&!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(input.managedTaskId))||(input.sourceBranch!==undefined&&(input.managedTaskId===undefined||!/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(input.sourceBranch)))||
    [input.expectedSourceRevision,input.expectedBaseRevision].some(value=>value!==undefined&&(input.managedTaskId===undefined||!/^[a-f0-9]{40}$/.test(value)))||
    input.expectedBaseRevision!==undefined&&(input.sourceBranch===undefined||input.expectedSourceRevision===undefined))throw new SafeError("invalid_request",400);const idem=digest(input.idempotencyKey),requestFingerprint=fingerprint(input),existingId=this.byDigest.get(idem);if(existingId){const existing=this.records.get(existingId)!;if(existing.fingerprint!==requestFingerprint)throw new SafeError("idempotency_conflict",409);return this.public(existing)}if(!this.environmentsConfigured)throw new SafeError("configuration_unavailable",503);const configuredEnvironment=environmentOverride??this.environments.find(item=>item.key===input.environmentKey);if(!configuredEnvironment||configuredEnvironment.key!==input.environmentKey)throw new SafeError("unknown_environment",400);if(!configuredEnvironment.enabled)throw new SafeError("environment_disabled",409);if(!configuredEnvironment.ready)throw new SafeError("environment_not_ready",409,configuredEnvironment.readinessFailure??{failureCause:"workspace_validation_failed"});const conversationSource=input.conversationRef?this.records.get(input.conversationRef):undefined;if(input.conversationRef&&(input.resources||!conversationSource||conversationSource.state!=="completed"||conversationSource.environmentKey!==input.environmentKey||!conversationSource.conversationThreadId))throw new SafeError("conversation_unavailable",409);if(this.activeJob)throw new SafeError("runner_busy",409);if(!admissionAllowed())throw new SafeError("emergency_stopped",503);
  const now=new Date().toISOString(),record:JobRecord={schemaVersion:1,revision:0,jobId:randomBytes(24).toString("hex"),idempotencyDigest:idem,fingerprint:requestFingerprint,environmentKey:input.environmentKey,state:"queued",createdAt:now,updatedAt:now,...(input.resources?{resourceExecution:true}:{}),...(input.resources?.deliverables?{deliverables:true}:{})},control:RuntimeControl={interruptIntent:false,interruptSent:false,forcedTerminal:false};this.activeJob=record.jobId;this.records.set(record.jobId,record);this.byDigest.set(idem,record.jobId);this.controls.set(record.jobId,control);
  try{await this.persist(record)}catch(error){this.activeJob=undefined;this.records.delete(record.jobId);this.byDigest.delete(idem);this.controls.delete(record.jobId);
   throw new SafeError("workflow_storage_unavailable",503,{...safeError(error).details,failureCause:"job_state_write_failed",origin:"runner"});
  }
  void this.prepareAndExecute(record,control,configuredEnvironment,input,prepareEnvironment);return this.public(record)
 }
 private async saveDelivery(record:JobRecord,delivery:CodexDelivery|undefined){
  if(!record.deliverables||!delivery)return;
  const path=`${this.path(record.jobId)}.delivery`;
  const temporary=`${path}.${randomBytes(8).toString("hex")}.tmp`;
  const body=JSON.stringify(parseCodexDelivery(delivery));
  try{
   await writeFile(temporary,body,{mode:0o600,flag:"wx"});
   await rename(temporary,path);
  }catch(error){
   this.note(record,this.failureEvidence(error,"job_terminal_persistence_failed","completed"));
   return;
  }
  // Only release the Executor copy after the trusted Controller has saved its receipt.
  if(record.threadId&&record.turnId)await this.app.acknowledgeCodexDelivery?.(record.threadId,record.turnId).catch(()=>undefined);
 }
 async delivery(jobId:string):Promise<CodexDelivery>{
  const record=this.records.get(jobId);
  if(!record?.deliverables||this.public(record).state!=="completed")throw new SafeError("not_found",404);
  const path=`${this.path(jobId)}.delivery`;
  try{
   if((await stat(path)).size>MAX_CODEX_RESOURCE_WIRE)throw new Error("delivery_invalid");
   return parseCodexDelivery(JSON.parse(await readFile(path,"utf8")));
  }catch{
   if(!record.threadId||!record.turnId||!this.app.codexDelivery)return {status:"collection_failed"};
   try{
    const recovered=await this.app.codexDelivery(record.threadId,record.turnId);
    await this.saveDelivery(record,recovered);
    return recovered;
   }catch(error){
    if(error instanceof Error&&error.message==="executor_generation")return {status:"collection_failed"};
    throw new SafeError("workflow_storage_unavailable",503);
   }
  }
 }
 async toolCall(jobId:string){
  const record=this.records.get(jobId);
  if(!record)throw new SafeError("not_found",404);
  if(!record.resourceExecution||record.state!=="running"||!record.threadId||!record.turnId)return null;
  await this.controls.get(jobId)?.startedWrite;
  if(record.state!=="running"||!this.storageHealthy)return null;
  return await this.app.codexToolCall?.(record.threadId,record.turnId)??null;
 }
 async toolResult(jobId:string,result:CodexToolResult){
  const record=this.records.get(jobId);
  if(!record?.resourceExecution||record.state!=="running"||!record.threadId||!record.turnId||!this.storageHealthy||!this.app.codexToolResult)
   throw new SafeError("tool_call_unavailable",409);
  await this.app.codexToolResult(record.threadId,record.turnId,result);
 }
 private recordResourcesPrepared(record:JobRecord,control:RuntimeControl){
  if(!record.resourceExecution||record.resourcesPrepared||record.state!=="running")return;
  record.resourcesPrepared=true;
  control.startedWrite=this.persist(record).catch(error=>{
   control.persistenceError=error;
   this.storageHealthy=false;
   return this.requestInterrupt(record,control);
  });
 }
 private async prepareAndExecute(record:JobRecord,control:RuntimeControl,configuredEnvironment:RunnerEnvironment,input:CodexJobStartInput,prepareEnvironment?:CodexJobEnvironmentPreparation){try{const environment:PreparedCodexJobEnvironment=prepareEnvironment?await prepareEnvironment(configuredEnvironment):configuredEnvironment,preparedBranch=environment.preparedManagedBranch;if(environment.key!==input.environmentKey||!environment.enabled||!environment.ready)throw new SafeError("environment_not_ready",409,{failureCause:"workspace_validation_failed"});if(input.managedTaskId?!preparedBranch||!/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(preparedBranch)||preparedBranch!==(input.sourceBranch??`adt/codex/${input.managedTaskId}`):preparedBranch!==undefined)throw new SafeError("invalid_request",400);if(this.cancellationRequested(record)){record.state="cancelled";await this.persistTerminal(record);return}await this.execute(record,control,environment,input,preparedBranch,input.conversationRef?this.records.get(input.conversationRef)?.conversationThreadId:undefined)}catch(error){if(this.cancellationRequested(record))record.state="cancelled";else{record.state="failed";record.reason=error instanceof SafeError&&error.code==="repository_revision_changed"?"repository_revision_changed":"repository_preparation_failed";
   this.note(record,{...this.failureEvidence(error,record.reason,"not_started"),primaryReason:record.reason});
  }await this.persistTerminal(record)}finally{if(this.storageHealthy&&this.activeJob===record.jobId)this.activeJob=undefined}}
 private cancellationRequested(record:JobRecord){return record.state==="cancelling"}
 private async requestInterrupt(record:JobRecord,control:RuntimeControl){
  control.interruptIntent=true;
  if(control.interruptSent||!record.threadId||!record.turnId)return;
  control.interruptSent=true;
  try{await this.app.interruptWorkflowTurn?.(record.threadId,record.turnId)}
  catch(error){
   const secondary=this.failureEvidence(error,"job_cancellation_failed","unconfirmed");
   const primary=record.diagnostic;
   this.note(record,primary?{...primary,secondaryCause:secondary.cause}:secondary);
   try{await this.persist(record)}catch{
    this.storageHealthy=false;
    this.note(record,{...secondary,primaryCause:primary?.cause,persistence:"unavailable"});
   }
  }
 }
 private async persistTerminal(record:JobRecord){
  const control=this.controls.get(record.jobId);
  if(control)control.terminalPending=true;
  try{await this.persist(record);return true}catch{
   this.storageHealthy=false;
   const executionOutcome=record.state==="completed"?"completed":
    record.diagnostic?.executionOutcome??"unconfirmed";
   this.note(record,{cause:"job_terminal_persistence_failed",origin:"runner",executionOutcome,persistence:"unavailable",
    primaryCause:record.diagnostic?.cause,secondaryCause:record.diagnostic?.secondaryCause,primaryReason:record.reason});
   record.state="failed";record.reason="internal_error";delete record.outputText;
   return false;
  }finally{if(control)control.terminalPending=false}
 }
 private validationReason(error:unknown):JobFailureReason{return error instanceof SafeError&&error.code==="authentication_failed"?"authentication_failed":"internal_error"}
 private async execute(record:JobRecord,control:RuntimeControl,environment:RunnerEnvironment,input:CodexJobStartInput,preparedManagedBranch?:string,resumeThreadId?:string){let timer:NodeJS.Timeout|undefined;try{
   if(this.cancellationRequested(record)){record.state="cancelled";await this.persistTerminal(record);return}
   let threadModel:string|undefined;try{const status=await this.app.status() as {account?:unknown};if(!status?.account)throw new SafeError("authentication_failed",401);if(!this.app.listModels||!this.app.runWorkflowTurn)throw new SafeError("configuration_unavailable",503);const models=await this.app.listModels(),selected=input.model?models.find(item=>item.id===input.model):models.find(item=>item.isDefault);if(input.model&&!selected)throw new SafeError("unknown_model",400);if(input.reasoningEffort&&(!selected||!selected.supportedReasoningEfforts.some(item=>item.reasoningEffort===input.reasoningEffort)))throw new SafeError("unsupported_reasoning_effort",400);threadModel=input.model?selected?.threadModel:undefined}catch(error){record.state="failed";record.reason=this.validationReason(error);
    const cause=error instanceof SafeError&&error.code==="unknown_model"?"job_model_unavailable":
     error instanceof SafeError&&error.code==="unsupported_reasoning_effort"?"job_reasoning_effort_unsupported":
     record.reason==="authentication_failed"?"app_server_authentication_required":"job_execution_failed";
    this.note(record,{...this.failureEvidence(error,cause,"not_started"),primaryReason:record.reason});
    await this.persistTerminal(record);return}
   if(this.cancellationRequested(record)){record.state="cancelled";await this.persistTerminal(record);return}
   record.state="running";try{await this.persist(record)}catch{this.storageHealthy=false;this.note(record,{cause:"job_state_write_failed",origin:"runner",executionOutcome:"not_started",persistence:"unavailable"});record.state="failed";record.reason="internal_error";return}
   if(this.cancellationRequested(record)){record.state="cancelled";await this.persistTerminal(record);return}
   const managedInstruction=input.managedTaskId?"You are operating in an ADT-managed local workspace. Modify and test local files only. Do not create branches, commits, pushes, pull requests, or any remote side effect; ADT Publish is the sole publication authority.\n\n":"",execution=this.app.runWorkflowTurn!({cwd:environment.cwd,sandbox:environment.sandbox,prompt:managedInstruction+input.prompt,managedTaskId:input.managedTaskId,expectedManagedBranch:preparedManagedBranch,...(resumeThreadId?{resumeThreadId}:{}),...(input.resources?{resources:input.resources,onResourcesPrepared:()=>this.recordResourcesPrepared(record,control)}:{}),...(threadModel?{model:threadModel}:{}),...(input.reasoningEffort?{reasoningEffort:input.reasoningEffort}:{}),onStarted:(threadId,turnId)=>{record.threadId=threadId;record.turnId=turnId;console.log(JSON.stringify({level:"info",event:"runner_job_execution_correlated",jobId:record.jobId}));control.startedWrite=this.persist(record).catch(error=>{control.persistenceError=error;this.storageHealthy=false;return this.requestInterrupt(record,control).catch(()=>{})});if(control.interruptIntent||this.cancellationRequested(record))void this.requestInterrupt(record,control).catch(()=>{})}});
   const activeLimit=Math.min(this.durationMs,input.resources?.limits.activeMs??Infinity);
   const timeout=new Promise<"timeout">(resolve=>{
    let remaining=activeLimit,observed=Date.now();
    const check=async()=>{
     const now=Date.now();
     if(!input.resources?.tools.length||!await this.toolCall(record.jobId).catch(()=>null))remaining-=now-observed;
     observed=now;
     if(remaining<=0)resolve("timeout");
     else if(this.activeJob===record.jobId&&record.state==="running"){
      timer=setTimeout(()=>void check(),Math.min(remaining,input.resources?.tools.length?1000:remaining));timer.unref();
     }
    };
    timer=setTimeout(()=>void check(),Math.min(activeLimit,input.resources?.tools.length?1000:activeLimit));timer.unref();
   }),first=await Promise.race([execution,timeout]);
   if(first==="timeout"){record.state="failed";record.reason="timeout";this.note(record,{cause:"job_execution_timeout",origin:"runner",executionOutcome:"unconfirmed",primaryReason:"timeout"});
    await this.persistTerminal(record);await this.requestInterrupt(record,control).catch(()=>{});let cleanupTimer:NodeJS.Timeout|undefined;const cleanup=new Promise<false>(resolve=>{cleanupTimer=setTimeout(()=>resolve(false),this.cleanupMs);cleanupTimer.unref()}),quiesced=await Promise.race([execution.then(()=>true,()=>true),cleanup]);if(cleanupTimer)clearTimeout(cleanupTimer);if(!quiesced){if(this.boundedExecutionPlane){control.forcedTerminal=true;await this.hardStop?.().catch(()=>{});await execution.catch(()=>undefined)}else{this.storageHealthy=false;await execution.catch(()=>undefined)}}return}
   const result=first as WorkflowTurnResult;
   await control.startedWrite;
   if(control.persistenceError){
    const failure=result.ok?undefined:this.executionFailure(result);
    this.note(record,{cause:"job_state_write_failed",origin:"runner",persistence:"unavailable",
     executionOutcome:failure?.executionOutcome??"completed",
     ...(failure?{primaryReason:failure.primaryReason,primaryCause:failure.cause,
      upstreamHttpStatus:failure.upstreamHttpStatus,jsonRpcCode:failure.jsonRpcCode,exitCode:failure.exitCode}:{}),
    });
    record.state="failed";record.reason="internal_error";return;
   }
   if(control.forcedTerminal)return;if(this.cancellationRequested(record)){record.state="cancelled"}else if(result.ok){record.state="completed";record.outputText=result.outputText;if(!record.resourceExecution)record.conversationThreadId=result.threadId;await this.saveDelivery(record,result.delivery)}else{record.state="failed";record.reason=result.reason;this.recordExecutionFailure(record,result)}await this.persistTerminal(record)
  }catch(error){this.note(record,control.persistenceError?
   {cause:"job_state_write_failed",origin:"runner",persistence:"unavailable",executionOutcome:"unconfirmed"}:
   this.failureEvidence(error,"job_execution_failed","unconfirmed"));record.state="failed";record.reason="internal_error";await this.requestInterrupt(record,control).catch(()=>{});await this.persistTerminal(record)}finally{if(timer)clearTimeout(timer);if(control.escalationTimer)clearTimeout(control.escalationTimer);if(this.activeJob===record.jobId)this.activeJob=undefined}}
 async reconcileActive(reason:JobFailureReason="runner_restarted"){return this.exclusive(async()=>{const id=this.activeJob;if(!id)return undefined;const record=this.records.get(id)!,control=this.controls.get(id);if(control)control.forcedTerminal=true;record.state="failed";record.reason=reason;delete record.outputText;
  this.note(record,{cause:"job_reconciliation_failed",origin:"runner",executionOutcome:"unconfirmed",primaryReason:reason,secondaryCause:record.diagnostic?.secondaryCause});await this.persistTerminal(record);if(this.storageHealthy&&this.activeJob===id)this.activeJob=undefined;return this.public(record)})}
 async cancel(jobId:string,includeDiagnostics=false):Promise<CodexJobCancellation>{if(!JOB_ID.test(jobId)||!this.records.has(jobId))throw new SafeError("not_found",404);const record=this.records.get(jobId)!,control=this.controls.get(jobId);if(["completed","failed","cancelled"].includes(record.state))return this.public(record,includeDiagnostics);if(record.state!=="cancelling"){record.state="cancelling";if(!await this.persistTerminal(record))return this.public(record,includeDiagnostics)}if(control){if(this.boundedExecutionPlane&&!control.escalationTimer){control.escalationTimer=setTimeout(()=>{if(this.activeJob!==record.jobId||record.state!=="cancelling")return;void this.hardStop?.().catch(()=>{})},this.cleanupMs);control.escalationTimer.unref()}await this.requestInterrupt(record,control).catch(()=>{})}const diagnostic=includeDiagnostics?this.diagnostic(record):undefined;return{jobId:record.jobId,state:"cancellation_pending",...(diagnostic?{diagnostic}:{})}}
 async stateFileMode(jobId:string){return(await stat(this.path(jobId))).mode&0o777}
}
