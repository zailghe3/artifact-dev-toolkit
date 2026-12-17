import { safeFieldIssue } from "./workflow-diagnostics.ts";
import { effectiveTeam } from "./agent-team-admission.ts";
import { agentTeamSchema, delegationRestrictionsSchema } from "../adt-runtime/src/agent-team-contract.ts";
import { SKILL_TOOL, skillGrantsSchema, skillRestrictionsSchema } from "../adt-runtime/src/skill-contract.ts";
import { SkillError } from "./skill-package.ts";
import { assertInitialSkillPolicy, blockSkillToolRestrictions, effectiveSkillGrants } from "./skill-admission.ts";
import { conditionV2ConfigSchema, type ConditionV2Config } from "../adt-runtime/src/workflow-condition.ts";
import { isProposalBlock, proposalKinds, proposalPlanNodes } from "../adt-runtime/src/advisor-proposal-contract.ts";
import { executionOverrideEligibilitySchema, responseVisibilitySchema } from "../adt-runtime/src/conversation-execution-contract.ts";
import { interactionPlanNodes, isHumanInteractionBlock, humanDecisionConfigSchema, approvalV2ConfigSchema } from "../adt-runtime/src/workflow-interaction-contract.ts";
import {executionPolicySchema,knowledgeProposalBlockConfigSchema,workflowExecutionPolicySchema} from "../adt-runtime/src/conversation-contract.ts";
import {executionLimitsSchema,blockToolsSchema,grantKey,isAgentToolAllowed} from "../adt-runtime/src/agent-contract.ts";
import { z } from "zod";
import {NATIVE_ADT_TOOLS} from "./adt-data-contract.ts";
import { validateAdapterOptions } from "./workflow-adapter.ts";
import {agentBlockV5ConfigSchema,selectOutputConfigSchema,workflowBlockRegistry} from "./workflow-block-registry.ts";
import {supportsAgentSkills,usesJournaledAgentProgression,validateProviderModelCompatibility} from "./provider-connection-types.ts";

export const DEFINITION_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_WORKFLOW_STEPS = 32;
export const MAX_STEP_EXECUTIONS = 128;
export const WORKFLOW_RUN_INPUT_MAX_LENGTH = 65536;

const id = z.string().regex(DEFINITION_ID).max(80);
const credentialKey = /(?:credential|password|secret|token|api.?key|private.?key)/i;

export const AGENT_MASTER_PROMPT_MAX_LENGTH=65536;
export const agentToolSchema=z.union([z.enum(["artifact_search",...NATIVE_ADT_TOOLS]),z.object({type:z.literal("builtin"),name:z.enum(["artifact_search",...NATIVE_ADT_TOOLS])}).strict(),z.object({type:z.literal("mcp"),serverId:id,toolName:z.string().trim().min(1).max(128)}).strict()]);
const agentBase={id,name:z.string().trim().min(1).max(120),description:z.string().max(2000),status:z.literal("draft"),connectionKey:id,executionPolicy:executionPolicySchema.optional(),securityProfileId:id.optional(),tools:z.array(agentToolSchema).max(129).superRefine((tools,ctx)=>{const keys=tools.map(tool=>typeof tool==="string"?tool:tool.type==="builtin"?tool.name:`mcp:${tool.serverId}:${tool.toolName}`);if(new Set(keys).size!==keys.length)ctx.addIssue({code:"custom",message:"Tool grants must be unique."})}).optional(),toolApproval:z.enum(["risk_based","approval"]).optional(),executionLimits:executionLimitsSchema.partial().optional(),adapterOptions:z.unknown().optional()};
const {securityProfileId:_securityProfileId,executionPolicy:_executionPolicy,...historicalAgentBase}=agentBase;void _securityProfileId;void _executionPolicy;
export const historicalAgentDefinitionV1Schema=z.object({schemaVersion:z.literal(1),...historicalAgentBase,masterPrompt:z.string().min(1).max(AGENT_MASTER_PROMPT_MAX_LENGTH)}).strict();
const agentV2Schema=z.object({schemaVersion:z.literal(2),...agentBase,team:agentTeamSchema.optional(),planning:z.boolean().optional(),skills:skillGrantsSchema.optional(),prompt:z.discriminatedUnion("source",[
  z.object({source:z.literal("custom"),text:z.string().min(1).max(AGENT_MASTER_PROMPT_MAX_LENGTH)}).strict(),
  z.object({source:z.literal("artifact"),artifactId:id}).strict(),
])}).strict();
export const persistedAgentDefinitionSchema=agentV2Schema.superRefine((value, context) => {
  const visit = (item: unknown, path: PropertyKey[] = []) => {
    if (!item || typeof item !== "object") return;
    for (const [key, child] of Object.entries(item as Record<string, unknown>)) {
      if (key!=="maxOutputTokens"&&credentialKey.test(key)) context.addIssue({ code: "custom", message: "Credential-like fields are not permitted.", path: [...path, key] as (string | number)[] });
      visit(child, [...path, key]);
    }
  };
  visit(value.adapterOptions, ["adapterOptions"]);
  if (value.team?.members.includes(value.id)) context.addIssue({code:"custom",path:["team","members"],message:"An Agent cannot delegate to itself."});
});
export type PersistedAgentDefinition=z.infer<typeof persistedAgentDefinitionSchema>;
export const hydrateAgentDefinition=(value:PersistedAgentDefinition)=>({...value,masterPrompt:value.prompt.source==="custom"?value.prompt.text:""});
export const agentDefinitionSchema=persistedAgentDefinitionSchema.transform(hydrateAgentDefinition);

export const historicalWorkflowStepSchema = z.object({
  id, name: z.string().trim().min(1).max(120), agentId: id,
  input: z.discriminatedUnion("source", [z.object({ source: z.literal("run_input") }).strict(), z.object({ source: z.literal("previous_step") }).strict()]),
  onSuccess: z.discriminatedUnion("type", [z.object({ type: z.literal("next") }).strict(), z.object({ type: z.literal("complete") }).strict()]),
  onFailure: z.object({ type: z.literal("fail") }).strict(),
}).strict();

export const historicalWorkflowDefinitionV1Schema = z.object({
  schemaVersion: z.literal(1), id, name: z.string().trim().min(1).max(120), description: z.string().max(2000), status: z.literal("draft"),
  steps: z.array(historicalWorkflowStepSchema).min(1).max(MAX_WORKFLOW_STEPS),
  result: z.object({ source: z.literal("step_output"), stepId: id }).strict(),
  limits: z.object({ maxStepExecutions: z.number().int().min(1).max(MAX_STEP_EXECUTIONS) }).strict(),
}).strict().superRefine((workflow, context) => {
  const ids = new Set<string>();
  workflow.steps.forEach((step, index) => {
    if (ids.has(step.id)) context.addIssue({ code: "custom", message: "Step IDs must be unique.", path: ["steps", index, "id"] });
    ids.add(step.id);
    const expectedInput = index === 0 ? "run_input" : "previous_step";
    const expectedSuccess = index === workflow.steps.length - 1 ? "complete" : "next";
    if (step.input.source !== expectedInput) context.addIssue({ code: "custom", message: `Step ${index + 1} must use ${expectedInput}.`, path: ["steps", index, "input"] });
    if (step.onSuccess.type !== expectedSuccess) context.addIssue({ code: "custom", message: `Step ${index + 1} must ${expectedSuccess}.`, path: ["steps", index, "onSuccess"] });
  });
  if (!ids.has(workflow.result.stepId)) context.addIssue({ code: "custom", message: "Result step does not exist.", path: ["result", "stepId"] });
  if (workflow.result.stepId !== workflow.steps.at(-1)?.id) context.addIssue({ code: "custom", message: "Result must use the final step.", path: ["result", "stepId"] });
  if (workflow.limits.maxStepExecutions < workflow.steps.length) context.addIssue({ code: "custom", message: "Execution limit is lower than the step count.", path: ["limits", "maxStepExecutions"] });
});

const workflowNodeSchema=z.object({id,blockType:z.string().trim().min(1).max(80),blockVersion:z.number().int().positive(),config:z.unknown()}).strict();
const workflowEdgeSchema=z.object({id,source:id,sourcePort:id.optional(),target:id,targetPort:id.optional()}).strict();

const executionTerminals=new Set(["agent","publish-github-pr","knowledge-proposal","display-output",...proposalKinds]);

function exclusivePorts(node: { blockType: string; blockVersion: number; config: unknown } | undefined) {
 if (node?.blockType === "condition") return node.blockVersion === 2 && (node.config as ConditionV2Config)?.errorRoute ? ["true", "false", "error"] : ["true", "false"];
 if (node?.blockType === "approval" && node.blockVersion === 2) {
  const parsed = approvalV2ConfigSchema.safeParse(node.config);
  return parsed.success ? workflowBlockRegistry.ports(node.blockType, node.blockVersion, "outputs", parsed.data).map(port => port.id) : [];
 }
 if (node?.blockType === "human-decision" && node.blockVersion === 1) {
  const parsed = humanDecisionConfigSchema.safeParse(node.config);
  if (parsed.success && parsed.data.source === "static" && parsed.data.routing === "branches") return parsed.data.options.map(option => option.id);
 }
 return [];
}

function validateGraphTopology(workflow:{nodes:Array<{id:string;blockType:string;blockVersion:number;config:unknown}>;edges:Array<{id:string;source:string;sourcePort?:string;target:string;targetPort?:string}>},context:z.RefinementCtx){
 const report=({code,referencedNodeId,suggestion,...issue}:{code:string;message:string;path:(string|number)[];referencedNodeId?:string;suggestion?:string})=>{
  const [section,index]=issue.path;
  const identity=typeof index!=="number"?{}:section==="nodes"?{nodeId:workflow.nodes[index].id}:{edgeId:workflow.edges[index].id};
  context.addIssue({...issue,code:"custom",params:{safeTopology:true,diagnosticCode:code,...identity,referencedNodeId,suggestion}});
 };
 const byId=new Map(workflow.nodes.map(node=>[node.id,node])),incoming=new Map(workflow.nodes.map(node=>[node.id,[] as typeof workflow.edges])),outgoing=new Map(workflow.nodes.map(node=>[node.id,[] as typeof workflow.edges])),semantic=new Set<string>();
 workflow.edges.forEach((edge,index)=>{
  const source=byId.get(edge.source),target=byId.get(edge.target);
  if(!source||!target){
   const field=!source?"source":"target";
   report({code:"workflow_edge_endpoint",message:"Connect the edge to an existing block.",path:["edges",index,field],referencedNodeId:edge[field]});
   return;
  }
  let sourcePort:string,targetPort:string;
  try{sourcePort=workflowBlockRegistry.port(source.blockType,source.blockVersion,"outputs",edge.sourcePort,source.config)}
  catch{report({code:"workflow_source_port",message:"Choose a valid output port.",path:["edges",index,"sourcePort"]});return}
  try{targetPort=workflowBlockRegistry.port(target.blockType,target.blockVersion,"inputs",edge.targetPort,target.config)}
  catch{report({code:"workflow_target_port",message:"Choose a valid input port.",path:["edges",index,"targetPort"]});return}
  const key=`${edge.source}:${sourcePort}->${edge.target}:${targetPort}`;
  if(semantic.has(key)){report({code:"workflow_duplicate_edge",message:"Duplicate semantic edges are not permitted.",path:["edges",index]});return}
  semantic.add(key);
  incoming.get(edge.target)!.push({...edge,sourcePort,targetPort});
  outgoing.get(edge.source)!.push({...edge,sourcePort,targetPort});
 });
 // Missing edges would manufacture false entry, terminal and reachability errors.
 if(semantic.size!==workflow.edges.length)return;
 const roots=[...incoming].filter(([,edges])=>edges.length===0).map(([key])=>key),cycleRoots=workflow.edges.filter(edge=>exclusivePorts(byId.get(edge.source)).length>1&&(()=>{const seen=new Set<string>();const reaches=(id:string):boolean=>{if(id===edge.source)return true;if(seen.has(id))return false;seen.add(id);return(outgoing.get(id)??[]).some(next=>reaches(next.target))};return reaches(edge.target)})()).map(edge=>edge.target),entries=roots.length?roots:[...new Set(cycleRoots)],terminals=[...outgoing].filter(([,edges])=>edges.length===0).map(([key])=>key);if(entries.length!==1)report({code:"workflow_entry",message:"Workflow must have exactly one graph entry.",path:["edges"]});if(terminals.length!==1)report({code:"workflow_terminal",message:"Workflow must have exactly one successful terminal.",path:["edges"]});
 for(const [nodeId,node] of byId){const ins=incoming.get(nodeId)!,outs=outgoing.get(nodeId)!;if(node.blockType==="condition"){if(ins.length!==1)report({code:"workflow_condition_input",message:"Condition must have exactly one input.",path:["nodes",workflow.nodes.indexOf(node)]});const ports=outs.map(edge=>edge.sourcePort);const expected=exclusivePorts(node);if(outs.length!==expected.length||expected.some(port=>ports.filter(value=>value===port).length!==1))report({code:"workflow_condition_routes",message:"Condition must have exactly one true route and one false route, plus one error route if enabled.",path:["nodes",workflow.nodes.indexOf(node)]});if(node.blockVersion===2&&(node.config as ConditionV2Config)?.inputSource==="join"&&byId.get(ins[0]?.source)?.blockType!=="join")report({code:"workflow_condition_join",message:"Join input requires an immediately preceding Join block.",path:["nodes",workflow.nodes.indexOf(node),"config","inputSource"]});}else if(node.blockType==="join"){if(ins.length<2)report({code:"workflow_join_inputs",message:"Join must have at least two incoming branches.",path:["nodes",workflow.nodes.indexOf(node)]});if(outs.length!==1)report({code:"workflow_join_output",message:"Join must have exactly one outgoing route.",path:["nodes",workflow.nodes.indexOf(node)]});const predecessors=ins.map(edge=>edge.source),origins=predecessors.map(source=>{const sourceIncoming=incoming.get(source)??[];return sourceIncoming.length===1?sourceIncoming[0].source:undefined}),origin=origins[0],structured=Boolean(origin&&origins.every(value=>value===origin)&&exclusivePorts(byId.get(origin)).length===0&&(outgoing.get(origin)??[]).length===predecessors.length&&predecessors.every(source=>(outgoing.get(source)??[]).length===1&&(outgoing.get(source)??[])[0].target===nodeId));if(!structured)report({code:"workflow_join_shape",message:"Join must close one direct structured parallel fan-out.",path:["nodes",workflow.nodes.indexOf(node)]});}else if(ins.length>1){const controlledCycleMerge=ins.some(incomingEdge=>{const seen=new Set<string>();const reaches=(current:string,hasCondition:boolean):boolean=>{if(current===incomingEdge.source)return hasCondition||exclusivePorts(byId.get(current)).length>1;if(seen.has(current))return false;seen.add(current);return(outgoing.get(current)??[]).some(next=>reaches(next.target,hasCondition||exclusivePorts(byId.get(current)).length>1))};return reaches(nodeId,false)});const exclusive=[...byId.values()].some(candidate=>{
   if(exclusivePorts(candidate).length<2)return false;
   const branchCoverage=(outgoing.get(candidate.id)??[]).map(route=>{
    const found=new Set<typeof route>(),seen=new Set<string>();
    const visit=(edge:typeof route)=>{
     if(edge.target===nodeId){found.add(edge);return}
     if(seen.has(edge.target))return;
     seen.add(edge.target);
     for(const next of outgoing.get(edge.target)??[])visit(next);
    };
    visit(route);
    return found;
   }).filter(edges=>edges.size);
   return branchCoverage.length>1 && ins.every(edge=>branchCoverage.some(branch=>
    [...branch].some(item=>item.source===edge.source&&item.sourcePort===edge.sourcePort&&item.targetPort===edge.targetPort)));
  });if(!exclusive&&!controlledCycleMerge)report({code:"workflow_parallel_merge",message:"Only Join may receive multiple parallel edges.",path:["nodes",workflow.nodes.indexOf(node)]});}
  if(node.blockType!=="condition"){
   for(const port of exclusivePorts(node)){
    const count=outs.filter(edge=>edge.sourcePort===port).length,canEnd=node.blockType==="approval"&&port==="reject";
    if(count!==1&&!(canEnd&&count===0))report({code:"workflow_human_route",
      message:canEnd?"Connect at most one rejection route.":`Connect exactly one route for "${port}".`,
      path:["nodes",workflow.nodes.indexOf(node)]});
   }
  }
  if(!exclusivePorts(node).length&&outs.length>3)report({code:"workflow_fan_out_limit",message:"Fan-out exceeds the supported concurrency bound.",path:["nodes",workflow.nodes.indexOf(node)]});if(!exclusivePorts(node).length&&outs.length>1){const joinsFor=(start:string)=>{const found=new Set<string>(),seen=new Set<string>();const visit=(id:string)=>{if(seen.has(id))return;seen.add(id);if(byId.get(id)?.blockType==="join"){found.add(id);return}for(const edge of outgoing.get(id)??[])visit(edge.target)};visit(start);return found};const sets=outs.map(edge=>joinsFor(edge.target)),common=[...(sets[0]??[])].filter(join=>sets.every(set=>set.has(join)));if(!common.length)report({code:"workflow_join_required",message:"Fan-out branches must reconverge at an explicit Join.",path:["nodes",workflow.nodes.indexOf(node)]});else{const join=common[0],seen=new Set<string>();
   const findInteraction=(start:string):string|undefined=>{
    if(start===join||seen.has(start))return;
    seen.add(start);
    const block=byId.get(start);
    if(block&&isHumanInteractionBlock(block.blockType))return block.blockType==="approval"?"Approval":"Human interaction";
    for(const edge of outgoing.get(start)??[]){
     const found=findInteraction(edge.target);
     if(found)return found;
    }
   };
   const interaction=outs.map(edge=>findInteraction(edge.target)).find(Boolean);
   if(interaction)report({code:"workflow_parallel_interaction",message:interaction+" is not supported inside a structured parallel fan-out.",path:["nodes",workflow.nodes.indexOf(node)]});}}}
 for(const node of workflow.nodes)if((node.blockType==="knowledge-proposal"||isProposalBlock(node.blockType))&&(incoming.get(node.id)??[]).length!==1)report({code:"workflow_proposal_input",message:"A proposal block must receive text from one preceding block.",path:["nodes",workflow.nodes.indexOf(node)]});
 for(const node of workflow.nodes)if(node.blockType==="publish-github-pr"){const source=(node.config as {sourceNodeId?:string}).sourceNodeId,ins=incoming.get(node.id)??[];if(!source||byId.get(source)?.blockType!=="agent"||ins.length!==1||ins[0]?.source!==source)report({code:"workflow_publication_source",referencedNodeId:source,message:"Publish GitHub PR must directly follow its configured Codex Agent source.",path:["nodes",workflow.nodes.indexOf(node)]});}
 const canReach=(source:string,target:string)=>{const seen=new Set<string>();const visit=(current:string):boolean=>current===target?true:seen.has(current)?false:(seen.add(current),(outgoing.get(current)??[]).some(edge=>visit(edge.target)));return visit(source)};
 for(const [index,node] of workflow.nodes.entries()){
  const config=node.config as {context?:{includeNodeOutputs?:string[]};includeNodeOutputs?:string[];sourceNodeId?:string}|undefined;
  const selected=node.blockType==="agent"?config?.context?.includeNodeOutputs:node.blockType==="condition"&&node.blockVersion===2?
    config?.includeNodeOutputs:node.blockType==="select-output"?[config?.sourceNodeId]:undefined;
  for(const [position,sourceId] of (Array.isArray(selected)?selected:[]).entries()){
   const source=sourceId?byId.get(sourceId):undefined;
   const publishes=(source?.config as {context?:{publishOutput?:boolean}}|undefined)?.context?.publishOutput===true;
   const isPriorVisit=sourceId===node.id&&node.blockType==="agent"&&node.blockVersion===5&&
    (outgoing.get(node.id)??[]).some(edge=>canReach(edge.target,node.id));
   const field=node.blockType==="select-output"?["sourceNodeId"]:
    [...(node.blockType==="agent"?["context"]:[]),"includeNodeOutputs",position];
   const location={path:["nodes",index,"config",...field],referencedNodeId:sourceId};
   if(!sourceId||sourceId===node.id&&!isPriorVisit||source?.blockType!=="agent"||!canReach(sourceId,node.id))
    report({...location,code:"workflow_context_source",message:"Select an Agent block that can execute before this block."});
   else if(source.blockVersion<2||!publishes)
    report({...location,code:"workflow_context_source_not_publishing",message:"The referenced Agent does not publish its output.",
     suggestion:"Use Agent block version 2 or later on the source and set context.publishOutput to true."});
  }
 }
 const conversationNodes=workflow.nodes.filter(node=>node.blockType==="agent"&&node.blockVersion>=3&&(node.config as {conversation?:unknown}).conversation);const parent=new Map(conversationNodes.map(node=>[node.id,(node.config as {conversation:{sourceNodeId:string}}).conversation.sourceNodeId]));
 for(const node of conversationNodes){const sourceId=parent.get(node.id)!,source=byId.get(sourceId);if(sourceId===node.id||!source||source.blockType!=="agent"||!canReach(sourceId,node.id))report({code:"workflow_conversation_source",referencedNodeId:sourceId,message:"Conversation source must reference an earlier Agent block.",path:["nodes",workflow.nodes.indexOf(node),"config","conversation","sourceNodeId"]});const seen=new Set([node.id]);let cursor:string|undefined=sourceId;while(cursor&&parent.has(cursor)){if(seen.has(cursor)){report({code:"workflow_conversation_cycle",message:"Conversation references must not contain a cycle.",path:["nodes",workflow.nodes.indexOf(node),"config","conversation"]});break}seen.add(cursor);cursor=parent.get(cursor)}}
 const conversationRoot=(nodeId:string)=>{const seen=new Set<string>();let value=nodeId;while(parent.has(value)&&!seen.has(value)){seen.add(value);value=parent.get(value)!}return value};for(let i=0;i<conversationNodes.length;i++)for(let j=i+1;j<conversationNodes.length;j++){const a=conversationNodes[i].id,b=conversationNodes[j].id;if(conversationRoot(a)===conversationRoot(b)&&!canReach(a,b)&&!canReach(b,a))report({code:"workflow_conversation_order",message:"Conversation continuations in one lineage must be structurally ordered.",path:["nodes",workflow.nodes.indexOf(conversationNodes[j]),"config","conversation"]});}
 if(terminals.length===1){const terminalType=byId.get(terminals[0])?.blockType;if(terminalType!=="subworkflow"&&!executionTerminals.has(terminalType??""))report({code:"workflow_terminal_type",message:"The successful terminal must be an Agent, reusable Workflow, Publish GitHub PR, proposal, or Display Output block.",path:["nodes"]});}
 if(entries.length===1){const reachable=new Set<string>();const visit=(nodeId:string)=>{if(reachable.has(nodeId))return;reachable.add(nodeId);for(const edge of outgoing.get(nodeId)??[])visit(edge.target)};visit(entries[0]);if(reachable.size!==workflow.nodes.length)report({code:"workflow_unreachable",message:"All nodes must be reachable from the graph entry.",path:["edges"]});}
 if(terminals.length===1){const leads=new Set<string>();const reverse=(nodeId:string)=>{if(leads.has(nodeId))return;leads.add(nodeId);for(const edge of incoming.get(nodeId)??[])reverse(edge.source)};reverse(terminals[0]);if(leads.size!==workflow.nodes.length)report({code:"workflow_no_terminal_path",message:"All nodes must structurally lead to the terminal.",path:["edges"]});}
 // Each cyclic region needs a routing block with a structural exit.
 let index=0;const indexes=new Map<string,number>(),low=new Map<string,number>(),stack:string[]=[],onStack=new Set<string>();const components:string[][]=[];const strong=(id:string)=>{indexes.set(id,index);low.set(id,index++);stack.push(id);onStack.add(id);for(const edge of outgoing.get(id)??[]){if(!indexes.has(edge.target)){strong(edge.target);low.set(id,Math.min(low.get(id)!,low.get(edge.target)!))}else if(onStack.has(edge.target))low.set(id,Math.min(low.get(id)!,indexes.get(edge.target)!))}if(low.get(id)===indexes.get(id)){const component:string[]=[];let value:string;do{value=stack.pop()!;onStack.delete(value);component.push(value)}while(value!==id);components.push(component)}};for(const id of byId.keys())if(!indexes.has(id))strong(id);for(const component of components){const cyclic=component.length>1||(outgoing.get(component[0])??[]).some(edge=>edge.target===component[0]);if(!cyclic)continue;const ids=new Set(component),hasCondition=component.some(id=>exclusivePorts(byId.get(id)).length>1),hasExit=component.some(id=>exclusivePorts(byId.get(id)).length>1&&(outgoing.get(id)??[]).some(edge=>!ids.has(edge.target)));if(!hasCondition)report({code:"workflow_cycle_control",message:"Every cycle must contain a Condition or human-controlled branch.",path:["edges"]});if(!hasExit)report({code:"workflow_cycle_exit",message:"Every cyclic region must have a structural exit.",path:["edges"]});}
}

export const workflowDefinitionV2Schema=z.object({schemaVersion:z.literal(2),id,name:z.string().trim().min(1).max(120),description:z.string().max(2000),status:z.literal("draft"),executionPolicy:workflowExecutionPolicySchema.optional(),knowledgeQuery:z.string().trim().min(1).max(120).optional(),runInputTemplate:z.string().max(WORKFLOW_RUN_INPUT_MAX_LENGTH).optional(),exposableAsBlock:z.boolean().optional(),nodes:z.array(workflowNodeSchema).min(1).max(MAX_WORKFLOW_STEPS),edges:z.array(workflowEdgeSchema).max(MAX_STEP_EXECUTIONS),limits:z.object({maxStepExecutions:z.number().int().min(1).max(MAX_STEP_EXECUTIONS)}).strict()}).strict().superRefine((workflow,context)=>{
 if(workflow.nodes.length>MAX_WORKFLOW_STEPS||workflow.edges.length>MAX_STEP_EXECUTIONS)return;
 const nodeIds=new Set<string>(),edgeIds=new Set<string>();
 let valid=true;
 workflow.nodes.forEach((node,index)=>{
  const invalid=(diagnosticCode:string,message:string,...field:PropertyKey[])=>{
   valid=false;
   context.addIssue({code:"custom",message,path:["nodes",index,...field],params:{diagnosticCode,nodeId:node.id}});
  };
  if(nodeIds.has(node.id))invalid("workflow_duplicate_node_id","Node IDs must be unique.","id");
  nodeIds.add(node.id);
  let block;
  try{block=workflowBlockRegistry.resolve(node.blockType,node.blockVersion)}
  catch{
   if(workflowBlockRegistry.hasType(node.blockType))invalid("unsupported_block_version","Choose a registered version for this block.","blockVersion");
   else invalid("unknown_block_type","Choose a block type from the registry.","blockType");
   return;
  }
  const result=block.configSchema.safeParse(node.config);
  if(!result.success)for(const issue of result.error.issues)
   invalid("workflow_config_"+issue.code,safeFieldIssue(issue),"config",...issue.path);
 });
 workflow.edges.forEach((edge,index)=>{
  if(edgeIds.has(edge.id)){
   valid=false;
   context.addIssue({code:"custom",message:"Edge IDs must be unique.",path:["edges",index,"id"],params:{diagnosticCode:"workflow_duplicate_edge_id",edgeId:edge.id}});
  }
  edgeIds.add(edge.id);
 });
 if(valid)validateGraphTopology(workflow,context);
});
export const workflowDefinitionSchema=workflowDefinitionV2Schema;

export type AgentPrompt=z.infer<typeof agentV2Schema>["prompt"];
export type AgentDefinitionV1 = z.infer<typeof agentDefinitionSchema>;
export type WorkflowDefinitionV1 = z.infer<typeof historicalWorkflowDefinitionV1Schema>;
export type WorkflowDefinitionV2 = z.infer<typeof workflowDefinitionV2Schema>;
export type WorkflowDefinition = z.infer<typeof workflowDefinitionSchema>;
const revision=z.string().min(1).max(100);
const invocationSegmentSchema=z.object({workflowId:id,workflowName:z.string().trim().min(1).max(120),invocationNodeId:id}).strict();
const compositeNodeProvenanceSchema=z.object({executionNodeId:id,rootNodeId:id,workflowId:id,workflowName:z.string().trim().min(1).max(120),semanticNodeId:id,invocationPath:z.array(invocationSegmentSchema).max(8),displayPath:z.string().min(1).max(2000)}).strict();
const compositeDependencySchema=z.object({workflowId:id,revision,definition:workflowDefinitionV2Schema,dependencyWorkflowIds:z.array(id).max(MAX_WORKFLOW_STEPS)}).strict();
export const workflowCompositionSnapshotSchema=z.object({snapshotVersion:z.literal(1),dependencies:z.array(compositeDependencySchema).max(MAX_WORKFLOW_STEPS),nodes:z.array(compositeNodeProvenanceSchema).min(1).max(MAX_WORKFLOW_STEPS)}).strict().superRefine((value,context)=>{if(new Set(value.dependencies.map(item=>item.workflowId)).size!==value.dependencies.length)context.addIssue({code:"custom",message:"Composite dependency IDs must be unique.",path:["dependencies"]});if(new Set(value.nodes.map(item=>item.executionNodeId)).size!==value.nodes.length)context.addIssue({code:"custom",message:"Composite execution node IDs must be unique.",path:["nodes"]});});
export type WorkflowCompositionSnapshot=z.infer<typeof workflowCompositionSnapshotSchema>;
export type VersionedWorkflowDefinition={definition:WorkflowDefinition;fileSha:string};
export const historicalWorkflowV2ExecutionPlanSchema=z.object({nodes:z.array(z.object({id,agentId:id}).strict()).min(1).max(MAX_WORKFLOW_STEPS),edges:z.array(z.object({source:id,target:id}).strict()).max(MAX_WORKFLOW_STEPS-1),entryNodeId:id,terminalNodeId:id,maxStepExecutions:z.number().int().min(1).max(MAX_STEP_EXECUTIONS)}).strict();
const genericPlanNode=z.union([
 ...interactionPlanNodes(id),
 ...proposalPlanNodes(id),
 z.object({id,blockType:z.literal("agent"),blockVersion:z.literal(5),config:agentBlockV5ConfigSchema}).strict(),
 z.object({id,blockType:z.literal("condition"),blockVersion:z.literal(2),config:conditionV2ConfigSchema}).strict(),
 z.object({id,blockType:z.literal("select-output"),blockVersion:z.literal(1),config:selectOutputConfigSchema}).strict(),
 z.object({id,blockType:z.literal("agent"),blockVersion:z.literal(4),config:z.object({agentId:id,context:z.object({publishOutput:z.boolean(),includeRunInput:z.boolean(),includeFiles:z.boolean().optional(),includeNodeOutputs:z.array(id).max(16)}).strict().optional(),conversation:z.object({sourceNodeId:id}).strict().optional(),toolRestrictions:blockToolsSchema.optional(),skillRestrictions:skillRestrictionsSchema.optional(),delegationRestrictions:delegationRestrictionsSchema.optional(),responseVisibility:responseVisibilitySchema.optional(),executionOverrides:executionOverrideEligibilitySchema.optional()}).strict()}).strict(),
 z.object({id,blockType:z.literal("agent"),blockVersion:z.literal(1),config:z.object({agentId:id}).strict()}).strict(),
 z.object({id,blockType:z.literal("agent"),blockVersion:z.literal(2),config:z.object({agentId:id,context:z.object({publishOutput:z.boolean(),includeRunInput:z.boolean(),includeFiles:z.boolean().optional(),includeNodeOutputs:z.array(id).max(16)}).strict().optional()}).strict()}).strict(),
 z.object({id,blockType:z.literal("agent"),blockVersion:z.literal(3),config:z.object({agentId:id,context:z.object({publishOutput:z.boolean(),includeRunInput:z.boolean(),includeFiles:z.boolean().optional(),includeNodeOutputs:z.array(id).max(16)}).strict().optional(),conversation:z.object({sourceNodeId:id}).strict().optional()}).strict()}).strict(),
 z.object({id,blockType:z.literal("condition"),blockVersion:z.literal(1),config:z.object({operator:z.literal("contains"),value:z.string().min(1).max(4096),caseSensitive:z.boolean()}).strict()}).strict(),
 z.object({id,blockType:z.literal("knowledge-proposal"),blockVersion:z.literal(1),config:knowledgeProposalBlockConfigSchema}).strict(),
 z.object({id,blockType:z.literal("join"),blockVersion:z.literal(1),config:z.object({}).strict()}).strict(),
 z.object({id,blockType:z.literal("approval"),blockVersion:z.literal(1),config:z.object({message:z.string().trim().min(1).max(2000)}).strict()}).strict(), z.object({id,blockType:z.literal("publish-github-pr"),blockVersion:z.literal(1),config:z.object({sourceNodeId:id,title:z.string().trim().min(1).max(256),body:z.string().max(65536),draft:z.boolean()}).strict()}).strict(),
]);
export const genericWorkflowExecutionPlanSchema=z.object({planVersion:z.literal(2),agentExecutionContract:z.literal(1).optional(),nodes:z.array(genericPlanNode).min(1).max(MAX_WORKFLOW_STEPS),edges:z.array(z.object({source:id,sourcePort:id,target:id,targetPort:id}).strict()).max(MAX_STEP_EXECUTIONS),entryNodeId:id,terminalNodeId:id,maxStepExecutions:z.number().int().min(1).max(MAX_STEP_EXECUTIONS)}).strict();
export const workflowV2ExecutionPlanSchema=z.union([historicalWorkflowV2ExecutionPlanSchema,genericWorkflowExecutionPlanSchema]);
export type HistoricalWorkflowV2ExecutionPlan=z.infer<typeof historicalWorkflowV2ExecutionPlanSchema>;
export type GenericWorkflowExecutionPlan=z.infer<typeof genericWorkflowExecutionPlanSchema>;
export type WorkflowV2ExecutionPlan=z.infer<typeof workflowV2ExecutionPlanSchema>;

export function assertInteractivePlanTopology(plan: GenericWorkflowExecutionPlan) {
 const {nodes,edges} = plan;
 const edgeIds = edges.map((edge,index)=>({...edge,id:`edge-${index}`}));
 const validated = workflowDefinitionV2Schema.safeParse({schemaVersion:2,id:"frozen-plan",name:"Frozen plan",description:"",
  status:"draft",nodes,edges:edgeIds,limits:{maxStepExecutions:plan.maxStepExecutions}});
 if(!validated.success || graphEntryNode(nodes,edgeIds)!==plan.entryNodeId ||
    nodes.find(node=>!edges.some(edge=>edge.source===node.id))?.id!==plan.terminalNodeId) {
  throw new Error("unsupported_workflow_topology");
 }
}

export function validateAgentAdapterOptions(agent:AgentDefinitionV1,adapter:string){return {...agent,adapterOptions:validateAdapterOptions(adapter,agent.adapterOptions)};}
type AgentConnection={adapter:string;defaultModel?:string;capabilities?:{agentTools?:boolean;runtimeSecurity?:boolean}};
export function validateAgentConnectionOptions(agent:AgentDefinitionV1,connection:AgentConnection){
  const definition=validateAgentAdapterOptions(agent,connection.adapter);
  if(definition.tools?.length&&connection.capabilities?.agentTools!==true)throw new Error("agent_tool_runtime_unsupported");
  if ((definition.team || definition.planning) && !supportsAgentSkills(connection.adapter)) throw new Error("agent_team_provider_incompatible");
  if(definition.securityProfileId&&connection.capabilities?.runtimeSecurity!==true)throw new Error("agent_runtime_security_unsupported");
  return definition;
}
export function validateAgentForConnection(agent:AgentDefinitionV1,connection:AgentConnection){
  const definition=validateAgentConnectionOptions(agent,connection);
  if (definition.skills?.length && !supportsAgentSkills(connection.adapter)) throw new SkillError("skill_unsupported");
  assertInitialSkillPolicy(definition, definition.skills?.some(skill => connection.adapter === "codex-runner" || skill.mandatory) ?? false);
  validateProviderModelCompatibility(connection.adapter,connection.defaultModel,definition.adapterOptions,usesJournaledAgentProgression(connection.adapter,definition),Boolean(definition.tools?.length || definition.skills?.length || definition.team || definition.planning));
  return definition;
}
export const hasArtifactSearchGrant=(tools:AgentDefinitionV1["tools"])=>tools?.some(tool=>tool==="artifact_search"||(typeof tool!=="string"&&tool.type==="builtin"&&tool.name==="artifact_search"))===true;
export const mcpToolGrants=(tools:AgentDefinitionV1["tools"])=>(tools?.filter(tool=>typeof tool!=="string"&&tool.type==="mcp")??[]) as Array<{type:"mcp";serverId:string;toolName:string}>;

/** Validates and returns the only representation permitted in current Agent Git files. */
export function persistedAgentDefinition(agent:AgentDefinitionV1):PersistedAgentDefinition {const persisted:Record<string,unknown>={...agent};delete persisted.masterPrompt;return persistedAgentDefinitionSchema.parse(persisted);}

export const agentDefinitionPath = (idValue: string, root = "agents") => `${root.replace(/^\/+|\/+$/g, "")}/${id.parse(idValue)}.agent.json`;
export const workflowDefinitionPath = (idValue: string, root = "workflows") => `${root.replace(/^\/+|\/+$/g, "")}/${id.parse(idValue)}.workflow.json`;

/** Canonical UTF-8 representation used in Git and immutable run snapshots. */
export function canonicalJson(value: unknown) {
  const sort = (item: unknown): unknown => Array.isArray(item) ? item.map(sort) : item && typeof item === "object"
    ? Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => [key, sort(child)])) : item;
  return `${JSON.stringify(sort(value), null, 2)}\n`;
}

export function workflowAgentReferences(workflow:WorkflowDefinition){return workflow.nodes.flatMap(node=>workflowBlockRegistry.references(node.blockType,node.blockVersion,node.config).agentIds??[]);}
export function workflowSubworkflowReferences(workflow:WorkflowDefinition){return workflow.nodes.flatMap(node=>workflowBlockRegistry.references(node.blockType,node.blockVersion,node.config).workflowIds??[]);}

const MAX_COMPOSITE_DEPTH=8;
const pathKey=(segments:readonly string[])=>segments.map(value=>`${new TextEncoder().encode(value).length}:${value}`).join("|");
const stableDigest=(value:string)=>{const bytes=new TextEncoder().encode(value),seeds=[2166136261,2246822507,3266489909,668265263];return seeds.map(seed=>{let hash=seed;for(const byte of bytes)hash=Math.imul(hash^byte,16777619);return(hash>>>0).toString(16).padStart(8,"0")}).join("")};
const scopedId=(kind:"n"|"e",segments:readonly string[])=>`sw${kind}-${stableDigest(pathKey(segments))}`;
export type ComposedWorkflowV2={workflow:WorkflowDefinitionV2;composition:WorkflowCompositionSnapshot};
/** Deterministically replaces compact subworkflow nodes with frozen primitive child graphs and immutable provenance. */
export function composeVersionedWorkflowV2(root:VersionedWorkflowDefinition,versions:readonly VersionedWorkflowDefinition[]):ComposedWorkflowV2{
 if(root.definition.schemaVersion!==2)throw new Error("subworkflow_root_not_v2");const rootWorkflow=root.definition,available=new Map(versions.map(value=>[value.definition.id,value])),used=new Map<string,z.infer<typeof compositeDependencySchema>>(),provenance:WorkflowCompositionSnapshot["nodes"]=[],claimed=new Map<string,string>();
 const claim=(kind:"n"|"e",generated:string,key:string)=>{const identity=`${kind}:${generated}`,previous=claimed.get(identity);if(previous&&previous!==key)throw new Error("subworkflow_identity_collision");claimed.set(identity,key);return generated};
 const expand=(workflow:WorkflowDefinitionV2,path:Array<{workflowId:string;workflowName:string;invocationNodeId:string}>,stack:string[]):WorkflowDefinitionV2=>{if(stack.length>MAX_COMPOSITE_DEPTH)throw new Error("subworkflow_depth_exceeded");const replacements=new Map<string,{entry:string;terminal:string}>(),nodes:WorkflowDefinitionV2["nodes"]=[],edges:WorkflowDefinitionV2["edges"]=[];
  const executionId=(semanticNodeId:string)=>{const key=pathKey([...path.flatMap(item=>[item.workflowId,item.invocationNodeId]),workflow.id,semanticNodeId]);return path.length?scopedId("n",[key]):semanticNodeId};
  for(const node of workflow.nodes){const refs=workflowBlockRegistry.references(node.blockType,node.blockVersion,node.config).workflowIds??[];if(!refs.length){const key=pathKey([...path.flatMap(item=>[item.workflowId,item.invocationNodeId]),workflow.id,node.id]),executionNodeId=claim("n",executionId(node.id),key),config=node.blockType==="agent"&&[2,3,4,5].includes(node.blockVersion)?(()=>{const value=structuredClone(node.config) as {context?:{includeNodeOutputs?:string[]};conversation?:{sourceNodeId:string}};if(value.context?.includeNodeOutputs)value.context.includeNodeOutputs=value.context.includeNodeOutputs.map(executionId);if(value.conversation)value.conversation.sourceNodeId=executionId(value.conversation.sourceNodeId);return value})():node.blockType==="condition"&&node.blockVersion===2?(()=>{
   const value=structuredClone(node.config) as ConditionV2Config;
   if(value.includeNodeOutputs)value.includeNodeOutputs=value.includeNodeOutputs.map(executionId);
   return value;
  })():node.blockType==="select-output"?{sourceNodeId:executionId((node.config as {sourceNodeId:string}).sourceNodeId)}:node.config;nodes.push({...node,id:executionNodeId,config});const rootNodeId=path[0]?.invocationNodeId??node.id,labels=[rootWorkflow.name,...path.map(item=>item.workflowName),node.blockType==="agent"?node.id:workflowBlockRegistry.resolve(node.blockType,node.blockVersion).ui.label];provenance.push({executionNodeId,rootNodeId,workflowId:workflow.id,workflowName:workflow.name,semanticNodeId:node.id,invocationPath:path,displayPath:labels.join(" / ")});continue}const childId=refs[0];if(stack.includes(childId))throw new Error(`subworkflow_cycle:${[...stack,childId].join("->")}`);const versioned=available.get(childId);if(!versioned)throw new Error(`missing_subworkflow:${childId}`);if(versioned.definition.schemaVersion!==2)throw new Error(`subworkflow_not_v2:${childId}`);const child=versioned.definition;if(!child.exposableAsBlock)throw new Error(`subworkflow_not_exposed:${childId}`);used.set(childId,{workflowId:childId,revision:versioned.fileSha,definition:child,dependencyWorkflowIds:workflowSubworkflowReferences(child)});const expanded=expand(child,[...path,{workflowId:child.id,workflowName:child.name,invocationNodeId:node.id}],[...stack,childId]);const entry=graphEntryNode(expanded.nodes,expanded.edges),outgoing=new Set(expanded.edges.map(edge=>edge.source)),terminal=expanded.nodes.find(value=>!outgoing.has(value.id))!.id;replacements.set(node.id,{entry,terminal});nodes.push(...expanded.nodes);edges.push(...expanded.edges)}
  for(const edge of workflow.edges){const source=replacements.get(edge.source)?.terminal??(path.length?provenance.find(item=>item.workflowId===workflow.id&&item.semanticNodeId===edge.source&&JSON.stringify(item.invocationPath)===JSON.stringify(path))!.executionNodeId:edge.source),target=replacements.get(edge.target)?.entry??(path.length?provenance.find(item=>item.workflowId===workflow.id&&item.semanticNodeId===edge.target&&JSON.stringify(item.invocationPath)===JSON.stringify(path))!.executionNodeId:edge.target),key=pathKey([...path.flatMap(item=>[item.workflowId,item.invocationNodeId]),workflow.id,edge.id]),edgeId=path.length?claim("e",scopedId("e",[key]),key):claim("e",edge.id,key);edges.push({...edge,id:edgeId,source,target})}return{...workflow,id:rootWorkflow.id,exposableAsBlock:rootWorkflow.exposableAsBlock,nodes,edges,limits:rootWorkflow.limits}};
 const workflow=expand(rootWorkflow,[],[rootWorkflow.id]);if(workflow.nodes.length>MAX_WORKFLOW_STEPS||workflow.edges.length>MAX_STEP_EXECUTIONS)throw new Error("subworkflow_expansion_too_large");const outgoing=new Set(workflow.edges.map(edge=>edge.source)),terminal=workflow.nodes.find(node=>!outgoing.has(node.id));if(!terminal||!executionTerminals.has(terminal.blockType)||workflow.nodes.some(node=>node.blockType==="subworkflow"))throw new Error("unsupported_workflow_topology:invalid_composite_terminal");return{workflow:workflowDefinitionV2Schema.parse(workflow),composition:workflowCompositionSnapshotSchema.parse({snapshotVersion:1,dependencies:[...used.values()].sort((a,b)=>a.workflowId.localeCompare(b.workflowId)),nodes:provenance})};
}
/** Map each structured Join branch to the local block connected to that Join in Git. */
export function workflowJoinSourceAliases(plan:GenericWorkflowExecutionPlan, composition:WorkflowCompositionSnapshot) {
 const provenance = new Map(composition.nodes.map(node=>[node.executionNodeId,node]));
 const joins = new Set(plan.nodes.flatMap(node=>node.blockType==="condition"&&node.blockVersion===2&&node.config.inputSource==="join"
  ? plan.edges.filter(edge=>edge.target===node.id).map(edge=>edge.source) : []));
 return Object.fromEntries(plan.edges.filter(edge=>joins.has(edge.target)).map(edge=>{
  const join = provenance.get(edge.target);
  const branch = provenance.get(edge.source);
  if (!join || !branch || join.invocationPath.some(({workflowId,invocationNodeId},index)=>{
   const segment=branch.invocationPath[index];
   return segment?.workflowId!==workflowId || segment.invocationNodeId!==invocationNodeId;
  })) throw new Error("unsupported_workflow_topology");
  // A one-block reusable Workflow may itself be a direct parallel branch.
  const invocation = branch.invocationPath[join.invocationPath.length];
  return [edge.source,invocation?.invocationNodeId ?? branch.semanticNodeId];
 }));
}

export function composeWorkflowV2(root:WorkflowDefinitionV2,dependencies:ReadonlyMap<string,WorkflowDefinitionV2>):WorkflowDefinitionV2{return composeVersionedWorkflowV2({definition:root,fileSha:"root"},[{definition:root,fileSha:"root"},...[...dependencies.values()].map(definition=>({definition,fileSha:`revision-${definition.id}`}))]).workflow}
export function validateAndComposeWorkflow(workflow:WorkflowDefinition,definitions:readonly WorkflowDefinition[]){return composeVersionedWorkflowV2({definition:workflow,fileSha:"validation"},definitions.map(definition=>({definition,fileSha:`validation-${definition.id}`}))).workflow}

/** Fails closed when changing a reusable Workflow would invalidate a saved transitive dependent. */
export function assertReusableWorkflowUpdateCompatible(current:WorkflowDefinition,proposed:WorkflowDefinition,definitions:readonly WorkflowDefinition[]){
 const candidates=definitions.map(definition=>definition.id===current.id?proposed:definition),affected=new Set([current.id]);
 for(let changed=true;changed;){changed=false;for(const definition of candidates){if(affected.has(definition.id)||!workflowSubworkflowReferences(definition).some(id=>affected.has(id)))continue;affected.add(definition.id);changed=true}}
 for(const definition of candidates){if(definition.id===current.id||!affected.has(definition.id)||definition.schemaVersion!==2)continue;try{validateAndComposeWorkflow(definition,candidates)}catch{throw new Error("workflow_dependency_incompatible")}}
}

function graphEntryNode(nodes:WorkflowDefinitionV2["nodes"],edges:WorkflowDefinitionV2["edges"]){const incoming=new Map(nodes.map(node=>[node.id,0]));for(const edge of edges)incoming.set(edge.target,incoming.get(edge.target)!+1);const roots=[...incoming].filter(([,count])=>count===0).map(([id])=>id);if(roots.length===1)return roots[0];const byId=new Map(nodes.map(node=>[node.id,node])),outgoing=new Map(nodes.map(node=>[node.id,[] as string[]]));for(const edge of edges)outgoing.get(edge.source)!.push(edge.target);const candidates=edges.filter(edge=>exclusivePorts(byId.get(edge.source)).length>1&&(()=>{const seen=new Set<string>();const visit=(id:string):boolean=>id===edge.source?true:seen.has(id)?false:(seen.add(id),outgoing.get(id)!.some(visit));return visit(edge.target)})()).map(edge=>edge.target);if(new Set(candidates).size!==1)throw new Error("unsupported_workflow_topology:ambiguous_entry");return candidates[0]}

/** Immutable ADT-owned graph plan. Config and semantic ports are resolved at launch. */
export function compileWorkflowV2ExecutionPlan(workflow:WorkflowDefinitionV2,agents:readonly AgentDefinitionV1[],options:{historical?:boolean}={}):GenericWorkflowExecutionPlan{
 const parsed=workflowDefinitionV2Schema.parse(workflow),agentIds=new Set(agents.map(agent=>agent.id)),byId=new Map(parsed.nodes.map(node=>[node.id,node])),incoming=new Map(parsed.nodes.map(node=>[node.id,0])),outgoing=new Map(parsed.nodes.map(node=>[node.id,0]));for(const edge of parsed.edges){incoming.set(edge.target,incoming.get(edge.target)!+1);outgoing.set(edge.source,outgoing.get(edge.source)!+1)}for(const node of parsed.nodes)for(const agentId of workflowBlockRegistry.references(node.blockType,node.blockVersion,node.config).agentIds??[])if(!agentIds.has(agentId))throw new Error(`missing_agent:${agentId}`);return genericWorkflowExecutionPlanSchema.parse({planVersion:2,...(options.historical?{}:{agentExecutionContract:1}),nodes:parsed.nodes.map(node=>{const config=structuredClone(workflowBlockRegistry.validate(node.blockType,node.blockVersion,node.config));if(node.blockType==="agent"&&[2,3,4,5].includes(node.blockVersion)){if(node.blockVersion>=4)return{id:node.id,blockType:"agent" as const,blockVersion:node.blockVersion,config};const value=config as {agentId:string;context?:{publishOutput?:boolean;includeRunInput?:boolean;includeFiles?:boolean;includeNodeOutputs?:string[]};conversation?:{sourceNodeId:string}},activeContext=Boolean(value.context?.publishOutput||value.context?.includeRunInput||value.context?.includeFiles||value.context?.includeNodeOutputs?.length);if(node.blockVersion>=3&&value.conversation)return{id:node.id,blockType:"agent" as const,blockVersion:3 as const,config:value};if(activeContext)return{id:node.id,blockType:"agent" as const,blockVersion:2 as const,config:{agentId:value.agentId,context:value.context}};return{id:node.id,blockType:"agent" as const,blockVersion:1 as const,config:{agentId:value.agentId}}}return{id:node.id,blockType:node.blockType,blockVersion:node.blockVersion,config}}),edges:parsed.edges.map(edge=>{const source=byId.get(edge.source)!,target=byId.get(edge.target)!;return{source:edge.source,sourcePort:workflowBlockRegistry.port(source.blockType,source.blockVersion,"outputs",edge.sourcePort,source.config),target:edge.target,targetPort:workflowBlockRegistry.port(target.blockType,target.blockVersion,"inputs",edge.targetPort,target.config)}}),entryNodeId:graphEntryNode(parsed.nodes,parsed.edges),terminalNodeId:[...outgoing].find(([,count])=>count===0)![0],maxStepExecutions:parsed.limits.maxStepExecutions});
}

/** Removes Worker-only conversation metadata before a plan crosses the ADT Runtime boundary. */
export function projectExecutionPlanForRuntime(plan:GenericWorkflowExecutionPlan):GenericWorkflowExecutionPlan{return genericWorkflowExecutionPlanSchema.parse({...plan,nodes:plan.nodes.map(node=>{if(node.blockType!=="agent"||node.blockVersion===1||node.blockVersion===2)return structuredClone(node);const value=node.config,context=value.context;if(node.blockVersion===5)return{id:node.id,blockType:"agent" as const,blockVersion:5 as const,config:{agentId:node.config.agentId,context,output:node.config.output}};const active=Boolean(context?.publishOutput||context?.includeRunInput||context?.includeFiles||context?.includeNodeOutputs.length);return active?{id:node.id,blockType:"agent" as const,blockVersion:2 as const,config:{agentId:value.agentId,context}}:{id:node.id,blockType:"agent" as const,blockVersion:1 as const,config:{agentId:value.agentId}}})});}

export async function validateWorkflowReferences(workflow: WorkflowDefinition, agents: readonly AgentDefinitionV1[], availableConnections: ReadonlySet<string>) {
  const plan=compileWorkflowV2ExecutionPlan(workflow,agents);
  for(const node of workflow.nodes){if(node.blockType!=="agent"||node.blockVersion<4)continue;const config=workflowBlockRegistry.validate("agent",node.blockVersion,node.config) as {agentId:string;toolRestrictions?:z.infer<typeof blockToolsSchema>};const agent=agents.find(item=>item.id===config.agentId);const grants=new Set([...(agent?.tools??[]).map(grantKey),...(agent?.skills?.length?[SKILL_TOOL]:[])]);for(const key of [...(config.toolRestrictions?.allowlist??[]),...(config.toolRestrictions?.requireApproval??[])])if(!grants.has(key))throw new Error("workflow_tool_expansion");}

  const byId = new Map(agents.map((agent) => [agent.id, agent]));
  for (const agentId of workflowAgentReferences(workflow)) {
    const agent = byId.get(agentId);
    if (!agent) throw new Error(`missing_agent:${agentId}`);
    if (!availableConnections.has(agent.connectionKey)) throw new Error(`connection_unavailable:${agent.connectionKey}`);
  }
  return plan;
}

/** Validate the API selected for each activation with its effective tool grants. */
export function validateWorkflowAgentModels(plan:GenericWorkflowExecutionPlan,agents:readonly AgentDefinitionV1[],connections:readonly (AgentConnection&{key:string})[],readOnly=false){
  const agentsById=new Map(agents.map(agent=>[agent.id,agent])),connectionsByKey=new Map(connections.map(connection=>[connection.key,connection]));
  for(const node of plan.nodes){
    if(node.blockType!=="agent")continue;
    const agent=agentsById.get(node.config.agentId);
    if(!agent)throw new Error(`missing_agent:${node.config.agentId}`);
    const connection=connectionsByKey.get(agent.connectionKey);
    if(!connection)throw new Error(`connection_unavailable:${agent.connectionKey}`);
    const allowlist=(node.blockVersion===4||node.blockVersion===5)?node.config.toolRestrictions?.allowlist:undefined;
    const definition=validateAgentConnectionOptions(agent,connection);
    effectiveTeam(definition,node.blockVersion>=4&&"delegationRestrictions" in node.config?node.config.delegationRestrictions:undefined);
    const skills=effectiveSkillGrants(definition.skills ?? [], node);
    assertInitialSkillPolicy(definition, skills.some(skill => connection.adapter === "codex-runner" || skill.mandatory), blockSkillToolRestrictions(node));
    const hasTools=definition.tools?.some(tool=>isAgentToolAllowed(grantKey(tool),allowlist))===true;
    validateProviderModelCompatibility(connection.adapter,connection.defaultModel,definition.adapterOptions,usesJournaledAgentProgression(connection.adapter,definition,node.blockVersion,readOnly),hasTools || Boolean(definition.team || definition.planning) || skills.length > 0 && isAgentToolAllowed(SKILL_TOOL,allowlist));
  }
}

export function validatePublishGitHubPrAuthoringSources(workflow:WorkflowDefinition,agents:readonly AgentDefinitionV1[],connections:readonly {key:string;adapter:string}[]){
 const agentsById=new Map(agents.map(agent=>[agent.id,agent])),connectionsByKey=new Map(connections.map(connection=>[connection.key,connection]));
 for(const node of workflow.nodes){if(node.blockType!=="agent"||node.blockVersion<4)continue;const config=node.config as {agentId:string;toolRestrictions?:unknown};if(config.toolRestrictions&&!["openai-agents","anthropic-messages","ollama-chat","ollama-browser","codex-runner"].includes(connectionsByKey.get(agentsById.get(config.agentId)?.connectionKey??"")?.adapter??""))throw new Error("agent_tool_runtime_unsupported");}
 for(const node of workflow.nodes){if(node.blockType!=="agent"||node.blockVersion<3)continue;const config=node.config as {agentId:string;conversation?:{sourceNodeId:string}};if(!config.conversation)continue;const source=workflow.nodes.find(value=>value.id===config.conversation!.sourceNodeId),targetAgent=agentsById.get(config.agentId),sourceAgent=source?.blockType==="agent"?agentsById.get((source.config as {agentId:string}).agentId):undefined;if(!targetAgent||!sourceAgent)throw new Error("conversation_source_invalid");const targetConnection=connectionsByKey.get(targetAgent.connectionKey),sourceConnection=connectionsByKey.get(sourceAgent.connectionKey),targetOptions=targetAgent.adapterOptions as {environmentKey?:string;managedGit?:boolean;continueFrom?:unknown}|undefined,sourceOptions=sourceAgent.adapterOptions as {environmentKey?:string;managedGit?:boolean}|undefined;if(targetConnection?.adapter!=="codex-runner"||sourceConnection?.adapter!=="codex-runner"||targetAgent.connectionKey!==sourceAgent.connectionKey||targetOptions?.environmentKey!==sourceOptions?.environmentKey||Boolean(targetOptions?.managedGit)!==Boolean(sourceOptions?.managedGit)||targetOptions?.continueFrom)throw new Error("conversation_source_incompatible")}
 for(const node of workflow.nodes){
  if(node.blockType!=="publish-github-pr")continue;
  const source=workflow.nodes.find(value=>value.id===(node.config as {sourceNodeId:string}).sourceNodeId);
  if(!source||source.blockType!=="agent")throw new Error("publish_source_not_agent");
  const agent=agentsById.get((source.config as {agentId:string}).agentId);
  if(!agent)throw new Error("publish_source_agent_missing");
  if(connectionsByKey.get(agent.connectionKey)?.adapter!=="codex-runner")throw new Error("publish_source_not_codex_runner");
  const options=agent.adapterOptions as {environmentKey?:unknown;managedGit?:unknown}|undefined;
  if(options?.managedGit!==true)throw new Error("publish_source_managed_git_required");
  if(typeof options.environmentKey!=="string"||!options.environmentKey.trim())throw new Error("publish_source_environment_required");
 }
}

/** Runtime admission adds live managed/readiness evidence to the durable authoring contract. */
export function validatePublishGitHubPrSources(workflow:WorkflowDefinition,agents:readonly AgentDefinitionV1[],connections:readonly {key:string;adapter:string}[],managedEnvironmentKeys:ReadonlySet<string>){
 validatePublishGitHubPrAuthoringSources(workflow,agents,connections);
 const agentsById=new Map(agents.map(agent=>[agent.id,agent]));
 for(const node of workflow.nodes){if(node.blockType!=="publish-github-pr")continue;const source=workflow.nodes.find(value=>value.id===(node.config as {sourceNodeId:string}).sourceNodeId)!;const agent=agentsById.get((source.config as {agentId:string}).agentId)!;const environmentKey=(agent.adapterOptions as {environmentKey:string}).environmentKey;if(!managedEnvironmentKeys.has(environmentKey))throw new Error("publish_source_operationally_unavailable")}
}

export async function validateWorkflowRunAdmissionSources(workflow:WorkflowDefinition,agents:readonly AgentDefinitionV1[],connectionIdentities:readonly (AgentConnection&{key:string})[],availableConnectionKeys:ReadonlySet<string>,managedEnvironmentKeys:ReadonlySet<string>,readOnly=false){
 validatePublishGitHubPrSources(workflow,agents,connectionIdentities,managedEnvironmentKeys);
 const plan=await validateWorkflowReferences(workflow,agents,availableConnectionKeys);
 validateWorkflowAgentModels(plan,agents,connectionIdentities,readOnly);
 return plan;
}

export function validateTerminalCodexSteps(workflow:WorkflowDefinitionV1,agents:readonly AgentDefinitionV1[],adapterForConnection:(key:string)=>string|undefined){const byId=new Map(agents.map(agent=>[agent.id,agent]));workflow.steps.forEach((step,index)=>{const agent=byId.get(step.agentId);if(agent&&adapterForConnection(agent.connectionKey)==="codex-cloud"&&index!==workflow.steps.length-1)throw new Error("codex_cloud_terminal_only");});}
