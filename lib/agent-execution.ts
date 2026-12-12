import { OLLAMA_RESULT_RETENTION_MS } from "../adt-runtime/src/ollama-browser-contract.ts";
import type { BrowserRelay } from "./ollama-browser-runtime.ts";
import { DELEGATION_TOOL, PLAN_TOOL } from "../adt-runtime/src/agent-team-contract.ts";
import { teamTool } from "../adt-runtime/src/agent-team-contract.ts";
import type { CodexInvocationIdentity } from "../codex-runner/src/agent-resources-contract.ts";
import type { SkillUsage } from "../adt-runtime/src/skill-contract.ts";
import { recordedPostgresFailureCause, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import type {McpAdmissionAuthority} from "./mcp-policy-authority.ts";
import {AgentOperationFailure,RemoteRuntimeFailure} from "./adt-runtime-client.ts";
import type {FailureCategory} from "./workflow-adapter.ts";
import {parseJournaledAgentFailure,readCompletedAgentResult,toolFailureCodes,type AgentFailureCause,type AgentOperationDiagnostics,type JournaledAgentFailure,type ToolDiagnosticCode} from "./workflow-agent-diagnostics.ts";
import {AgentJournal,agentDigest,type ToolInvocation} from "./agent-journal.ts";
import {approvalPolicySchema,blockToolsSchema,conversationSchema,evaluateToolPolicy,isAgentToolAllowed,modelProgressResultSchema,narrowLimits,validateToolArguments,type ApprovalPolicy,type Conversation,type ModelProgress,type ToolProposal} from "../adt-runtime/src/agent-contract.ts";
import type {AgentDefinitionV1} from "./workflow-definitions.ts";
export type AgentTool={key:string;alias:string;description:string;schema:Record<string,unknown>;target:string;policy:ApprovalPolicy;frozen:unknown};
export type AgentExecutionDependencies={journal:AgentJournal;id:string;runId:string;generation:number;nodeId:string;activationId:string;iteration:number;attempt:number;agent:AgentDefinitionV1;provider:ModelProgress["provider"]|"codex-runner";model:string;input:string;initialSkills?:SkillUsage[];configuration?:Record<string,string>;timeoutMs:number;presentation?:boolean;restrictions?:unknown;tools:AgentTool[];initialize:boolean;internal?:(call:ToolInvocation)=>Promise<unknown>;admissionAuthority?:(tool:AgentTool)=>McpAdmissionAuthority|undefined;progress?:(request:ModelProgress)=>Promise<unknown>;browserModel?:BrowserRelay;externalProposal?:ToolProposal;codexInvocation?:CodexInvocationIdentity;beforeAdmission?:()=>Promise<void>;recordToolResult?:AgentJournal["finish"];authorize:(tool:AgentTool,call:ToolProposal)=>Promise<ApprovalPolicy[]>;security:(conversation:Conversation,call:ToolProposal,identity:string)=>Promise<unknown>;execute:(tool:AgentTool,call:ToolInvocation,admissionId:string)=>Promise<unknown>};
export type AgentProgressOutcome={state:"pending";waiting?:boolean}|{state:"tool_result";text:string;success:boolean}|{state:"completed";outputText:string}|{state:"failed";failure:JournaledAgentFailure};
const denial=(reason:ToolDiagnosticCode)=>({ok:false,denied:true,code:reason});
export function initializeAgentJournal(input:Pick<AgentExecutionDependencies,
 "journal"|"id"|"runId"|"generation"|"nodeId"|"activationId"|"iteration"|"attempt"|"provider"|"model"|"input"|"agent"|"restrictions"|"initialize">){
 const restrictions=blockToolsSchema.parse(input.restrictions??{});
 const {toolResultBytes}=narrowLimits(input.agent.executionLimits,restrictions.limits);
 return input.journal.create({...input,toolResultBytes},input.initialize);
}
export async function progressDurableAgent(input:AgentExecutionDependencies):Promise<AgentProgressOutcome>{
 const {journal,id}=input,restrictions=blockToolsSchema.parse(input.restrictions??{}),limits=narrowLimits(input.agent.executionLimits,restrictions.limits),tools=input.tools.filter(tool=>teamTool(tool.key)||isAgentToolAllowed(tool.key,restrictions.allowlist));
 if(restrictions.allowlist?.some(key=>!input.tools.some(tool=>tool.key===key)))throw Error("workflow_tool_expansion");
 let c=await initializeAgentJournal(input);
 const conversation=()=>conversationSchema.parse(JSON.parse(c!.conversation_json));
 const fail=async(reason:string,category:FailureCategory="provider_rejected",diagnostics?:AgentOperationDiagnostics,cause?:AgentFailureCause,execution?:ExecutionFailureEvidence,outcome?:JournaledAgentFailure["outcome"]):Promise<AgentProgressOutcome>=>{
  const failure:JournaledAgentFailure={category,safeMessage:reason,diagnostics,cause,execution,outcome};
  if(!await journal.transition(c!,c!.state,"failed",undefined,failure))return{state:"pending"};
  await journal.event(id,"failure",undefined,{reason,category,cause,execution,outcome});
  return{state:"failed",failure};
 };
 const pending=(waiting=false):AgentProgressOutcome=>({state:"pending",waiting});
 if(c.browser_result_receipt)await input.browserModel?.acknowledge();
 if(c.state==="failed"){
  const failure=parseJournaledAgentFailure(c.failure_json);
  return{state:"failed",failure:failure??{category:"internal_error",safeMessage:"Agent activation is terminal. No structured failure was recorded."}};
 }
 if(c.state==="cancelled")return{state:"failed",failure:{category:"internal_error",safeMessage:"Agent activation is cancelled."}};
 if(c.state==="completed")return readCompletedAgentResult(c.conversation_json);
 if(c.tool_result_bytes>c.tool_result_limit&&c.state!=="reconciliation")
  return fail("The aggregate tool result exceeded the Agent’s byte budget.","output_too_large",undefined,"tool_result_budget_exceeded");
 if(input.externalProposal){
  const proposal=input.externalProposal;
  const known=(await journal.calls(id)).find(call=>call.provider_call_id===proposal.id);
  if(known&&(known.alias!==proposal.name||agentDigest(JSON.parse(known.arguments_json))!==agentDigest(proposal.arguments)))
   return fail("Codex changed a previously recorded invocation.","malformed_response",undefined,"provider_call_identity_reused");
  if(known&&["completed","denied"].includes(known.state)&&known.result_json){
   // Advance the journal to ready before acknowledging the result. Its durable row
   // remains sufficient to answer the same proposal again after a lost response.
   if(c.state!=="ready"){
    const history=conversation();
    if(history.at(-1)?.role==="assistant"){
     const result={role:"tool" as const,callId:known.provider_call_id,name:known.alias,text:known.result_json,denied:known.state==="denied"};
     if(!await journal.transition(c,c.state,"ready",[...history,result]))return pending();
    }
   }
   const result=JSON.parse(known.result_json) as {ok?:boolean};
   return {state:"tool_result",text:known.result_json,success:result.ok===true};
  }
  if(!known&&c.state!=="ready"&&c.state!=="model_running")
   return fail("Codex advanced before its prior invocation was settled.","malformed_response",undefined,"provider_response_invalid");
 }
 const recover = c.state === "model_running" && !input.externalProposal;
 if (recover && !input.browserModel) {
  if (journal.now() - (c.operation_started_at ?? 0) > input.timeoutMs + 30_000)
   return fail("The model request outcome is uncertain; ADT did not repeat it.","provider_start_ambiguous",undefined,"model_outcome_unknown",undefined,"unknown");
  return pending();
 }

 if(c.state==="ready"||c.state==="model_running"){
  if(c.state==="ready"){
  if(c.tokens_used>=limits.totalTokens)return fail("The Agent aggregate token budget was reached.");
  if(c.active_ms>=limits.activeMs)return fail("The Agent active execution budget was reached.");
  if(c.model_turns>=limits.modelTurns)return fail("The Agent model turn budget was reached.");
  if(!await journal.claimModel(c,limits.modelTurns,limits.activeMs))return pending();c=(await journal.get(id))!;
  }
  let response: unknown;
  let browserReceipt: string | undefined;
  try{
   const request = ():ModelProgress=>({version:1,provider:input.provider as ModelProgress["provider"],model:input.model,instructions:input.agent.masterPrompt,conversation:conversation(),turn:c.model_turns,tools:tools.map(tool=>({name:tool.alias,description:tool.description,schema:tool.schema})),options:{...providerOptions(input.agent.adapterOptions),maxOutputTokens:Math.min(providerOptions(input.agent.adapterOptions).maxOutputTokens??4096,limits.totalTokens-c.tokens_used)},timeoutMs:Math.max(1000,Math.min(input.timeoutMs,limits.activeMs-c.active_ms)),configuration:input.configuration,...(input.presentation?{presentation:{continuationId:c.id,revision:c.revision}}:{})});
   if (input.browserModel) {
    const received = recover ? await input.browserModel.recover(c.model_turns) : await input.browserModel.progress(request());
    response = received?.response;
    browserReceipt = received?.receipt;
   } else response=input.externalProposal?{version:1,text:"",calls:[input.externalProposal]}:await input.progress!(request());
  }catch(error){
   if(error instanceof AgentOperationFailure)return fail(error.safeMessage,error.category,error.diagnostics,undefined,error.executionEvidence,
    error.ambiguous?"unknown":error.diagnostics.stage==="readiness"||error.diagnostics.providerExecutionEntered===false||error.diagnostics.outcome==="not_dispatched"?"not_started":"failed");
   if(error instanceof RemoteRuntimeFailure)return fail(error.safeMessage,error.category,undefined,undefined,error.executionEvidence);
   const ambiguous=!!error&&typeof error==="object"&&(("ambiguous" in error&&error.ambiguous===true)||("category" in error&&error.category==="provider_start_ambiguous"));
   return fail("ADT could not establish the model request result. The request was not repeated.",ambiguous?"provider_start_ambiguous":"internal_error",undefined,"model_failure_unknown");
  }
  if (input.browserModel && response === undefined) {
   if (journal.now() - (c.operation_started_at ?? 0) > input.timeoutMs + OLLAMA_RESULT_RETENTION_MS)
    return fail("The model request outcome is uncertain; ADT did not repeat it.","provider_start_ambiguous",undefined,"model_outcome_unknown",undefined,"unknown");
   return pending();
  }
  const parsed=modelProgressResultSchema.safeParse(response);
  if(!parsed.success)return fail("The model returned a response in an unexpected format.","malformed_response",undefined,"provider_response_invalid");
  const result=parsed.data;
  const priorIds=new Set(conversation().flatMap(turn=>turn.role==="assistant"?turn.calls.map(call=>call.id):[]));
  if(result.calls.some(call=>priorIds.has(call.id)))return fail("The model reused a previous tool call identity.","malformed_response",undefined,"provider_call_identity_reused");
  const calls=[];
  for(const proposal of result.calls){
   const tool=tools.find(tool=>tool.alias===proposal.name);
   if(!tool)return fail("The model proposed a tool outside this Agent’s grants.","permission_denied",undefined,"tool_proposal_unauthorized");
   try{if(!input.externalProposal)validateToolArguments(tool.schema,proposal.arguments)}catch{
    return fail("The model proposed invalid arguments for a granted tool.","configuration_invalid",undefined,"tool_proposal_arguments_invalid");
   }
   calls.push({proposal,key:tool.key,frozen:tool.frozen,target:tool.target});
  }
  try{
   if(!await journal.persistResponse(c,result.text,calls,limits.toolProposals,(result.usage?.inputTokens??0)+(result.usage?.outputTokens??0),result.usage!==undefined,c.model_turns===1?input.initialSkills:undefined,input.codexInvocation,browserReceipt))return pending();
  }catch(error){
   const cause=recordedPostgresFailureCause(error);
   if(browserReceipt && cause)return pending();
   return fail("ADT could not persist the model response. The model request was not repeated.","internal_error",undefined,"model_result_persistence_failed",
    cause?{component:"adt_runtime",cause,outcome:"completed"}:undefined,"completed");
  }
  if(browserReceipt)await input.browserModel?.acknowledge();
  await journal.event(id,"model_response_persisted",undefined,{turn:c.model_turns,calls:calls.length});return pending();
 }
 const calls=await journal.calls(id);let call=calls.find(call=>!["completed","denied"].includes(call.state));
 if(!call){const history=conversation(),last=history.at(-1);if(last?.role!=="assistant"||!last.calls.length)throw Error("agent_continuation_invalid");const current=calls.filter(item=>item.turn===c!.model_turns);if(current.some(item=>item.result_json===null))return fail("A completed tool result is unavailable; the Agent did not continue.");const turns=current.map(item=>({role:"tool" as const,callId:item.provider_call_id,name:item.alias,text:item.result_json!,...(item.state==="denied"?{denied:true}:{})}));if(await journal.transition(c,c.state,"ready",[...history,...turns]))await journal.event(id,"resume");return pending()}
 if(call.state==="cancelled")return fail("The uncertain tool invocation was terminated. Its external outcome is unconfirmed.","provider_start_ambiguous",undefined,"tool_outcome_unknown",undefined,"unknown");
 if(call.state==="admitted"){
  if (teamTool(call.tool_key) && input.internal) {
   await input.beforeAdmission?.();
   const result = await input.internal(call);
   if (result !== undefined) await (input.recordToolResult ?? journal.finish.bind(journal))(call,call.admission_id!,result);
   return pending();
  }
  await journal.markUnknown(call,"execution_deadline",true);
  return pending((await journal.call(call.id))?.state==="unknown")
 }
 if(call.state==="unknown"){if(c.state!=="reconciliation")await journal.transition(c,c.state,"reconciliation");return pending(true)}
 if(c.state==="reconciliation"){
  // A reconciliation can establish a result or confirmed non-execution; no timer re-admits work.
  await journal.transition(c,"reconciliation","tools");return pending()
 }
 const tool=tools.find(tool=>tool.key===call!.tool_key&&tool.alias===call!.alias);
 const deny=async(reason:ToolDiagnosticCode,security?:unknown)=>{await journal.setCall(call!,call!.state,"denied",denial(reason),security);return pending()};
 if(!tool||agentDigest(tool.frozen)!==agentDigest(JSON.parse(call.frozen_json)))return deny("tool_authority_changed");
 const proposal:ToolProposal={id:call.provider_call_id,name:call.alias,arguments:JSON.parse(call.arguments_json)};
 if(call.state==="waiting"){
  const approval=await journal.expire(call);if(!approval)throw Error("approval_missing");if(approval.status==="pending")return pending(true);
  if(approval.status!=="approved")return deny(approval.status==="rejected"?"human_rejected":"approval_expired");
  if(approval.continuation_revision!==c.revision)throw Error("approval_stale");
  if(!await journal.resumeApproved(c,call))return pending();c=(await journal.get(id))!;call=(await journal.call(call.id))!;
 }
 const decisionStarted=journal.now();
 try{
  try{validateToolArguments(tool.schema,proposal.arguments)}
  catch(error){if(input.externalProposal)return deny("tool_arguments_or_configuration_invalid");throw error}
  const policies=[tool.policy,...await input.authorize(tool,proposal)];
  await journal.event(id,"validation",call.id,{outcome:"allow"});
  const decision=evaluateToolPolicy(policies,proposal.arguments,tool.key!==PLAN_TOOL&&(input.agent.toolApproval==="approval"||restrictions.requireApproval?.includes(tool.key)));
  if(decision==="deny")return deny("policy_denied");
  const security=tool.key===PLAN_TOOL?{outcome:"not_configured"}:await input.security(conversation(),proposal,call.id);if(!security||typeof security!=="object"||!("outcome" in security)||!["allow","not_configured"].includes(String(security.outcome)))throw Error("security_evidence_invalid");const evidence={...security,approvalDecision:decision,policies};
  await journal.event(id,"security_decision",call.id,{outcome:security.outcome,approvalDecision:decision});
  if(call.state==="proposed"){if(!await journal.setCall(call,"proposed","validated",undefined,evidence))return pending();call=(await journal.call(call.id))!}
  const approval=await journal.approval(call);
  if(tool.key===DELEGATION_TOOL&&(decision==="approval"||approval?.status==="approved")&&!await journal.describeDelegation(call,c))
   return deny("tool_arguments_or_configuration_invalid");
  if(decision==="approval"&&approval?.status!=="approved"){
   const groups=policies.map(p=>p.reviewers).filter((p):p is string[]=>Boolean(p?.length));const reviewers=groups.length?groups.reduce((a,b)=>a.filter(v=>b.includes(v))):[];
   if(groups.length&&!reviewers.length)return deny("no_authorized_reviewer");
   await journal.requireApproval(c,call,reviewers,Math.min(...policies.map(p=>p.expirySeconds)),limits.pendingApprovals);return pending(true)
  }
  if(approval&&(approval.expires_at<=journal.now()||approval.created_at+Math.min(...policies.map(policy=>policy.expirySeconds))*1000<=journal.now()))return deny("approval_expired");
  if(approval?.status==="approved"&&!await journal.canUseApproval(approval))return deny("approver_authority_revoked");
  if(approval?.status==="approved"&&policies.some(policy=>policy.reviewers?.length&&!policy.reviewers.includes(approval.decided_by??"")))return deny("reviewer_authority_revoked");
  if(!["validated","eligible"].includes(call.state))return pending();
  if(!await journal.setCall(call,call.state,"eligible",undefined,evidence))return pending();call=(await journal.call(call.id))!;
  if(c.tokens_used>=limits.totalTokens)return fail("The Agent aggregate token budget was reached.");
  if(c.tool_executions>=limits.toolExecutions)return fail("The Agent tool execution budget was reached.");
  if(c.active_ms+journal.now()-decisionStarted>=limits.activeMs)return fail("The Agent active execution budget was reached.");
  if(c.tool_result_bytes>=c.tool_result_limit)return fail("The Agent aggregate tool-result byte budget was reached.");
  const approvalDeadline=approval?Math.min(approval.expires_at,approval.created_at+Math.min(...policies.map(policy=>policy.expirySeconds))*1000):undefined;
  await input.beforeAdmission?.();
  const admissionId=await journal.admit(c,call,limits.toolExecutions,approvalDeadline,input.admissionAuthority?.(tool),approval);if(!admissionId)return pending();await journal.event(id,"execution_admitted",call.id,{admissionId});call=(await journal.call(call.id))!;if(call.state!=="admitted"||call.admission_id!==admissionId)return pending();
  if (teamTool(tool.key)) return pending();
  if(!await journal.canDispatch(call))return pending();
  const finish=input.recordToolResult??journal.finish.bind(journal);
  let externalReturned=false;
  try{const result=await input.execute(tool,call,admissionId);externalReturned=true;
   const reportedFailure=tool.frozen&&tool.key.startsWith("mcp:")?reportedMcpFailure(result):undefined;
   await finish(call,admissionId,reportedFailure?{ok:false,code:reportedFailure,origin:"mcp_tool"}:{ok:true,result})}
  catch(error){
   const ambiguous=externalReturned||!!error&&typeof error==="object"&&"ambiguous" in error&&error.ambiguous===true;
   if(ambiguous){
    const evidence={...(error instanceof RemoteRuntimeFailure?{category:error.category,execution:error.executionEvidence,
     code:toolFailureCodes[error.category]??"tool_execution_failed"}:{}),...(error instanceof AgentOperationFailure?{diagnostics:error.diagnostics}:{})};
    await journal.markUnknown(call,externalReturned?"result_persistence":"transport_or_remote_uncertainty",false,evidence);
    return pending((await journal.call(call.id))?.state==="unknown");
   }
   const category=error instanceof RemoteRuntimeFailure?error.category:undefined;
   const code=category?toolFailureCodes[category]??"tool_execution_failed":"tool_execution_failed";
   try{await finish(call,admissionId,{ok:false,code})}
   catch{await journal.markUnknown(call,"result_persistence",false,{code,category});return pending(true)}
   if(error instanceof AgentOperationFailure)await journal.event(id,"runtime_operation_failed",call.id,error.diagnostics);
  }

  return pending()
 }catch(error){
  if(error instanceof AgentOperationFailure)await journal.event(id,"runtime_operation_failed",call.id,error.diagnostics);
  const category=error&&typeof error==="object"&&"category" in error?String(error.category):"";
  if(category==="security_denied"||category==="security_timeout"||category==="security_unavailable"){const evidence={provider:"adrian",outcome:category.slice(9),...(error instanceof RemoteRuntimeFailure&&error.executionEvidence?{cause:error.executionEvidence.cause}:{})};await journal.event(id,"security_decision",call.id,evidence);return deny(category,evidence)}
  return deny("mandatory_security_or_authority_unavailable")
 }finally{await journal.db.prepare("UPDATE agent_continuations SET active_ms=active_ms+? WHERE id=?").bind(Math.max(0,Math.min(journal.now(),call.execution_deadline_at??Infinity)-decisionStarted),id).run()}
}

function reportedMcpFailure(result:unknown):ToolDiagnosticCode|undefined {
 if(!result||typeof result!=="object"||!("isError" in result)||result.isError!==true)return;
 const structured="structuredContent" in result?result.structuredContent:undefined;
 const code=structured&&typeof structured==="object"&&"code" in structured?structured.code:undefined;
 // A declared tool error is diagnostic evidence only. It never provides admission or retry authority.
 return typeof code==="string"&&Object.hasOwn(toolFailureCodes,code)?toolFailureCodes[code as FailureCategory]:"tool_reported_failure";
}
function providerOptions(value:unknown):ModelProgress["options"]{const options=(value??{}) as Record<string,unknown>;return{...(typeof options.maxOutputTokens==="number"?{maxOutputTokens:options.maxOutputTokens}:{}),...(typeof options.reasoningEffort==="string"?{reasoningEffort:options.reasoningEffort}:{}),...(typeof options.verbosity==="string"?{verbosity:options.verbosity}:{})}}
export const defaultToolPolicy=()=>approvalPolicySchema.parse({});
export const builtinSearchTool:AgentTool={key:"artifact_search",alias:"artifact_search",description:"Search the authorised ADT Artifact Library.",schema:{type:"object",properties:{query:{type:"string",minLength:1,maxLength:500},limit:{type:"integer",minimum:1,maximum:10}},required:["query"],additionalProperties:false},target:"authorised Artifact Library",policy:approvalPolicySchema.parse({classification:"read_only"}),frozen:{type:"builtin",name:"artifact_search",version:1}};
