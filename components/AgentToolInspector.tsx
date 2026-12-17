"use client";
import {useEffect,useState,useRef} from "react";
import {useRouter} from "next/navigation";
import {isSensitiveAdtTool} from "@/lib/adt-data-contract";
import {z} from "zod";
import {apiErrorMessage,apiRequest} from "@/lib/api-request";
import {executionFailureEvidenceSchema} from "../adt-runtime/src/provider-execution";
import {SKILL_TOOL,skillInvocationProvenanceSchema} from "../adt-runtime/src/skill-contract";
import {DELEGATION_TOOL} from "../adt-runtime/src/agent-team-contract";
import { AgentOrchestrationActivity, orchestrationActivitySchema } from "./AgentOrchestrationActivity";
import {failureCauseLabel} from "@/lib/failure-cause-label";

const identity=z.string().min(1).max(256);
const activityReceipt=z.object({operator:z.boolean(),orchestration:orchestrationActivitySchema.optional(),tools:z.array(z.object({
 id:identity,nodeId:identity,agentName:z.string().optional(),parentActivationId:identity.optional(),activationId:identity.optional(),providerCallId:identity.nullish(),iteration:z.number().int().optional(),attempt:z.number().int().optional(),
 tool:z.string().max(320),target:z.string().max(2048),state:identity,agentState:identity,arguments:z.unknown(),
 security:z.unknown().optional(),result:z.unknown().optional(),admissionId:identity.nullish(),createdAt:z.number(),
 codexTurnLost:z.boolean().optional(),executionEnded:z.boolean().optional(),events:z.array(z.unknown()).max(4096).optional(),reconciliation:z.array(z.unknown()).max(512).optional(),
 approval:z.object({canDecide:z.boolean().optional(),canReject:z.boolean().optional(),availabilityFailure:executionFailureEvidenceSchema.optional(),id:identity,status:identity,expiresAt:z.number()}).optional(),
})).max(512)});
const decisionReceipt=z.object({recorded:z.literal(true)});

function SkillRequest({ value }: { value: unknown }) {
 const request=skillInvocationProvenanceSchema.safeParse(value);
 if(!request.success)return <p>Skill request details are unavailable.</p>;
 const grant=request.data;
 return <dl className="my-2 space-y-1">
  <div><dt className="inline font-semibold">Skill action </dt><dd className="inline">
   {grant.action==="discover"?"Discover the authorised catalogue":grant.action==="load"?"Load instructions":"Read a resource"}</dd></div>
  {grant.action!=="discover"&&<>
   <div><dt className="inline font-semibold">Skill </dt><dd className="inline"><code>{grant.id}</code></dd></div>
   <div><dt className="inline font-semibold">Frozen revision </dt><dd className="inline break-all"><code>{grant.revision}</code></dd></div>
  </>}
  {grant.action==="read"&&<div><dt className="inline font-semibold">Resource </dt><dd className="inline break-all"><code>{grant.path}</code></dd></div>}
 </dl>;
}

const delegationRequest=z.object({
 specialist:z.object({id:identity,name:z.string().max(200),revision:identity,adapter:identity}),
 objective:z.string().max(2400),
 objectiveRedacted:z.boolean().optional(),
 context:z.discriminatedUnion("status",[z.object({status:z.literal("none")}),z.object({status:z.literal("withheld"),characters:z.number().int().max(12000)})]),
 files:z.array(z.object({id:z.string().uuid(),versionId:z.string().uuid(),mode:z.enum(["document","image","original"])})).max(8),
});
const resourceMode={document:"Document excerpt",image:"Image",original:"Original file"};

function DelegationRequest({value}:{value:unknown}) {
 const request=delegationRequest.safeParse(value);
 if(!request.success)return <p>Exact delegation details are unavailable.</p>;
 const {specialist,objective,objectiveRedacted,context,files}=request.data;
 return <section className="my-3 space-y-2 rounded border p-3" aria-label="Exact delegation request">
  <p><strong>Specialist </strong>{specialist.name} (<code>{specialist.id}</code>) · {specialist.adapter}</p>
  <p className="break-all"><strong>Frozen revision </strong><code>{specialist.revision}</code></p>
  <p className="whitespace-pre-wrap break-words"><strong>Objective </strong>{objective}</p>
  {objectiveRedacted&&<p>The objective contains redactions.</p>}
  <p>{context.status==="withheld"?`The proposal includes ${context.characters} characters of task context. Its contents are withheld from this review.`:"The proposal includes no additional task context."}</p>
  {files.length?<ul className="space-y-1">{files.map(file=><li key={file.versionId} className="break-all">
   {resourceMode[file.mode]} · File <code>{file.id}</code> · Version <code>{file.versionId}</code>
  </li>)}</ul>:<p>The proposal requests no files.</p>}
 </section>;
}

export function AgentToolInspector({runId, view="all", live=true}:{
 runId:string; view?:"all"|"orchestration"|"tools"; live?:boolean;
}){
 const endpoint=`/api/workflow-runs/${encodeURIComponent(runId)}/tools`;
 const decisionIds=useRef(new Map<string,string>());
 const [acknowledged,setAcknowledged]=useState<Record<string,boolean>>({});
 const controller=useRouter();
 const [data,setData]=useState<z.infer<typeof activityReceipt>>();
 const [error,setError]=useState(""),[readError,setReadError]=useState(""),[busy,setBusy]=useState(false),[refresh,setRefresh]=useState(0);
 useEffect(()=>{
  let disposed=false,sequence=0;
  async function load(){
   const read=++sequence;
   try{
    const value=await apiRequest(endpoint,undefined,fetch,{schema:activityReceipt});
    if(!disposed&&read===sequence){setData(value);setReadError("");}
   }catch(error){
    if(!disposed&&read===sequence)setReadError(apiErrorMessage(error,"Tool activity is unavailable."));
   }
  }
  void load();
  const interval=live?setInterval(()=>void load(),5000):undefined;
  return()=>{disposed=true;if(interval)clearInterval(interval)};
 },[endpoint,refresh,live]);
 async function act(body:Record<string,unknown>){
  if(busy)return;
  setBusy(true);setError("");
  const key=JSON.stringify(body),decisionId=decisionIds.current.get(key)??crypto.randomUUID();
  decisionIds.current.set(key,decisionId);
  try{
   await apiRequest(endpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({...body,decisionId})},
    fetch,{schema:decisionReceipt});
   decisionIds.current.delete(key);
   controller.refresh();
   setRefresh(value=>value+1);
  }catch(error){
   setError(apiErrorMessage(error,"The decision could not be recorded.","Check the invocation before submitting the same decision again."));
  }finally{setBusy(false)}
 }
 const tools=view==="orchestration"?[]:data?.tools??[];
 const orchestration=view==="tools"?undefined:data?.orchestration;
 if(!tools.length&&!orchestration&&!error&&!readError)return null;
 return <section className="mt-6 grid gap-4">{orchestration&&<AgentOrchestrationActivity activity={orchestration}/>}
 {Boolean(tools.length)&&<h2 className="text-xl font-bold">Agent tool activity</h2>}{error&&<p role="alert">{error}</p>}{readError&&<p role="status">{readError}</p>}{tools.map(tool=><article key={tool.id} className="rounded border p-4"><h3 className="font-bold">{tool.tool} · {tool.agentName??tool.nodeId}</h3>{tool.parentActivationId&&<p className="break-all">Parent activation {tool.parentActivationId}</p>}<p>Target: {tool.target}</p><p>Visit {tool.iteration} · Attempt {tool.attempt}</p><p>Status: {tool.state}{tool.agentState==="reconciliation"?" — waiting for operator reconciliation":""}</p><p className="break-all">Invocation: <code>{tool.id}</code></p>{tool.activationId&&<p className="break-all">Activation <code>{tool.activationId}</code></p>}{tool.providerCallId&&<p>Provider call: <code>{tool.providerCallId}</code></p>}<p>Requested {new Date(tool.createdAt).toLocaleString()}</p>{tool.tool===SKILL_TOOL?<SkillRequest value={tool.arguments}/>:tool.tool===DELEGATION_TOOL?<DelegationRequest value={tool.arguments}/>:<details><summary>Proposed arguments</summary><pre className="whitespace-pre-wrap">{JSON.stringify(tool.arguments,null,2)}</pre></details>}<details><summary>Security and result</summary><pre className="whitespace-pre-wrap">{JSON.stringify({security:tool.security,result:tool.result},null,2)}</pre></details><details><summary>Audit history</summary><pre className="whitespace-pre-wrap">{JSON.stringify(tool.events,null,2)}</pre></details>{data?.operator&&tool.reconciliation?.length?<details><summary>Operator reconciliation history</summary><pre className="whitespace-pre-wrap">{JSON.stringify(tool.reconciliation,null,2)}</pre></details>:null}{tool.approval&&<div className="mt-3"><p>Approval: {tool.approval.status}. Expires {new Date(tool.approval.expiresAt).toLocaleString()}. Approval applies only to this frozen invocation after mandatory security checks.</p>{isSensitiveAdtTool(tool.tool)&&<div className="my-3 rounded border p-3"><p className="font-bold">Sensitive read disclosure</p><p>This exact call may send private instructions, execution inputs or outputs, or diagnostic evidence to the configured model. Recognised credentials are blocked; unmatched content is unverified and may still be sensitive. Approval does not certify it safe.</p><p>Scope: {tool.tool==="adt_workflow_definition_read"?"Current Workflow configuration, authored text and requested layout":tool.tool==="adt_agent_prompt_read"?(tool.arguments&&typeof tool.arguments==="object"&&"runId" in tool.arguments?"Frozen execution Agent instructions":"Current Git Agent instructions"):tool.tool==="adt_execution_content_read"?"Selected execution content":"Selected diagnostic or tool journal records"}.</p><pre className="whitespace-pre-wrap break-words">{JSON.stringify(tool.arguments,null,2)}</pre>{tool.approval.status==="pending"&&tool.approval.canDecide===true&&<label className="flex gap-2"><input type="checkbox" checked={acknowledged[`${tool.id}:${tool.approval.id}`]===true} disabled={busy} onChange={event=>setAcknowledged(values=>({...values,[`${tool.id}:${tool.approval!.id}`]:event.target.checked}))}/>I authorise disclosure of this exact scope to the model, acknowledging that it may contain sensitive information.</label>}</div>}{data?.operator&&tool.approval.availabilityFailure&&<p role="status" className="text-sm">Approval is unavailable. {failureCauseLabel(tool.approval.availabilityFailure.cause)}.</p>}{tool.approval.status==="pending"&&(tool.approval.canDecide===true||tool.approval.canReject===true)&&<div className="flex gap-3">{tool.approval.canDecide===true&&<button type="button" disabled={busy||isSensitiveAdtTool(tool.tool)&&acknowledged[`${tool.id}:${tool.approval.id}`]!==true} onClick={()=>act({action:"approval",approvalId:tool.approval!.id,decision:"approved",...(isSensitiveAdtTool(tool.tool)?{sensitiveDisclosureAcknowledged:true}:{})})} className="adt-button adt-button-primary">Approve exact call</button>}{tool.approval.canReject===true&&<button type="button" disabled={busy} onClick={()=>act({action:"approval",approvalId:tool.approval!.id,decision:"rejected"})} className="adt-button adt-button-secondary">Reject call</button>}</div>}</div>}{tool.state==="unknown"&&<div className="mt-3"><p>{tool.codexTurnLost?"The Codex turn ended. Record the outcome of the original external invocation here.":tool.executionEnded?"The Agent execution ended. Reconcile the outcome of the original external invocation here.":"External execution may have occurred. Reconcile the outcome before this Agent can continue."}</p>{tool.admissionId&&<p>Admission: <code>{tool.admissionId}</code></p>}{data?.operator&&tool.agentState==="reconciliation"?<form className="grid gap-2" onSubmit={event=>{event.preventDefault();const values=new FormData(event.currentTarget);void act({action:"reconcile",invocationId:tool.id,admissionId:tool.admissionId,decision:String(values.get("decision")),basis:String(values.get("basis")),...(values.get("result")?{result:String(values.get("result"))}:{})})}}><label>Established outcome<select className="adt-field" name="decision"><option value="unresolved">Still unresolved</option><option value="success">Confirmed successful execution</option><option value="not_executed">{tool.codexTurnLost||tool.executionEnded?"Confirmed non-execution":"Confirmed non-execution and allow re-evaluation"}</option><option value="terminate">Terminate without asserting an outcome</option></select></label><label>Supporting evidence or explicit basis<textarea required maxLength={4000} name="basis" className="adt-field"/></label><label>Verified result (required for confirmed success)<textarea maxLength={128000} name="result" className="adt-field"/></label><p>Before confirming non-execution, verify that the previous executor is stopped and the exact action did not occur.</p><button disabled={busy} className="adt-button adt-button-primary">Record reconciliation</button></form>:<p>{tool.agentState==="cancelled"?"The Agent was cancelled without asserting the external outcome.":"An authorised operator must reconcile this invocation."}</p>}</div>}</article>)}</section>
}
