import { delegationRestrictionsSchema } from "../adt-runtime/src/agent-team-contract.ts";
import { skillRestrictionsSchema } from "../adt-runtime/src/skill-contract.ts";
import { conditionV2ConfigSchema, DEFAULT_CONDITION_V2 } from "../adt-runtime/src/workflow-condition.ts";
import { agentOutputContractSchema } from "../adt-runtime/src/workflow-structured-data.ts";
import { advisorProposalConfigSchema } from "../adt-runtime/src/advisor-proposal-contract.ts";
import { executionOverrideEligibilitySchema, responseVisibilitySchema } from "../adt-runtime/src/conversation-execution-contract.ts";
import {humanInputV2ConfigSchema} from "../adt-runtime/src/workflow-form-contract.ts";
import {knowledgeProposalBlockConfigSchema} from "../adt-runtime/src/conversation-contract.ts";
import {blockToolsSchema} from "../adt-runtime/src/agent-contract.ts";
import {approvalOutcomes,approvalV2ConfigSchema,displayOutputConfigSchema,humanDecisionConfigSchema,
 humanEditConfigSchema,humanInputConfigSchema} from "../adt-runtime/src/workflow-interaction-contract.ts";
import {z} from "zod";
import {displayOutputV2ConfigSchema} from "../adt-runtime/src/workflow-presentation-contract.ts";

export type BlockPort={id:string;dataType:"text";default?:boolean;multiple?:boolean};
export type BlockInterface={inputs:readonly BlockPort[];outputs:readonly BlockPort[]};
export type RegisteredBlock<T=unknown>={type:string;version:number;configSchema:z.ZodType<T>;interface:BlockInterface;outputPorts?:(config:T)=>readonly BlockPort[];references?:(config:T)=>{agentIds?:string[];workflowIds?:string[]};ui:{label:string;description:string};authoring:{configTemplate:unknown;guide:string}};

export class WorkflowBlockRegistry {
 private blocks=new Map<string,RegisteredBlock>();
 register<T>(block:RegisteredBlock<T>){const key=`${block.type}@${block.version}`;if(this.blocks.has(key))throw new Error("duplicate_block_registration");for(const direction of [block.interface.inputs,block.interface.outputs]){if(!direction.length||new Set(direction.map(port=>port.id)).size!==direction.length||direction.filter(port=>port.default).length!==1)throw new Error("invalid_block_ports");}this.blocks.set(key,block as RegisteredBlock);return this;}
 resolve(type:string,version:number){const block=this.blocks.get(`${type}@${version}`);if(!block)throw new Error(this.hasType(type)?`unsupported_block_version:${type}@${version}`:`unknown_block_type:${type}`);return block;}
 validate(type:string,version:number,config:unknown){return this.resolve(type,version).configSchema.parse(config);}
 references(type:string,version:number,config:unknown){const block=this.resolve(type,version),parsed=block.configSchema.parse(config);return block.references?.(parsed)??{};}
 ports(type:string,version:number,direction:"inputs"|"outputs",config?:unknown){
  const block=this.resolve(type,version);
  return direction==="outputs"&&block.outputPorts
   ?block.outputPorts(block.configSchema.parse(config??block.authoring.configTemplate)):block.interface[direction];
 }
 port(type:string,version:number,direction:"inputs"|"outputs",port?:string,config?:unknown){const ports=this.ports(type,version,direction,config),resolved=port??ports.find(value=>value.default)?.id;if(!resolved||!ports.some(value=>value.id===resolved))throw new Error(`unknown_${direction==="inputs"?"target":"source"}_port:${port??"default"}`);return resolved;}
 metadata(){return [...this.blocks.values()].map(({type,version,interface:ports,ui,authoring})=>({type,version,interface:ports,ui,authoring}));}
 hasType(type:string){return [...this.blocks.values()].some(block=>block.type===type);}
}

export const agentBlockConfigSchema=z.object({agentId:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80)}).strict();
export const MAX_AGENT_CONTEXT_SOURCES=16;
export const agentContextSchema=z.object({publishOutput:z.boolean().default(false),includeRunInput:z.boolean().default(false),includeFiles:z.boolean().optional(),includeNodeOutputs:z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80)).max(MAX_AGENT_CONTEXT_SOURCES).default([])}).strict();
export const agentBlockV2ConfigSchema=z.object({agentId:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),context:agentContextSchema.optional()}).strict();
export const agentConversationSchema=z.object({sourceNodeId:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80)}).strict();
export const agentBlockV3ConfigSchema=z.object({agentId:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),context:agentContextSchema.optional(),conversation:agentConversationSchema.optional()}).strict();
export const agentBlockV4ConfigSchema=agentBlockV3ConfigSchema.extend({toolRestrictions:blockToolsSchema.optional(),skillRestrictions:skillRestrictionsSchema.optional(),delegationRestrictions:delegationRestrictionsSchema.optional(),
 responseVisibility:responseVisibilitySchema.optional(),executionOverrides:executionOverrideEligibilitySchema.optional()});
export const agentBlockV5ConfigSchema = agentBlockV4ConfigSchema.extend({output:agentOutputContractSchema});
export const selectOutputConfigSchema = z.object({sourceNodeId:agentConversationSchema.shape.sourceNodeId}).strict();
export const conditionBlockConfigSchema=z.object({operator:z.literal("contains"),value:z.string().min(1).max(4096),caseSensitive:z.boolean().default(false)}).strict();
export const joinBlockConfigSchema=z.object({}).strict();
export const APPROVAL_MESSAGE_MAX_LENGTH=2000;
export const approvalBlockConfigSchema=z.object({message:z.string().trim().min(1).max(APPROVAL_MESSAGE_MAX_LENGTH)}).strict();
export const subworkflowBlockConfigSchema=z.object({workflowId:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80)}).strict();
export const publishGitHubPrBlockConfigSchema=z.object({sourceNodeId:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),title:z.string().trim().min(1).max(256),body:z.string().max(65536),draft:z.boolean()}).strict();
const inputPort:BlockPort={id:"in",dataType:"text",default:true};
const outputPort:BlockPort={id:"out",dataType:"text",default:true};
const textInterface:BlockInterface={inputs:[inputPort],outputs:[outputPort]};
const approvePort:BlockPort={id:"approve",dataType:"text",default:true};

export const workflowBlockRegistry=new WorkflowBlockRegistry()
 .register({type:"agent",version:1,configSchema:agentBlockConfigSchema,interface:{inputs:[{id:"in",dataType:"text",default:true}],outputs:[{id:"out",dataType:"text",default:true}]},references:config=>({agentIds:[config.agentId]}),authoring:{configTemplate:{agentId:"agent-id"},guide:"Only agentId is supported. Use version 2 or later to publish or consume context."},ui:{label:"Agent",description:"Runs an ADT Agent with incoming text."}})
 .register({type:"agent",version:2,configSchema:agentBlockV2ConfigSchema,interface:{inputs:[{id:"in",dataType:"text",default:true}],outputs:[{id:"out",dataType:"text",default:true}]},references:config=>({agentIds:[config.agentId]}),authoring:{configTemplate:{agentId:"agent-id",context:{publishOutput:false,includeRunInput:false,includeNodeOutputs:[]}},guide:"Context is optional. includeFiles opts this Agent into attached file content. includeNodeOutputs selects up to 16 structurally earlier Agent node IDs with blockVersion 2 or later and context.publishOutput true. It does not create edges."},ui:{label:"Agent",description:"Runs an ADT Agent with incoming text and explicitly selected Workflow context."}})
 .register({type:"agent",version:3,configSchema:agentBlockV3ConfigSchema,interface:{inputs:[{id:"in",dataType:"text",default:true}],outputs:[{id:"out",dataType:"text",default:true}]},references:config=>({agentIds:[config.agentId]}),authoring:{configTemplate:{agentId:"agent-id",context:{publishOutput:false,includeRunInput:false,includeNodeOutputs:[]},conversation:{sourceNodeId:"prior-agent-node"}},guide:"Context follows agent@2. conversation is optional and references a structurally earlier Agent node. Source and target need the same conversationCompatibilityGroup; target must support continuation. One lineage must be structurally ordered and acyclic."},ui:{label:"Agent",description:"Runs an ADT Agent with independently selected Workflow context and Codex conversation lineage."}})
 .register({type:"agent",version:4,configSchema:agentBlockV4ConfigSchema,interface:{inputs:[{id:"in",dataType:"text",default:true}],outputs:[{id:"out",dataType:"text",default:true}]},references:config=>({agentIds:[config.agentId]}),authoring:{configTemplate:{agentId:"agent-id",context:{publishOutput:false,includeRunInput:false,includeNodeOutputs:[]},conversation:{sourceNodeId:"prior-agent-node"}},guide:"Version 3 plus optional skillRestrictions, delegationRestrictions and toolRestrictions. An absent tool allowlist inherits grants. [] disables tools. Use only inherited grant identities. requireApproval strengthens policy and limits lowers execution bounds. Use responseVisibility to reveal or hide progressive presentation. Allow selected executionOverrides for this node. Context and conversation retain prior Agent block semantics."},ui:{label:"Agent",description:"Runs an ADT Agent with independently selected Workflow context and Codex conversation lineage."}})
 .register({type:"agent",version:5,configSchema:agentBlockV5ConfigSchema,interface:textInterface,references:config=>({agentIds:[config.agentId]}),
  authoring:{configTemplate:{agentId:"agent-id",output:{mode:"text"}},guide:"Includes version 4 fields. Set required output to {mode:text} or {mode:json,schema:…}. A bounded JSON Schema supports object properties and required names, arrays, scalar types, enum and length/numeric limits."},
  ui:{label:"Agent",description:"Runs an Agent with an optional structured output contract."}})
 .register({type:"condition",version:2,configSchema:conditionV2ConfigSchema,
  interface:{inputs:[inputPort],outputs:[{id:"true",dataType:"text",default:true},{id:"false",dataType:"text"}]},
  outputPorts:config=>[{id:"true",dataType:"text",default:true},{id:"false",dataType:"text"},...(config.errorRoute?[{id:"error",dataType:"text" as const}]:[])],
  authoring:{configTemplate:{...DEFAULT_CONDITION_V2,value:"example-output-marker"},guide:"Replace example values. Use evaluatorVersion 1 with mode simple or advanced. inputSource is text, json, or join. Advanced expressions must be Boolean. Connect true and false, plus error when errorRoute is enabled."},
  ui:{label:"Condition",description:"Routes text or structured input using a comparison or bounded expression."}})
 .register({type:"select-output",version:1,configSchema:selectOutputConfigSchema,interface:textInterface,
  authoring:{configTemplate:{sourceNodeId:"published-agent-node"},guide:"Passes the last successful output of an explicitly selected publishing Agent in this Run."},
  ui:{label:"Select Output",description:"Passes a selected published Agent output to the next block."}})
 .register({type:"condition",version:1,configSchema:conditionBlockConfigSchema,interface:{inputs:[{id:"in",dataType:"text",default:true}],outputs:[{id:"true",dataType:"text",default:true},{id:"false",dataType:"text"}]},authoring:{configTemplate:{operator:"contains",value:"example-output-marker",caseSensitive:false},guide:"Replace the example with the confirmed source marker. value is nonempty text up to 4096 characters. Exactly one incoming edge and one outgoing edge on each of true and false."},ui:{label:"Condition",description:"Routes incoming text through a bounded contains predicate."}})
 .register({type:"approval",version:1,configSchema:approvalBlockConfigSchema,interface:{inputs:[{id:"in",dataType:"text",default:true}],outputs:[{id:"out",dataType:"text",default:true}]},authoring:{configTemplate:{message:"Approve this result?"},guide:"Nonempty review message up to 2000 characters. Passes incoming text unchanged after approval. Cannot appear inside parallel fan-out."},ui:{label:"Approval",description:"Pauses for authorised human approval, then passes incoming text unchanged."}})
 .register({type:"approval",version:2,configSchema:approvalV2ConfigSchema,interface:{inputs:[inputPort],outputs:[approvePort]},
  outputPorts:config=>approvalOutcomes(config).map(id=>id==="approve"?approvePort:{id,dataType:"text"}),
  authoring:{configTemplate:{message:"Review this result",allowRevision:false,allowReject:false,requireRevisionFeedback:true},
   guide:"Connect approve and each enabled revise outcome. An enabled reject outcome can end the Run or follow a connected branch."},
  ui:{label:"Approval",description:"Review content and choose an approval outcome."}})
 .register({type:"human-decision",version:1,configSchema:humanDecisionConfigSchema,interface:textInterface,
  outputPorts:config=>config.source==="static"&&config.routing==="branches"?config.options.map(({id})=>({id,dataType:"text"})):[outputPort],
  authoring:{configTemplate:{source:"static",message:"Which option should the Workflow use?",routing:"data",allowGuidance:false,
    options:[{id:"first",title:"First option"},{id:"second",title:"Second option"}]},
   guide:"Static branch routing requires one edge per option ID. Static data routing and dynamic Agent JSON use the fixed out port."},
  ui:{label:"Human Decision",description:"Ask the user to select an option."}})
 .register({type:"human-input",version:1,configSchema:humanInputConfigSchema,interface:textInterface,
  authoring:{configTemplate:{questionSource:"configured",question:"What should we take into account?",required:true,showContext:false,includeContext:false},
   guide:"Use a configured question or the incoming text. Choose separately whether to show and pass along the incoming context."},
  ui:{label:"Human Input",description:"Ask the user for a written answer."}})
 .register({type:"human-input",version:2,configSchema:humanInputV2ConfigSchema,interface:textInterface,
  authoring:{configTemplate:{question:"What should we take into account?",fields:[{id:"answer",label:"Answer",type:"multiline",required:true}]},
    guide:"Provide 1–16 fields with stable IDs, labels and an explicit type. Supported types are text, multiline, number, date, boolean, select and multi-select. The out port receives a JSON object keyed by field ID."},
  ui:{label:"Human form",description:"Collect typed answers with a versioned form."}})
 .register({type:"human-edit",version:1,configSchema:humanEditConfigSchema,interface:textInterface,
  authoring:{configTemplate:{message:"Review and edit this text"},guide:"Presents incoming text and continues with the exact version confirmed by the user."},
  ui:{label:"Human Edit",description:"Ask the user to review or edit the incoming text."}})
 .register({type:"display-output",version:1,configSchema:displayOutputConfigSchema,interface:textInterface,
  authoring:{configTemplate:{label:"Draft"},guide:"Shows the incoming text when this block completes and passes it through unchanged."},
  ui:{label:"Display Output",description:"Show an intermediate result while the Workflow continues."}})
 .register({type:"display-output",version:2,configSchema:displayOutputV2ConfigSchema,interface:textInterface,
  authoring:{configTemplate:{label:"Result",presentation:{mode:"markdown"}},
    guide:"Choose markdown, plain, writing (format and optional documentType), or structured (kind and version 1 input JSON). The incoming text passes downstream unchanged."},
  ui:{label:"Display Output",description:"Present text, an editable draft, or a validated visual."}})
 .register({type:"publish-github-pr",version:1,configSchema:publishGitHubPrBlockConfigSchema,interface:{inputs:[{id:"managed-result",dataType:"text",default:true}],outputs:[{id:"pull-request",dataType:"text",default:true}]},authoring:{configTemplate:{sourceNodeId:"managed-agent-node",title:"ADT managed change",body:"Published by ADT.",draft:true},guide:"Must directly follow the source Agent node, whose Agent supports managed publication. Nonempty title up to 256 characters, body up to 65536 characters; draft is required boolean."},ui:{label:"Publish GitHub PR",description:"Publishes a managed Codex result as a draft or ready pull request."}})
 .register({type:"knowledge-proposal",version:1,configSchema:knowledgeProposalBlockConfigSchema,interface:{inputs:[{id:"in",dataType:"text",default:true}],outputs:[{id:"out",dataType:"text",default:true}]},authoring:{configTemplate:{label:"Knowledge finding"},guide:"Takes text from one preceding block. An optional label identifies the output section. Passes the text through unchanged and offers a human-reviewed knowledge action after success."},ui:{label:"Knowledge Proposal",description:"Offers the preceding output for human review and publication as knowledge."}})
 .register({type:"improvement-proposal",version:1,configSchema:advisorProposalConfigSchema,interface:textInterface,
  authoring:{configTemplate:{},guide:"Pass version 1 JSON with improvementProposals from one upstream output. An empty list leaves the response advisory. Accepted proposals require a separate implementation action."},
  ui:{label:"Improvement Proposal",description:"Record a proposed improvement for review after the Run succeeds."}})
 .register({type:"artifact-proposal",version:1,configSchema:advisorProposalConfigSchema,interface:textInterface,
  authoring:{configTemplate:{},guide:"Pass version 1 JSON with artifactProposals from one upstream output. Include expectedRevision for updates or null for creation."},
  ui:{label:"Artifact Proposal",description:"Record proposed Artifact content for separate review and publication."}})
 .register({type:"subworkflow",version:1,configSchema:subworkflowBlockConfigSchema,interface:{inputs:[{id:"in",dataType:"text",default:true}],outputs:[{id:"out",dataType:"text",default:true}]},references:config=>({workflowIds:[config.workflowId]}),authoring:{configTemplate:{workflowId:"reusable-workflow-id"},guide:"Reference an available reusable Workflow by stable ID. Composition must remain acyclic and within graph limits."},ui:{label:"Reusable workflow",description:"Runs an exposed Workflow v2 definition in this run."}})
 .register({type:"join",version:1,configSchema:joinBlockConfigSchema,interface:{inputs:[{id:"in",dataType:"text",default:true,multiple:true}],outputs:[{id:"out",dataType:"text",default:true}]},authoring:{configTemplate:{},guide:"Empty config. At least two incoming branches; exactly one outgoing edge. Closes a direct structured fan-out from one common predecessor into two or three branches."},ui:{label:"Join",description:"Deterministically aggregates a structured parallel frontier."}});
