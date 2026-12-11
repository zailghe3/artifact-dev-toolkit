import { z } from "zod";
import { planItemSchema } from "../adt-runtime/src/agent-team-contract";

const identity=z.string().min(1).max(256);
export const orchestrationActivitySchema=z.object({
  teams:z.array(z.object({nodeId:identity,name:z.string(),members:z.array(z.object({id:identity,name:z.string()})).max(8)})),
  delegations:z.array(z.object({id:identity,nodeId:identity,parentNodeId:identity,parentActivationId:identity,
    generation:z.number(),parentIteration:z.number(),parentAttempt:z.number(),name:z.string(),revision:z.string(),
    objective:z.string(),status:z.string(),message:z.string().optional(),
    outcome:z.object({status:z.string(),output:z.string().optional(),message:z.string().optional(),
      deliverables:z.array(z.object({id:identity,versionId:identity,filename:z.string()})).optional()}).optional()})).max(24),
  plans:z.array(z.object({id:identity,nodeId:identity,activationId:identity,name:z.string(),generation:z.number(),
    iteration:z.number(),attempt:z.number(),revision:z.number(),source:z.string(),status:z.string(),
    items:z.array(planItemSchema).max(16)})).max(128),
});
type Activity=z.infer<typeof orchestrationActivitySchema>;
const stateLabel = (state:string) => ({
  pending:"Pending",starting:"In progress",waiting_provider:"In progress",waiting:"Waiting for approval or reconciliation",
  succeeded:"Completed",failed:"Failed",cancelled:"Cancelled",in_progress:"In progress",
  completed:"Reported complete",blocked:"Blocked",
})[state]??state;

export function AgentOrchestrationActivity({activity}:{activity:Activity}){
  const roots = new Map(activity.teams.map(team=>[team.nodeId,{name:team.name,members:team.members}]));
  for(const plan of activity.plans)if(!roots.has(plan.nodeId)&&!activity.delegations.some(row=>row.id===plan.nodeId))
    roots.set(plan.nodeId,{name:plan.name,members:[]});
  if(!roots.size)return null;
  function plans(nodeId:string, activationId?:string, generation?:number, attempt?:number){
    return activity.plans.filter(plan=>plan.nodeId===nodeId&&(!activationId||
      plan.activationId===activationId&&plan.generation===generation&&plan.attempt===attempt)).map(plan=><details className="border-s ps-3" key={plan.id}>
      <summary className="cursor-pointer">Agent-reported plan · revision {plan.revision}</summary>
      <p className="text-sm">Visit {plan.iteration} · Attempt {plan.attempt} · {stateLabel(plan.status)}</p>
      <ul className="list-disc ps-5">{plan.items.map(item=><li key={item.id}>{item.title} · {stateLabel(item.status)}</li>)}</ul>
    </details>);
  }
  function children(nodeId:string,depth=0,activationId?:string,generation?:number,attempt?:number){
    if(depth===3)return null;
    return activity.delegations.filter(child=>child.parentNodeId===nodeId&&(!activationId||
      child.parentActivationId===activationId&&child.generation===generation&&child.parentAttempt===attempt)).map(child=><details className="border-s ps-3" key={child.id}>
      <summary className="cursor-pointer">{child.name} · {stateLabel(child.status)}</summary>
      <p>{child.objective}</p>
      <p className="text-sm">Parent visit {child.parentIteration} · Attempt {child.parentAttempt} · Run generation {child.generation}</p>
      <p className="text-sm break-all">Delegation {child.id} · Revision {child.revision}</p>
      {child.outcome?.status==="uncertain"&&<p>Provider outcome uncertain</p>}
      {(child.outcome?.message??child.message)&&<p>{child.outcome?.message??child.message}</p>}
      {child.outcome?.output&&<pre className="whitespace-pre-wrap wrap-anywhere">{child.outcome.output}</pre>}
      {child.outcome?.deliverables?.length?<ul>{child.outcome.deliverables.map(file=><li key={file.versionId}>{file.filename}</li>)}</ul>:null}
      {plans(child.id)}{children(child.id,depth+1)}
    </details>);
  }
  function visits(nodeId:string){
    const byAttempt=new Map<string,{activationId:string;generation:number;iteration:number;attempt:number}>();
    for(const plan of activity.plans.filter(plan=>plan.nodeId===nodeId))
      byAttempt.set(`${plan.generation}:${plan.activationId}:${plan.attempt}`,plan);
    for(const child of activity.delegations.filter(child=>child.parentNodeId===nodeId)){
      const {parentActivationId:activationId,generation,parentIteration:iteration,parentAttempt:attempt}=child;
      byAttempt.set(`${generation}:${activationId}:${attempt}`,{activationId,generation,iteration,attempt});
    }
    return [...byAttempt.entries()].sort(([,left],[,right])=>left.generation-right.generation||
      left.iteration-right.iteration||left.attempt-right.attempt).map(([key,visit])=>
      <details className="border-s ps-3" key={key}>
        <summary className="cursor-pointer">Visit {visit.iteration} · Attempt {visit.attempt} · Generation {visit.generation}</summary>
        {plans(nodeId,visit.activationId,visit.generation,visit.attempt)}
        {children(nodeId,0,visit.activationId,visit.generation,visit.attempt)}
      </details>);
  }
  return <details className="space-y-2 rounded border p-3">
    <summary className="cursor-pointer font-semibold">Agent plans and delegation</summary>
    {[...roots].map(([nodeId,root])=><section key={nodeId} className="grid gap-2">
      <h3 className="font-semibold">{root.name} · {nodeId}</h3>
      {root.members.length>0&&<p className="text-sm">Available specialists · {root.members.map(member=>member.name).join(", ")}</p>}
      {visits(nodeId)}
    </section>)}
  </details>;
}
