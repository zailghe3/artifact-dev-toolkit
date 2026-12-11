import assert from "node:assert/strict";
import test from "node:test";
import {agentDefinitionSchema,compileWorkflowV2ExecutionPlan,workflowDefinitionSchema} from "../lib/workflow-definitions.ts";
import {effectiveTeam,resolveAgentTeam} from "../lib/agent-team-admission.ts";
import {orchestrationTools,teamBudget} from "../lib/agent-team-execution.ts";
import {assertReadOnlyExecution} from "../lib/workflow-execution-policy.ts";
import {validateToolArguments} from "../adt-runtime/src/agent-contract.ts";

function agent(id,members,extra={}){
 return agentDefinitionSchema.parse({schemaVersion:2,id,name:id,description:"A fixture role",status:"draft",connectionKey:id,
  prompt:{source:"custom",text:"Do the admitted task."},...(members?{team:{members}}:{}),...extra});
}
const revision=definition=>({definition,fileSha:`sha-${definition.id}`});

test("Agent admission fetches only bounded authorised dependencies and freezes exact revisions",async()=>{
 const lead=agent("lead",["researcher","reviewer"]),researcher=agent("researcher",["reviewer"]),reviewer=agent("reviewer");
 const sources=new Map([researcher,reviewer,agent("unrelated")].map(item=>[item.id,revision(item)]));
 const observed=[];
 const graph=await resolveAgentTeam([revision(lead)],async id=>{observed.push(id);return structuredClone(sources.get(id))});
 assert.deepEqual(observed,["researcher","reviewer"]);
 assert.deepEqual(graph.agents.map(item=>item.fileSha),["sha-lead","sha-researcher","sha-reviewer"]);
 sources.get("researcher").definition.masterPrompt="An edit made after admission";
 assert.equal(graph.agents.find(item=>item.definition.id==="researcher").definition.masterPrompt,"Do the admitted task.");
 sources.set("reviewer",revision(agent("reviewer",["lead"])));
 await assert.rejects(resolveAgentTeam([revision(lead)],async id=>sources.get(id)),/agent_team_cycle/);
 sources.delete("reviewer");
 await assert.rejects(resolveAgentTeam([revision(lead)],async id=>sources.get(id)),/agent_team_member_missing:reviewer/);
});

test("Workflow and execution restrictions narrow discovery without conferring authority",()=>{
 const lead=agent("lead",["researcher","reviewer"],{planning:true}),researcher=agent("researcher");
 assert.deepEqual(effectiveTeam(lead,{allowlist:["researcher"],maxDepth:1},{maxDepth:3}),{
  members:["researcher"],maxDepth:1,maxDelegations:4,maxPerAgent:2,
 });
 assert.throws(()=>effectiveTeam(lead,{allowlist:["researcher"]},{allowlist:["reviewer"]}),/agent_team_expansion/);
 const reviewer=agent("reviewer");
 const run={agentSnapshots:{lead,researcher,reviewer},agentRevisions:{lead:"lead-sha",researcher:"researcher-sha",reviewer:"reviewer-sha"},
  connectionSnapshots:{lead:{adapter:"openai-agents"},researcher:{adapter:"openai-agents"},reviewer:{adapter:"openai-agents"}},
  executionOverrides:[{nodeId:"respond",delegation:{allowlist:["researcher"]}}]};
 const [delegate,plan]=orchestrationTools(run,"respond",lead);
 assert.match(delegate.description,/researcher/);
 assert.doesNotMatch(delegate.description,/reviewer/);
 assert.doesNotThrow(()=>validateToolArguments(delegate.schema,{agentId:"researcher",objective:"Check the figures"}));
 assert.throws(()=>validateToolArguments(delegate.schema,{agentId:"researcher",objective:"Check the figures",prompt:"Excess authority"}));
 assert.doesNotThrow(()=>validateToolArguments(plan.schema,{items:[{id:"one",title:"Plan item",status:"pending"}]}));
 const budget=teamBudget(lead,{totalTokens:100,activeMs:4000,modelTurns:8},true);
 assert.equal(budget.personal.totalTokens,50);
 assert.equal(budget.personal.activeMs,2000);
 assert.equal(budget.personal.modelTurns,4);
});

test("Read-only policy rejects a specialist carrying a prohibited provider even when the graph has only the lead",()=>{
 const lead=agent("lead",["builder"]),builder=agent("builder");
 const workflow=workflowDefinitionSchema.parse({schemaVersion:2,id:"readonly",name:"Read only",description:"",status:"draft",
  nodes:[{id:"respond",blockType:"agent",blockVersion:1,config:{agentId:"lead"}}],edges:[],limits:{maxStepExecutions:1}});
 const plan=compileWorkflowV2ExecutionPlan(workflow,[lead,builder]);
 assert.throws(()=>assertReadOnlyExecution(plan,[lead,builder],[
  {key:"lead",adapter:"openai-agents",defaultModel:"gpt-4.1",enabled:true},
  {key:"builder",adapter:"codex-runner",enabled:true},
 ]),/execution_read_only_provider/);
});
