import {validationEvidence} from "./workflow-diagnostics.ts";
import { OLLAMA_BROWSER } from "../adt-runtime/src/ollama-browser-contract.ts";
import { redactCredentialText } from "../adt-runtime/src/credential-redaction.ts";
import { DELEGATION_TOOL, PLAN_TOOL, delegationProposalSchema } from "../adt-runtime/src/agent-team-contract.ts";
import { delegationCatalogueSchema, delegationFileScope } from "./agent-delegation-scope.ts";
import { liveDelegationLineage } from "../adt-runtime/src/agent-team-state.ts";
import type { CodexInvocationIdentity } from "../codex-runner/src/agent-resources-contract.ts";
import type { SkillUsage } from "../adt-runtime/src/skill-contract.ts";
import { readSkillInvocation, SKILL_TOOL } from "./skill-execution.ts";
import type { ToolPermissionStore } from "./tool-permission-store.ts";
import type { ToolPermission } from "../adt-runtime/src/tool-permissions-contract.ts";
import {hasToolRole} from "./agent-tool-roles.ts";
import type {McpAdmissionAuthority} from "./mcp-policy-authority.ts";
import {createHash} from "node:crypto";
import type {WorkflowD1Database} from "./workflow-d1-storage.ts";
import {journaledAgentFailureSchema,type JournaledAgentFailure} from "./workflow-agent-diagnostics.ts";
import {AGENT_TOOL_EXECUTION_MS,AGENT_TOOL_RECOVERY_GRACE_MS,conversationSchema,type Conversation,type ToolProposal,redactToolData} from "../adt-runtime/src/agent-contract.ts";
export type AgentContinuation={id:string;run_id:string;generation:number;node_id:string;activation_id:string;iteration:number;attempt:number;version:number;revision:number;state:"ready"|"model_running"|"tools"|"waiting"|"reconciliation"|"completed"|"failed"|"cancelled";provider:string;model:string;conversation_json:string;model_turns:number;tool_proposals:number;tool_executions:number;tool_result_bytes:number;tool_result_limit:number;tokens_used:number;active_ms:number;suspended_ms:number;waiting_started_at:number|null;operation_started_at:number|null;browser_result_receipt?:string|null;updated_at:number;failure_json:string|null;codex_turn_lost_at:number|null};
export type ToolInvocation={id:string;continuation_id:string;turn:number;ordinal:number;provider_call_id:string;tool_key:string;alias:string;frozen_json:string;arguments_json:string;target:string;fingerprint:string;state:"proposed"|"validated"|"waiting"|"eligible"|"admitted"|"completed"|"denied"|"unknown"|"cancelled";revision:number;security_json:string|null;result_json:string|null;result_bytes:number;completion_token:string|null;admission_id:string|null;admitted_at:number|null;execution_deadline_at:number|null;completed_at:number|null;created_at:number};
export type ToolApproval={id:string;invocation_id:string;continuation_revision:number;status:"pending"|"approved"|"rejected"|"expired"|"cancelled";reviewers_json:string;expires_at:number;decided_at:number|null;decided_by:string|null;decided_by_id?:number|null;decision_id:string|null;created_at:number};
type ContinuationIdentity={id:string;runId:string;generation:number;nodeId:string;activationId:string;iteration:number;attempt:number;provider:string;model:string;input:string;toolResultBytes?:number};
export function canonicalAgentJson(value:unknown):string{const sort=(item:unknown):unknown=>Array.isArray(item)?item.map(sort):item&&typeof item==="object"?Object.fromEntries(Object.entries(item).filter(([,v])=>v!==undefined).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,sort(v)])):item;return JSON.stringify(sort(value))}
export const agentDigest=(value:unknown)=>createHash("sha256").update(canonicalAgentJson(value)).digest("hex");
function validationArguments(serialized:string) {
 const {transfer,intent}=JSON.parse(serialized);
 if(typeof transfer!=="string")return {contentHidden:true};
 return {intent:intent==="edit"||intent==="create"?intent:undefined,
  candidateDigest:createHash("sha256").update(transfer).digest("hex"),contentHidden:true};
}
function inspectionResult(key:string, serialized:string) {
 if(key===SKILL_TOOL || key==="adt_workflow_definition_read" || key==="adt_agent_prompt_read")return {contentHidden:true};
 if(key==="adt_workflow_validate"){
  const {ok,result,reconciled}=JSON.parse(serialized);
  if(ok===true && !reconciled && result)return {ok, result:validationEvidence(result)};
 }
 return displayResult(serialized);
}
function displayResult(serialized:string){const result=JSON.parse(serialized) as Record<string,unknown>;return{ok:result.ok===true,...(result.denied===true?{denied:true}:{}),...(typeof result.code==="string"&&/^[a-z_]{1,100}$/.test(result.code)?{code:result.code}:{}),...(result.result===undefined?{}:{result:redactToolData(result.result,true)}),...(result.reconciled===true?{reconciled:true}:{})}}
const active="EXISTS(SELECT 1 FROM workflow_runs r WHERE r.id=agent_continuations.run_id AND r.workflow_generation=agent_continuations.generation AND r.status IN ('queued','running','waiting_approval') AND r.cancel_requested_at IS NULL)";
const endedExecution = `(codex_turn_lost_at IS NOT NULL OR (node_id LIKE '~delegate-%' AND EXISTS (
 SELECT 1 FROM workflow_step_attempts s WHERE s.run_id=agent_continuations.run_id AND s.step_id=agent_continuations.node_id
 AND s.iteration=agent_continuations.iteration AND s.attempt=agent_continuations.attempt AND s.status IN ('failed','cancelled'))) OR EXISTS (
 SELECT 1 FROM workflow_runs r WHERE r.id=agent_continuations.run_id AND
 (r.workflow_generation!=agent_continuations.generation OR r.failure_code IS NOT NULL OR r.status='failed')))`;
const admissionActive="codex_turn_lost_at IS NULL AND "+active.replace("AND r.cancel_requested_at", "AND r.failure_code IS NULL AND r.cancel_requested_at");
export class AgentJournal{
 private get greatest(){return this.db.dialect==="postgres"?"GREATEST":"MAX"}
 private lineage(scope:string){return this.db.dialect==="postgres"?liveDelegationLineage(scope):"1=1"}
 private get admissionActive(){return admissionActive+" AND "+this.lineage("agent_continuations")}
 private get endedExecution(){return "("+endedExecution+" OR NOT "+this.lineage("agent_continuations")+")"}
 readonly db:WorkflowD1Database;readonly environment:Record<string,string|undefined>;readonly now:()=>number;
 private readonly permissions?:ToolPermissionStore;
 constructor(db:WorkflowD1Database,now=()=>Date.now(),environment:Record<string,string|undefined>={},permissions?:ToolPermissionStore){
  this.db=db;this.now=now;this.environment=environment;this.permissions=permissions;
 }
 async hasRole(actor:string,role:Extract<ToolPermission,"approver"|"operator">,actorId?:number){
  if(this.permissions)return this.permissions.has(actorId,role);
  return this.db.dialect!=="postgres"&&hasToolRole(actor,role,this.environment);
 }
 async canUseApproval(approval:ToolApproval){
  if(this.permissions)return this.permissions.hasApproved(approval);
  return this.hasRole(approval.decided_by??"","approver");
 }
 private async authorizedBatch(actor:string,role:"approver"|"operator",actorId:number|undefined,statements:Parameters<WorkflowD1Database["batch"]>[0]){
  if(!this.permissions){
   if(this.db.dialect==="postgres"||(role==="approver"&&!await this.hasRole(actor,role,actorId)))throw Error("permission_denied");
   return this.db.batch(statements);
  }
  const permissions=this.permissions;
  return permissions.transaction(async tx=>{
   if(!await permissions.has(actorId,role,tx))throw Error("permission_denied");
   return tx.batch(statements);
  });
 }
 async get(id:string){return await this.db.prepare("SELECT * FROM agent_continuations WHERE id=?").bind(id).first<AgentContinuation>()??undefined}
 async create(value:ContinuationIdentity,initialize=true){
  let row=await this.get(value.id);
  if(!row){
   if(!initialize)throw Error("historical_agent_requires_cutover");
   await this.db.prepare(`INSERT OR IGNORE INTO agent_continuations(id,run_id,generation,node_id,activation_id,iteration,attempt,provider,model,state,conversation_json,tool_result_limit,updated_at)
    SELECT ?,?,?,?,?,?,?,?,?,'ready',?,?,? WHERE EXISTS(SELECT 1 FROM workflow_runs WHERE id=? AND workflow_generation=?
    AND status IN ('queued','running','waiting_approval') AND cancel_requested_at IS NULL AND failure_code IS NULL)`)
    .bind(value.id,value.runId,value.generation,value.nodeId,value.activationId,value.iteration,value.attempt,value.provider,value.model,
     JSON.stringify([{role:"user",text:value.input}]),value.toolResultBytes??128000,this.now(),value.runId,value.generation).run();
   row=await this.get(value.id);
  }
  if(!row||row.run_id!==value.runId||row.generation!==value.generation||row.node_id!==value.nodeId||
   row.activation_id!==value.activationId||row.iteration!==value.iteration||row.attempt!==value.attempt||
   row.provider!==value.provider||row.model!==value.model)throw Error("agent_activation_conflict");
  if(value.toolResultBytes!==undefined&&row.tool_result_limit>value.toolResultBytes){
   // Repair a continuation previously created by a plan event. Keep its counters, revisions and evidence.
   const changed=await this.db.prepare(`UPDATE agent_continuations SET tool_result_limit=? WHERE id=? AND tool_result_limit>?
    RETURNING *`).bind(value.toolResultBytes,row.id,value.toolResultBytes).first<AgentContinuation>();
   row=changed??(await this.get(row.id))!;
  }
  return row;
 }
 async transition(c:AgentContinuation,from:AgentContinuation["state"],to:AgentContinuation["state"],conversation?:Conversation,failure?:JournaledAgentFailure){if(conversation)conversationSchema.parse(conversation);return(await this.db.prepare(`UPDATE agent_continuations SET state=?,revision=revision+1,conversation_json=COALESCE(?,conversation_json),failure_json=COALESCE(?,failure_json),suspended_ms=suspended_ms+CASE WHEN ? NOT IN ('waiting','reconciliation') AND waiting_started_at IS NOT NULL THEN ${this.greatest}(0,?-waiting_started_at) ELSE 0 END,waiting_started_at=CASE WHEN ? IN ('waiting','reconciliation') THEN COALESCE(waiting_started_at,?) ELSE NULL END,updated_at=? WHERE id=? AND revision=? AND state=? AND ${active}`).bind(to,conversation?JSON.stringify(conversation):null,failure?JSON.stringify(journaledAgentFailureSchema.parse(failure)):null,to,this.now(),to,this.now(),this.now(),c.id,c.revision,from).run()).meta?.changes===1}
 async event(id:string,kind:string,invocationId?:string,evidence:unknown={},actor="adt"){await this.db.prepare("INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at) VALUES(?,?,?,?,?,?)").bind(id,invocationId??null,kind,actor,JSON.stringify(redactToolData(evidence)),this.now()).run()}
 async claimModel(c:AgentContinuation,limit:number,activeMs:number){return(await this.db.prepare(`UPDATE agent_continuations SET state='model_running',model_turns=model_turns+1,revision=revision+1,operation_started_at=?,response_token=NULL${this.db.dialect==="postgres"?",browser_result_receipt=NULL":""},updated_at=? WHERE id=? AND revision=? AND state='ready' AND model_turns<? AND active_ms<? AND ${this.admissionActive}`).bind(this.now(),this.now(),c.id,c.revision,limit,activeMs).run()).meta?.changes===1}
 async calls(id:string){return(await this.db.prepare("SELECT * FROM agent_tool_invocations WHERE continuation_id=? ORDER BY turn,ordinal").bind(id).all<ToolInvocation>()).results??[]}
 async call(id:string){return await this.db.prepare("SELECT * FROM agent_tool_invocations WHERE id=?").bind(id).first<ToolInvocation>()??undefined}
 async canDispatch(call:ToolInvocation){
  return Boolean(await this.db.prepare(`SELECT i.id FROM agent_tool_invocations i WHERE i.id=? AND i.admission_id=?
   AND i.state='admitted' AND EXISTS(SELECT 1 FROM agent_continuations WHERE id=i.continuation_id AND state='tools'
   AND ${this.admissionActive})`).bind(call.id,call.admission_id).first());
 }
 async describeDelegation(call:ToolInvocation,scope:Pick<AgentContinuation,"run_id"|"generation"|"node_id"|"activation_id"|"iteration"|"attempt">){
  if(this.db.dialect!=="postgres"||call.tool_key!==DELEGATION_TOOL)return undefined;
  const frozen=JSON.parse(call.frozen_json),args=JSON.parse(call.arguments_json);
  const proposal=delegationProposalSchema.safeParse(args),catalogue=delegationCatalogueSchema.safeParse(frozen);
  if(!proposal.success||!catalogue.success||call.fingerprint!==agentDigest({id:call.id,
   proposal:{id:call.provider_call_id,name:call.alias,arguments:args},key:call.tool_key,frozen,target:call.target,generation:scope.generation}))return undefined;
  const member=catalogue.data.members.find(item=>item.id===proposal.data.agentId);
  if(!member)return undefined;
  const snapshots=await this.db.prepare(`SELECT (agent_snapshots_json::jsonb->?::text)->>'connectionKey' AS connection_key,
    agent_revisions_json::jsonb->>?::text AS revision,connection_snapshots_json AS connections FROM workflow_runs
    WHERE id=? AND workflow_generation=?`).bind(member.id,member.id,scope.run_id,scope.generation)
   .first<{connection_key:string;revision:string;connections:string}>();
  if(!snapshots||snapshots.revision!==member.revision)return undefined;
  const connection=JSON.parse(snapshots.connections)[snapshots.connection_key];
  if(connection?.adapter!==member.adapter)return undefined;
  const files=await delegationFileScope(this.db,{runId:scope.run_id,generation:scope.generation,nodeId:scope.node_id},proposal.data.files??[],connection);
  if(!files)return undefined;
  const redacted=redactCredentialText(proposal.data.objective);
  const objective=redacted.length>2300?redacted.slice(0,2299)+"…":redacted;
  return {specialist:{...member,name:redactCredentialText(member.name).slice(0,200)},objective,
   objectiveRedacted:objective!==proposal.data.objective,
   context:proposal.data.context?{status:"withheld",characters:proposal.data.context.length}:{status:"none"},files,
   origin:{activationId:scope.activation_id,nodeId:scope.node_id,iteration:scope.iteration,attempt:scope.attempt,invocationId:call.id}};
 }
 async persistResponse(c:AgentContinuation,text:string,calls:Array<{proposal:ToolProposal;key:string;frozen:unknown;target:string}>,proposalLimit:number,tokens=0,usageReported=false,loadedSkills?:SkillUsage[],codex?:CodexInvocationIdentity,browserReceipt?:string){
  const conversation=conversationSchema.parse([...JSON.parse(c.conversation_json),{role:"assistant",text,calls:calls.map(v=>v.proposal)}]);
  if(c.tool_proposals+calls.length>proposalLimit)throw Error("agent_tool_budget_exceeded");
  const postgres=this.db.dialect==="postgres";
  if(browserReceipt && (!postgres || c.provider!==OLLAMA_BROWSER))throw Error("unexpected_browser_result_receipt");
  const now=this.now(),responseToken=crypto.randomUUID(),newState=calls.length?"tools":"completed";
  const committed="EXISTS(SELECT 1 FROM agent_continuations WHERE id=? AND revision=? AND state=? AND response_token=?)";
  const writer=[c.id,c.revision+1,newState,responseToken];
  // Claim the committed revision first. Each insert belongs to the unique writer
  // that won the compare-and-swap, even when readers share an Ollama receipt.
  const writes=await this.db.batch([
   this.db.prepare(`UPDATE agent_continuations SET state=?,conversation_json=?,tool_proposals=tool_proposals+?,tokens_used=tokens_used+?${postgres?",usage_reports=usage_reports+?,browser_result_receipt=?":""},active_ms=active_ms+${this.greatest}(0,?-operation_started_at),operation_started_at=NULL,response_token=?,revision=revision+1,updated_at=? WHERE id=? AND revision=? AND state='model_running' AND ${browserReceipt?this.admissionActive:active}`).bind(newState,JSON.stringify(conversation),calls.length,tokens,...(postgres?[Number(usageReported),browserReceipt??null]:[]),now,responseToken,now,c.id,c.revision),
   ...calls.map(({proposal,key,frozen,target},ordinal)=>{const id=agentDigest([c.id,c.model_turns,ordinal]),fingerprint=agentDigest({id,proposal,key,frozen,target,generation:c.generation});return this.db.prepare(`INSERT OR IGNORE INTO agent_tool_invocations(id,continuation_id,turn,ordinal,provider_call_id,tool_key,alias,arguments_json,frozen_json,target,fingerprint,state,created_at) SELECT ?,?,?,?,?,?,?,?,?,?,?,'proposed',? WHERE ${committed}`).bind(id,c.id,c.model_turns,ordinal,proposal.id,key,proposal.name,canonicalAgentJson(proposal.arguments),canonicalAgentJson(frozen),target,fingerprint,now,...writer)}),
   ...calls.map((_,ordinal)=>this.db.prepare(`INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at) SELECT ?,?,'proposed_call','adt',?,? WHERE ${committed}`).bind(c.id,agentDigest([c.id,c.model_turns,ordinal]),JSON.stringify(codex?{codex}:{}),now,...writer)),
   this.db.prepare(`INSERT INTO agent_execution_events(continuation_id,kind,actor,evidence_json,created_at) SELECT ?,'model_response','adt',?,? WHERE ${committed}`).bind(c.id,JSON.stringify({responseToken,calls:calls.length,...(loadedSkills?.length?{loadedSkills}: {})}),now,...writer)
  ]);
  return writes[0].meta?.changes===1;
 }
 async pendingBrowserResult(id:string,generation:number) {
  if(this.db.dialect!=="postgres")return;
  return await this.db.prepare(`SELECT model_turns AS turn,browser_result_receipt AS receipt FROM agent_continuations
   WHERE id=? AND generation=? AND provider=? AND response_token IS NOT NULL AND browser_result_receipt IS NOT NULL AND ${this.admissionActive}`)
   .bind(id,generation,OLLAMA_BROWSER).first<{turn:number;receipt:string}>()??undefined;
 }
 async clearBrowserResult(id:string,generation:number,turn:number,receipt:string) {
  await this.db.prepare(`UPDATE agent_continuations SET browser_result_receipt=NULL
   WHERE id=? AND generation=? AND model_turns=? AND browser_result_receipt=?`).bind(id,generation,turn,receipt).run();
 }
 // Unadmitted state changes carry a revision, so stale authorisers cannot undo admission.
 async setCall(call:ToolInvocation,from:ToolInvocation["state"],to:ToolInvocation["state"],result?:unknown,security?:unknown){
  if(result!==undefined)return this.recordResult(call,to==="denied"?"denied":"completed",result,undefined,security);
  return(await this.db.prepare("UPDATE agent_tool_invocations SET state=?,revision=revision+1,security_json=COALESCE(?,security_json) WHERE id=? AND state=? AND revision=?").bind(to,security===undefined?null:JSON.stringify(security),call.id,from,call.revision).run()).meta?.changes===1;
 }
 async admit(c:AgentContinuation,call:ToolInvocation,limit:number,approvalDeadline?:number,authority?:McpAdmissionAuthority,approval?:ToolApproval){
  const admissionId=crypto.randomUUID(),now=this.now();
  const statements=[
   this.db.prepare(`UPDATE agent_tool_invocations SET state='admitted',revision=revision+1,admission_id=?,admitted_at=?,execution_deadline_at=? WHERE id=? AND revision=? AND fingerprint=? AND state='eligible' AND EXISTS(SELECT 1 FROM agent_continuations WHERE id=? AND revision=? AND state='tools' AND tool_executions<? AND tool_result_bytes<tool_result_limit AND ${this.admissionActive}) AND (CAST(? AS BIGINT) IS NULL OR CAST(? AS BIGINT)>CAST(? AS BIGINT)) AND NOT EXISTS(SELECT 1 FROM agent_tool_approvals WHERE invocation_id=? AND (status!='approved' OR expires_at<=?)) AND (CAST(? AS TEXT) IS NULL OR EXISTS(SELECT 1 FROM mcp_policy_heads WHERE repository_id=? AND server_id=? AND revision=? AND authority_id=? AND state='ready'))`).bind(admissionId,now,now+AGENT_TOOL_EXECUTION_MS,call.id,call.revision,call.fingerprint,c.id,c.revision,limit,approvalDeadline??null,approvalDeadline??null,now,call.id,now,authority?.authorityId??null,authority?.repositoryId??null,authority?.serverId??null,authority?.revision??null,authority?.authorityId??null),
   this.db.prepare("UPDATE agent_continuations SET tool_executions=tool_executions+1,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM agent_tool_invocations WHERE id=? AND admission_id=?)").bind(now,c.id,call.id,admissionId)
  ];
  const permissions=this.permissions;
  const result=permissions&&approval?await permissions.transaction(async tx=>
   await permissions.hasApproved(approval,tx)?tx.batch(statements):[]):await this.db.batch(statements);
  return result[0]?.meta?.changes===1?admissionId:undefined;
 }
 // Every authoritative result (including denial, failure and operator success) uses
 // one atomic write and one accounting token. Losing/duplicate callbacks do nothing.
 private resultWrites(call:ToolInvocation,state:"completed"|"denied",result:unknown,admissionId?:string,security?:unknown,guard="1=1",guardValues:Array<string|number|null>=[]){
  const serialized=JSON.stringify(result),bytes=Buffer.byteLength(serialized),token=crypto.randomUUID(),now=this.now();
  const eligible=admissionId?`admission_id=? AND (state IN ('admitted','unknown') OR (state='cancelled' AND EXISTS(
    SELECT 1 FROM agent_continuations WHERE id=continuation_id AND codex_turn_lost_at IS NOT NULL)))`:"revision=? AND state IN ('proposed','validated','waiting','eligible')";
  const condition=admissionId??call.revision;
  return [
   this.db.prepare(`UPDATE agent_tool_invocations SET state=?,revision=revision+1,result_json=CASE WHEN ?<=(SELECT tool_result_limit-tool_result_bytes FROM agent_continuations WHERE id=continuation_id) THEN ${this.db.dialect==="postgres"?"?::json":"?"} ELSE NULL END,result_bytes=?,completion_token=?,security_json=COALESCE(?,security_json),completed_at=? WHERE id=? AND ${eligible} AND ${guard}`).bind(state,bytes,serialized,bytes,token,security===undefined?null:JSON.stringify(security),now,call.id,condition,...guardValues),
   this.db.prepare(`UPDATE agent_continuations SET tool_result_bytes=tool_result_bytes+(SELECT result_bytes FROM agent_tool_invocations WHERE id=?),failure_json=CASE WHEN (SELECT result_json FROM agent_tool_invocations WHERE id=?) IS NULL AND state NOT IN ('completed','failed','cancelled')
    THEN ${this.db.dialect==="postgres"?"?::json":"?"} ELSE failure_json END,
    state=CASE WHEN ${this.endedExecution} THEN CASE WHEN EXISTS(SELECT 1 FROM agent_tool_invocations
      WHERE continuation_id=agent_continuations.id AND state='unknown') THEN 'reconciliation' ELSE 'failed' END
    WHEN (SELECT result_json FROM agent_tool_invocations WHERE id=?) IS NULL AND state NOT IN ('completed','failed','cancelled') THEN 'failed'
    WHEN state IN ('waiting','reconciliation') THEN 'tools' ELSE state END,suspended_ms=suspended_ms+${this.greatest}(0,?-COALESCE(waiting_started_at,?)),waiting_started_at=NULL,revision=revision+1,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM agent_tool_invocations WHERE id=? AND completion_token=?)`).bind(call.id,call.id,JSON.stringify({category:"output_too_large",safeMessage:"The aggregate tool result exceeded the Agent’s byte budget.",
    cause:"tool_result_budget_exceeded"}),call.id,now,now,now,call.continuation_id,call.id,token),
   this.db.prepare(`INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at) SELECT continuation_id,id,?,'adt',${this.db.dialect==='postgres'?"json_build_object('outcome',?::text,'returnedBytes',?::integer,'resultOmitted',result_json IS NULL)":"json_object('outcome',?,'returnedBytes',?,'resultOmitted',result_json IS NULL)"},? FROM agent_tool_invocations WHERE id=? AND completion_token=?`).bind(state==="denied"?"tool_denied":"execution_result",state,bytes,now,call.id,token),
   this.db.prepare("INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at) SELECT continuation_id,id,'failure','adt',?,? FROM agent_tool_invocations WHERE id=? AND completion_token=? AND result_json IS NULL").bind(JSON.stringify({reason:"tool_result_budget_exceeded"}),now,call.id,token)
  ];
 }
 private async recordResult(call:ToolInvocation,state:"completed"|"denied",result:unknown,admissionId?:string,security?:unknown){return(await this.db.batch(this.resultWrites(call,state,result,admissionId,security)))[0].meta?.changes===1}
 async finish(call:ToolInvocation,admissionId:string,result:unknown){return this.recordResult(call,"completed",result,admissionId)}
 async markUnknown(call:ToolInvocation,reason="execution_deadline",onlyExpired=false,evidence:Record<string,unknown>={}){
  if(!call.admission_id)return false;
  const token=crypto.randomUUID(),now=this.now();
  const writes=await this.db.batch([
   this.db.prepare("UPDATE agent_tool_invocations SET state='unknown',revision=revision+1 WHERE id=? AND state='admitted' AND admission_id=? AND (?=0 OR execution_deadline_at+CAST(? AS BIGINT)<=CAST(? AS BIGINT))").bind(call.id,call.admission_id,onlyExpired?1:0,AGENT_TOOL_RECOVERY_GRACE_MS,now),
   this.db.prepare(`UPDATE agent_continuations SET state='reconciliation',revision=revision+1,waiting_started_at=COALESCE(waiting_started_at,?),updated_at=? WHERE id=? AND state='tools' AND ${active} AND EXISTS(SELECT 1 FROM agent_tool_invocations WHERE id=? AND state='unknown' AND admission_id=?)`).bind(now,now,call.continuation_id,call.id,call.admission_id),
   this.db.prepare(`INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at) SELECT continuation_id,id,'execution_unknown','adt',?,? FROM agent_tool_invocations WHERE id=? AND state='unknown' AND admission_id=? AND NOT EXISTS(SELECT 1 FROM agent_execution_events WHERE invocation_id=? AND kind='execution_unknown' AND ${this.db.dialect==="postgres"?"(evidence_json->>'admissionId')":"json_extract(evidence_json,'$.admissionId')"}=?)`).bind(JSON.stringify(redactToolData({...evidence,admissionId:call.admission_id,reason,observation:token})),now,call.id,call.admission_id,call.id,call.admission_id)
  ]);return writes[0].meta?.changes===1;
 }
 async approval(call:ToolInvocation){return await this.db.prepare("SELECT * FROM agent_tool_approvals WHERE invocation_id=?").bind(call.id).first<ToolApproval>()??undefined}
 async requireApproval(c:AgentContinuation,call:ToolInvocation,reviewers:string[],expirySeconds:number,maxPending:number){
  const now=this.now(),approvalId=crypto.randomUUID();
  const writes=await this.db.batch([
   this.db.prepare(`INSERT OR IGNORE INTO agent_tool_approvals(id,invocation_id,continuation_revision,status,reviewers_json,expires_at,created_at) SELECT ?,?,?, 'pending',?,?,? WHERE (SELECT COUNT(*) FROM agent_tool_approvals a JOIN agent_tool_invocations i ON i.id=a.invocation_id WHERE i.continuation_id=? AND a.status='pending')<? AND EXISTS(SELECT 1 FROM agent_continuations WHERE id=? AND revision=? AND state='tools' AND ${this.admissionActive}) AND EXISTS(SELECT 1 FROM agent_tool_invocations WHERE id=? AND revision=? AND state IN ('validated','eligible'))`).bind(approvalId,call.id,c.revision+1,JSON.stringify(reviewers),now+expirySeconds*1000,now,c.id,maxPending,c.id,c.revision,call.id,call.revision),
   this.db.prepare("UPDATE agent_tool_invocations SET state='waiting',revision=revision+1 WHERE id=? AND revision=? AND state IN ('validated','eligible') AND EXISTS(SELECT 1 FROM agent_tool_approvals WHERE id=?)").bind(call.id,call.revision,approvalId),
   this.db.prepare("UPDATE agent_continuations SET state='waiting',revision=revision+1,waiting_started_at=COALESCE(waiting_started_at,?),updated_at=? WHERE id=? AND revision=? AND state='tools' AND EXISTS(SELECT 1 FROM agent_tool_approvals WHERE id=?)").bind(now,now,c.id,c.revision,approvalId),
   this.db.prepare("INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at) SELECT ?,invocation_id,'approval_requested','adt','{}',? FROM agent_tool_approvals WHERE id=?").bind(c.id,now,approvalId)
  ]);return writes[0].meta?.changes===1;
 }
 // Consume an approved wait atomically; a crash cannot strand a waiting call in tools.
 async resumeApproved(c:AgentContinuation,call:ToolInvocation){
  const now=this.now(),writes=await this.db.batch([
   this.db.prepare(`UPDATE agent_tool_invocations SET state='validated',revision=revision+1 WHERE id=? AND revision=? AND state='waiting' AND EXISTS(SELECT 1 FROM agent_continuations WHERE id=? AND revision=? AND state='waiting' AND ${this.admissionActive}) AND EXISTS(SELECT 1 FROM agent_tool_approvals WHERE invocation_id=? AND status='approved' AND continuation_revision=?)`).bind(call.id,call.revision,c.id,c.revision,call.id,c.revision),
   this.db.prepare(`UPDATE agent_continuations SET state='tools',revision=revision+1,suspended_ms=suspended_ms+${this.greatest}(0,?-COALESCE(waiting_started_at,?)),waiting_started_at=NULL,updated_at=? WHERE id=? AND revision=? AND state='waiting' AND EXISTS(SELECT 1 FROM agent_tool_invocations WHERE id=? AND revision=? AND state='validated')`).bind(now,now,now,c.id,c.revision,call.id,call.revision+1)
  ]);return writes[0].meta?.changes===1;
 }
 async expire(call:ToolInvocation){await this.db.prepare("UPDATE agent_tool_approvals SET status='expired',decided_at=? WHERE invocation_id=? AND status='pending' AND expires_at<=?").bind(this.now(),call.id,this.now()).run();return this.approval(call)}
 async decide(input:{runId:string;approvalId:string;decision:"approved"|"rejected";actor:string;actorId?:number;decisionId:string;policyAuthority?:McpAdmissionAuthority}){
  if(!await this.hasRole(input.actor,"approver",input.actorId))throw Error("permission_denied");
  const row=await this.db.prepare("SELECT a.*,c.run_id FROM agent_tool_approvals a JOIN agent_tool_invocations i ON i.id=a.invocation_id JOIN agent_continuations c ON c.id=i.continuation_id WHERE a.id=? AND c.run_id=?").bind(input.approvalId,input.runId).first<ToolApproval&{run_id:string}>();
  if(!row)throw Error("approval_not_pending");
  const reviewers=JSON.parse(row.reviewers_json) as string[];if(reviewers.length&&!reviewers.includes(input.actor.toLowerCase()))throw Error("permission_denied");
  const same=(value:ToolApproval)=>value.status===input.decision&&value.decision_id===input.decisionId&&(this.permissions?value.decided_by_id===input.actorId:value.decided_by===input.actor);
  if(same(row))return false;
  if(input.decision==="approved"){
   const call=await this.call(row.invocation_id);
   if(call?.tool_key===DELEGATION_TOOL){
    const scope=await this.get(call.continuation_id);
    if(!scope||!await this.describeDelegation(call,scope))throw Error("approval_not_pending");
   }
  }
  const policyAuthority=input.decision==="approved"?input.policyAuthority:undefined;
  const now=this.now(),writes=await this.authorizedBatch(input.actor,"approver",input.actorId,[
   this.db.prepare(`UPDATE agent_tool_approvals SET status=?,decided_at=?,decided_by=?,decision_id=?${this.permissions?",decided_by_id=?":""} WHERE id=? AND status='pending' AND expires_at>? AND EXISTS(SELECT 1 FROM agent_tool_invocations i JOIN agent_continuations c ON c.id=i.continuation_id JOIN workflow_runs r ON r.id=c.run_id WHERE i.id=agent_tool_approvals.invocation_id AND i.state='waiting' AND c.state='waiting' AND c.revision=agent_tool_approvals.continuation_revision AND r.workflow_generation=c.generation AND r.cancel_requested_at IS NULL AND r.failure_code IS NULL AND r.status IN ('running','waiting_approval') AND c.codex_turn_lost_at IS NULL AND ${this.lineage("c")}) AND (CAST(? AS TEXT) IS NULL OR EXISTS(SELECT 1 FROM mcp_policy_heads WHERE repository_id=? AND server_id=? AND revision=? AND authority_id=? AND state='ready'))`).bind(input.decision,now,input.actor,input.decisionId,...(this.permissions?[input.actorId]:[]),input.approvalId,now,policyAuthority?.authorityId??null,policyAuthority?.repositoryId??null,policyAuthority?.serverId??null,policyAuthority?.revision??null,policyAuthority?.authorityId??null),
   this.db.prepare("INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at) SELECT i.continuation_id,i.id,'approval_decision',?,?,? FROM agent_tool_invocations i JOIN agent_tool_approvals a ON a.invocation_id=i.id WHERE a.id=? AND a.decision_id=? AND a.decided_by=? AND NOT EXISTS(SELECT 1 FROM agent_execution_events WHERE invocation_id=i.id AND kind='approval_decision')").bind(input.actor,JSON.stringify({decision:input.decision,actorId:input.actorId}),now,input.approvalId,input.decisionId,input.actor)
  ]);
  if(writes[0].meta?.changes===1)return true;
  const latest=await this.approval({id:row.invocation_id} as ToolInvocation);if(latest&&same(latest))return false;
  throw Error("approval_not_pending");
 }
 async reconcile(input:{runId:string;invocationId:string;admissionId:string;decisionId:string;decision:"success"|"not_executed"|"unresolved"|"terminate";basis:string;result?:string;actor:string;actorId?:number}){
  if(!input.basis.trim()||input.basis.length>4000||(input.decision==="success"&&(input.result===undefined||Buffer.byteLength(input.result)>128000)))throw Error("reconciliation_evidence_required");
  type Decision={run_id:string;invocation_id:string;admission_id:string;actor:string;decision:string;basis:string;result_json:string|null};
  const previous=()=>this.db.prepare("SELECT d.*,c.run_id FROM agent_reconciliation_decisions d JOIN agent_tool_invocations i ON i.id=d.invocation_id JOIN agent_continuations c ON c.id=i.continuation_id WHERE d.id=?").bind(input.decisionId).first<Decision>();
  const resultJson=this.db.dialect==="postgres"&&input.result!==undefined?JSON.stringify(input.result):input.result??null;
  const same=(row:Decision)=>row.run_id===input.runId&&row.invocation_id===input.invocationId&&row.admission_id===input.admissionId&&row.actor===input.actor&&row.decision===input.decision&&row.basis===input.basis&&
   (row.result_json===resultJson||this.db.dialect==="postgres"&&row.result_json===input.result);
  const replay=async()=>{
   const recorded=await previous();
   if(!recorded)return false;
   if(!same(recorded))throw Error("reconciliation_conflict");
   return true;
  };
  if(await replay())return;
  const call=await this.call(input.invocationId),c=call&&await this.get(call.continuation_id);
  if(!call||!c||c.run_id!==input.runId||call.state!=="unknown"||call.admission_id!==input.admissionId||c.state!=="reconciliation"){
   // A matching callback can complete after the decision lookup and before the state read.
   if(await replay())return;
   throw Error("reconciliation_not_pending");
  }
  const now=this.now(),writeToken=crypto.randomUUID();
  const insert=this.db.prepare(`INSERT OR IGNORE INTO agent_reconciliation_decisions(id,invocation_id,admission_id,write_token,actor,decision,basis,result_json,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM agent_tool_invocations WHERE id=? AND revision=? AND state='unknown' AND admission_id=? AND (?!='not_executed' OR execution_deadline_at<=?)) AND EXISTS(SELECT 1 FROM agent_continuations WHERE id=? AND state='reconciliation' AND (${active} OR ${this.endedExecution}))`).bind(input.decisionId,call.id,input.admissionId,writeToken,input.actor,input.decision,input.basis,resultJson,now,call.id,call.revision,input.admissionId,input.decision,now,c.id);
  const guard="EXISTS(SELECT 1 FROM agent_reconciliation_decisions WHERE id=? AND write_token=?)",values=[input.decisionId,writeToken];
  const mutation=input.decision==="success"?this.resultWrites(call,"completed",{ok:true,result:input.result,reconciled:true},input.admissionId,undefined,guard,values):[
   this.db.prepare(`UPDATE agent_tool_invocations SET state=CASE WHEN ?='not_executed' AND EXISTS (
      SELECT 1 FROM agent_continuations WHERE id=continuation_id AND ${this.endedExecution}) THEN 'cancelled' ELSE ? END,
    revision=revision+1,admission_id=CASE WHEN ?='unresolved' OR EXISTS (
      SELECT 1 FROM agent_continuations WHERE id=continuation_id AND ${this.endedExecution}) THEN admission_id ELSE NULL END
    WHERE id=? AND state='unknown' AND admission_id=? AND ${guard}`).bind(input.decision,input.decision==="not_executed"?"validated":input.decision==="terminate"?"cancelled":"unknown",input.decision,call.id,input.admissionId,...values),
   this.db.prepare(`UPDATE agent_continuations SET state=CASE WHEN ${this.endedExecution} THEN CASE WHEN EXISTS (
     SELECT 1 FROM agent_tool_invocations WHERE continuation_id=agent_continuations.id AND state='unknown'
   ) THEN 'reconciliation' ELSE 'failed' END ELSE ? END,revision=revision+1,suspended_ms=suspended_ms+${this.greatest}(0,?-COALESCE(waiting_started_at,?)),waiting_started_at=NULL,updated_at=? WHERE id=? AND ?!='unresolved' AND ${guard}`).bind(input.decision==="terminate"?"failed":"tools",now,now,now,c.id,input.decision,...values)
  ];
  const writes=await this.authorizedBatch(input.actor,"operator",input.actorId,[insert,...mutation,this.db.prepare(`INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at) SELECT ?,?,'reconciliation',?,?,? WHERE ${guard}`).bind(c.id,call.id,input.actor,JSON.stringify({decision:input.decision,admissionId:input.admissionId,actorId:input.actorId}),now,...values)]);
  if(writes[0].meta?.changes!==1&&!await replay())throw Error("reconciliation_conflict");
 }
 async inspect(runId:string,operator=false,actor="",actorId?:number){
  const approver=await this.hasRole(actor,"approver",actorId);
  const reconciliations=operator?(await this.db.prepare(`SELECT d.invocation_id,d.actor,d.decision,d.basis,d.created_at
   FROM agent_reconciliation_decisions d JOIN agent_tool_invocations i ON i.id=d.invocation_id
   JOIN agent_continuations c ON c.id=i.continuation_id WHERE c.run_id=? ORDER BY d.created_at LIMIT 512`)
   .bind(runId).all<{invocation_id:string;actor:string;decision:string;basis:string;created_at:number}>()).results??[]:[];
  const events=(await this.db.prepare(`SELECT e.invocation_id,e.kind,e.actor,e.evidence_json,e.created_at
   FROM agent_execution_events e JOIN agent_continuations c ON c.id=e.continuation_id
   WHERE c.run_id=? ORDER BY e.id LIMIT 4096`).bind(runId)
   .all<{invocation_id:string;kind:string;actor:string;evidence_json:string;created_at:number}>()).results??[];
  type InspectionRow=ToolInvocation & Pick<AgentContinuation,"run_id"|"generation"|"node_id"|"activation_id"|"iteration"|"attempt"|"codex_turn_lost_at"> & {
   approval_id?:string;approval_status?:string;expires_at?:number;reviewers_json?:string;agent_state:string;agent_revision:number;
   approval_revision:number;lineage_active:boolean;run_status:string;cancel_requested_at:string|null;failure_code:string|null;workflow_generation:number;
  };
  const rows=(await this.db.prepare(`SELECT i.*,a.id AS approval_id,a.status AS approval_status,a.expires_at,a.reviewers_json,
   c.run_id,c.generation,c.node_id,c.activation_id,c.iteration,c.attempt,c.state AS agent_state,c.codex_turn_lost_at,c.revision AS agent_revision,
   a.continuation_revision AS approval_revision,(${this.lineage("c")}) AS lineage_active,r.status AS run_status,r.cancel_requested_at,r.failure_code,r.workflow_generation
   FROM agent_tool_invocations i JOIN agent_continuations c ON c.id=i.continuation_id JOIN workflow_runs r ON r.id=c.run_id
   LEFT JOIN agent_tool_approvals a ON a.invocation_id=i.id WHERE c.run_id=? ORDER BY i.created_at,i.turn,i.ordinal LIMIT 512`)
   .bind(runId).all<InspectionRow>()).results??[];
  return Promise.all(rows.map(async row=>{
   const reviewers=JSON.parse(row.reviewers_json??"[]") as string[];
   const canReject=Boolean(row.approval_id&&approver&&["running","waiting_approval"].includes(row.run_status)&&!row.cancel_requested_at&&
    !row.failure_code&&row.lineage_active&&row.generation===row.workflow_generation&&row.agent_revision===row.approval_revision&&
    row.codex_turn_lost_at===null&&row.agent_state==="waiting"&&row.state==="waiting"&&row.approval_status==="pending"&&
    (row.expires_at??0)>this.now()&&(!reviewers.length||reviewers.includes(actor.toLowerCase())));
   const delegation=row.tool_key===DELEGATION_TOOL;
   const proposal=delegation?delegationProposalSchema.safeParse(JSON.parse(row.arguments_json)):undefined;
   const exact=delegation&&canReject?await this.describeDelegation(row,row):undefined;
   const frozen=JSON.parse(row.frozen_json) as {serverId?:string;tool?:{name?:string}};
   return {
    ...(operator?{reconciliation:reconciliations.filter(decision=>decision.invocation_id===row.id).map(decision=>
     ({actor:decision.actor,decision:decision.decision,basis:redactToolData(decision.basis),at:decision.created_at}))}:{}),
    events:events.filter(event=>event.invocation_id===row.id).map(event=>
     ({kind:event.kind,actor:event.actor,evidence:JSON.parse(event.evidence_json),at:event.created_at})),
    id:row.id,nodeId:row.node_id,activationId:row.activation_id,iteration:row.iteration,attempt:row.attempt,
    tool:frozen.tool?.name?`${frozen.serverId} / ${frozen.tool.name}`:row.alias,providerCallId:row.tool_key===SKILL_TOOL?undefined:row.provider_call_id,
    target:row.target,state:row.state,agentState:row.agent_state,codexTurnLost:row.codex_turn_lost_at!==null,
    executionEnded:!row.lineage_active||row.codex_turn_lost_at!==null||Boolean(row.failure_code||row.cancel_requested_at)||
     row.generation!==row.workflow_generation||["succeeded","failed","cancelled","rejected"].includes(row.run_status),
    arguments:row.tool_key==="adt_workflow_validate"&&!canReject?validationArguments(row.arguments_json):delegation?exact??{agentId:proposal?.data?.agentId,details:"unavailable"}:row.tool_key===PLAN_TOOL?{}:
     row.tool_key===SKILL_TOOL?(readSkillInvocation(row.frozen_json,row.arguments_json)??{}):redactToolData(JSON.parse(row.arguments_json)),
    security:row.security_json?JSON.parse(row.security_json):undefined,
    result:row.result_json?inspectionResult(row.tool_key,row.result_json):undefined,
    admissionId:row.admission_id,createdAt:row.created_at,admittedAt:row.admitted_at,completedAt:row.completed_at,
    approval:row.approval_id?{canDecide:canReject&&(!delegation||Boolean(exact)),canReject,
     id:row.approval_id,status:row.approval_status,expiresAt:row.expires_at}:undefined,
   };
  }));
 }
 // Fence the original turn and preserve each admission independently of Run liveness.
 closeCodexTurnWrites(runId:string,reason:string,scope?:{generation?:number;nodeId?:string;iteration?:number;attempt?:number}){
  const conditions=["run_id=?","provider='codex-runner'","codex_turn_lost_at IS NULL",
   `NOT EXISTS (SELECT 1 FROM workflow_step_attempts s WHERE s.run_id=agent_continuations.run_id
     AND s.step_id=agent_continuations.node_id AND s.iteration=agent_continuations.iteration AND s.attempt=agent_continuations.attempt
     AND s.status='succeeded')`];
  const parameters:Array<string|number>=[runId];
  for(const [column,value] of [["generation",scope?.generation],["node_id",scope?.nodeId],["iteration",scope?.iteration],["attempt",scope?.attempt]] as const){
   if(value!==undefined){conditions.push(`${column}=?`);parameters.push(value)}
  }
  const match=conditions.join(" AND "),ids=`SELECT id FROM agent_continuations WHERE ${match}`,now=this.now();
  return [
   this.db.prepare(`UPDATE agent_tool_approvals SET status='cancelled',decided_at=? WHERE status='pending' AND invocation_id IN
    (SELECT id FROM agent_tool_invocations WHERE continuation_id IN (${ids}))`).bind(now,...parameters),
   this.db.prepare(`UPDATE agent_tool_invocations SET state=CASE WHEN state='admitted' AND tool_key NOT IN ('adt_delegate','adt_report_plan') THEN 'unknown' ELSE 'cancelled' END,
    revision=revision+1 WHERE continuation_id IN (${ids}) AND state IN ('proposed','validated','waiting','eligible','admitted')`).bind(...parameters),
   this.db.prepare(`INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at)
    SELECT continuation_id,id,'codex_turn_lost','adt',?,? FROM agent_tool_invocations WHERE continuation_id IN (${ids})`)
    .bind(JSON.stringify({reason}),now,...parameters),
   this.db.prepare(`UPDATE agent_continuations SET codex_turn_lost_at=?,state=CASE
      WHEN EXISTS(SELECT 1 FROM agent_tool_invocations WHERE continuation_id=agent_continuations.id AND state='unknown') THEN 'reconciliation'
      ELSE 'failed' END,
    suspended_ms=suspended_ms+${this.greatest}(0,?-COALESCE(waiting_started_at,?)),
    waiting_started_at=NULL,revision=revision+1,updated_at=? WHERE ${match}`).bind(now,now,now,now,...parameters),
  ];
 }
 async closeCodexTurn(runId:string,reason:string,scope?:Parameters<AgentJournal["closeCodexTurnWrites"]>[2]){
  await this.db.batch(this.closeCodexTurnWrites(runId,reason,scope));
 }
 closeNativeExecutionWrites(runId:string,reason:string,scope:{generation?:number;nodeId?:string;iteration?:number;attempt?:number},
  terminalFailure=false){
  const conditions=["run_id=?","provider!='codex-runner'"],parameters:Array<string|number>=[runId];
  for(const [column,value] of [["generation",scope.generation],["node_id",scope.nodeId],["iteration",scope.iteration],["attempt",scope.attempt]] as const){
   if(value!==undefined){conditions.push(`${column}=?`);parameters.push(value)}
  }
  if(terminalFailure)conditions.push(`EXISTS(SELECT 1 FROM workflow_runs r WHERE r.id=agent_continuations.run_id
    AND r.workflow_generation=agent_continuations.generation AND r.failure_code IS NOT NULL)`);
  const ids=`SELECT id FROM agent_continuations WHERE ${conditions.join(" AND ")}`,now=this.now();
  return [
   this.db.prepare(`UPDATE agent_tool_approvals SET status='cancelled',decided_at=? WHERE status='pending'
    AND invocation_id IN (SELECT id FROM agent_tool_invocations WHERE continuation_id IN (${ids}))`).bind(now,...parameters),
   this.db.prepare(`UPDATE agent_tool_invocations SET state=CASE WHEN state='admitted' AND tool_key NOT IN ('adt_delegate','adt_report_plan')
    THEN 'unknown' ELSE 'cancelled' END,revision=revision+1 WHERE state IN ('proposed','validated','waiting','eligible','admitted')
    AND continuation_id IN (${ids})`).bind(...parameters),
   this.db.prepare(`INSERT INTO agent_execution_events(continuation_id,invocation_id,kind,actor,evidence_json,created_at)
    SELECT i.continuation_id,i.id,'execution_unknown','adt',json_build_object('reason',?::text,'admissionId',i.admission_id),?
    FROM agent_tool_invocations i WHERE i.state='unknown' AND i.continuation_id IN (${ids})
    AND NOT EXISTS(SELECT 1 FROM agent_execution_events e WHERE e.invocation_id=i.id AND e.kind='execution_unknown'
    AND e.evidence_json->>'admissionId'=i.admission_id)`).bind(reason,now,...parameters),
   this.db.prepare(`UPDATE agent_continuations SET state=CASE WHEN EXISTS(SELECT 1 FROM agent_tool_invocations i
    WHERE i.continuation_id=agent_continuations.id AND i.state='unknown') THEN 'reconciliation' ELSE ? END,
    suspended_ms=suspended_ms+${this.greatest}(0,?-COALESCE(waiting_started_at,?)),waiting_started_at=NULL,
    revision=revision+1,updated_at=? WHERE id IN (${ids}) AND (state NOT IN ('completed','failed','cancelled') OR
      state IN ('failed','cancelled') AND EXISTS(SELECT 1 FROM agent_tool_invocations i
      WHERE i.continuation_id=agent_continuations.id AND i.state='unknown'))`)
    .bind(terminalFailure?"failed":"cancelled",now,now,now,...parameters),
  ];
 }
 async cancelPending(runId:string){await this.db.batch([
  ...this.closeCodexTurnWrites(runId,"run_cancelled"),
  this.db.prepare("UPDATE agent_tool_approvals SET status='cancelled',decided_at=? WHERE status='pending' AND invocation_id IN (SELECT i.id FROM agent_tool_invocations i JOIN agent_continuations c ON c.id=i.continuation_id WHERE c.run_id=?)").bind(this.now(),runId),
  this.db.prepare("UPDATE agent_tool_invocations SET state=CASE WHEN state='admitted' AND tool_key NOT IN ('adt_delegate','adt_report_plan') THEN 'unknown' ELSE 'cancelled' END,revision=revision+1 WHERE state NOT IN ('completed','denied','unknown') AND continuation_id IN (SELECT id FROM agent_continuations WHERE run_id=? AND provider!='codex-runner' AND codex_turn_lost_at IS NULL)").bind(runId),
  this.db.prepare("INSERT INTO agent_execution_events(continuation_id,kind,actor,evidence_json,created_at) SELECT id,'cancellation','adt','{}',? FROM agent_continuations WHERE run_id=? AND provider!='codex-runner' AND codex_turn_lost_at IS NULL AND state NOT IN ('completed','failed','cancelled')").bind(this.now(),runId),
  this.db.prepare(`UPDATE agent_continuations SET state=CASE WHEN node_id LIKE '~delegate-%' AND EXISTS(SELECT 1 FROM agent_tool_invocations i
    WHERE i.continuation_id=agent_continuations.id AND i.state='unknown') THEN 'reconciliation' ELSE 'cancelled' END,
    revision=revision+1,suspended_ms=suspended_ms+${this.greatest}(0,?-COALESCE(waiting_started_at,?)),waiting_started_at=NULL,updated_at=? WHERE run_id=? AND provider!='codex-runner' AND codex_turn_lost_at IS NULL AND state NOT IN ('completed','failed','cancelled')`).bind(this.now(),this.now(),this.now(),runId)
 ])}
 async codexApprovalWaitMs(id:string){
  const least=this.db.dialect==="postgres"?"LEAST":"MIN";
  const row=await this.db.prepare(`SELECT COALESCE(SUM(${this.greatest}(0,
   ${least}(a.expires_at,COALESCE(a.decided_at,?))-a.created_at)),0) AS total
   FROM agent_tool_approvals a JOIN agent_tool_invocations i ON i.id=a.invocation_id WHERE i.continuation_id=?`)
   .bind(this.now(),id).first<{total:number}>();
  return row?.total??0;
 }
 async suspendedMs(runId:string){const row=await this.db.prepare(`SELECT COALESCE(SUM(suspended_ms+CASE WHEN waiting_started_at IS NOT NULL THEN ${this.greatest}(0,?-waiting_started_at) ELSE 0 END),0) AS total FROM agent_continuations WHERE run_id=?`).bind(this.now(),runId).first<{total:number}>();return row?.total??0}
}
