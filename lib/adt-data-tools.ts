import {readAuthoringContext,readWorkflowTransfer,validateCandidate,type AuthoringReaders} from "./workflow-authoring-tools.ts";
import { workflowBlockRegistry } from "./workflow-block-registry.ts";
import { usesInteractiveBlocks } from "../adt-runtime/src/workflow-interaction-contract.ts";
import {openAIMaxOutputTokens,openAIReasoningEfforts,openAIVerbosities} from "../adt-runtime/src/openai-model-policy.ts";
import {readAdtResourceEvidence,type ResourceReaders} from "./adt-resource-evidence.ts";
import {executionAnalytics} from "./adt-execution-analytics.ts";
import {adtRunScope} from "./adt-data-scope.ts";
import {AdtObservability,type PromptReader} from "./adt-observability.ts";
import type {KnowledgeReader} from "./advisor-knowledge-repository.ts";
import {adtDataArgumentSchemas,type AdtDataTool} from "./adt-data-contract.ts";
import {sameRepositoryContext} from "./workflow-execution-policy.ts";
import {failureCategories} from "./workflow-adapter.ts";
import {parseWorkflowOrchestrationDiagnostic} from "./workflow-orchestration-diagnostics.ts";
import {classifyKnowledgeFailure} from "../adt-runtime/src/knowledge-search-contract.ts";
import type {WorkflowDefinitionRepository} from "./workflow-definition-repository.ts";
import type {WorkflowD1Database} from "./workflow-d1-storage.ts";
import type {RunRepositoryContext} from "./workflow-storage.ts";

const duration=(start:unknown,end:unknown)=>typeof start==="string"&&typeof end==="string"&&Number.isFinite(Date.parse(start))&&Number.isFinite(Date.parse(end))?Math.max(0,Date.parse(end)-Date.parse(start)):null;
const safeCategory=(value:unknown)=>(failureCategories as readonly unknown[]).includes(value)?value:null;
function safeAgentOptions(value:unknown){
  const options=value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:{},result:Record<string,unknown>={};
  if(typeof options.reasoningEffort==="string"&&openAIReasoningEfforts.some(value=>value===options.reasoningEffort))result.reasoningEffort=options.reasoningEffort;
  if(typeof options.verbosity==="string"&&openAIVerbosities.some(value=>value===options.verbosity))result.verbosity=options.verbosity;
  for(const [key,max] of [["maxOutputTokens",openAIMaxOutputTokens],["executionTimeoutSeconds",900]] as const)if(Number.isSafeInteger(options[key])&&Number(options[key])>0&&Number(options[key])<=max)result[key]=options[key];
  if(typeof options.managedGit==="boolean")result.managedGit=options.managedGit;
  return result;
}
const columns="r.id,r.workflow_id,r.workflow_revision,r.status,r.created_at,r.started_at,r.completed_at,r.updated_at,r.transition_count,r.failure_code";
const metadata=(row:Record<string,unknown>)=>({id:row.id,workflowId:row.workflow_id,workflowRevision:row.workflow_revision,generation:row.workflow_generation,status:row.status,createdAt:row.created_at,startedAt:row.started_at??null,completedAt:row.completed_at??null,updatedAt:row.updated_at,durationMs:duration(row.started_at,row.completed_at),failureCategory:safeCategory(row.failure_code)});

/** No caller-supplied SQL or repository identity. Queries project metadata before any response is built. */
export class AdtDataTools {
  private authoring?:AuthoringReaders;
  private db:WorkflowD1Database;
  private definitions:Pick<WorkflowDefinitionRepository,"listWorkflows"|"getWorkflow"|"getAgent">;
  private knowledge?:KnowledgeReader;private promptReader?:PromptReader;private resources?:ResourceReaders;
  constructor(db:WorkflowD1Database,definitions:Pick<WorkflowDefinitionRepository,"listWorkflows"|"getWorkflow"|"getAgent">,knowledge?:KnowledgeReader,promptReader?:PromptReader,resources?:ResourceReaders,authoring?:AuthoringReaders){this.authoring=authoring;this.db=db;this.definitions=definitions;this.knowledge=knowledge;this.promptReader=promptReader;this.resources=resources}
  async execute(name:AdtDataTool,input:unknown,context:RunRepositoryContext):Promise<unknown>{
    if(name==="adt_advisor_knowledge_search"){
      const query=adtDataArgumentSchemas[name].parse(input);
      if(!this.knowledge)return {available:false,reason:"knowledge_unavailable"};
      try{return await this.knowledge.search(query)}catch(error){
        if(error instanceof Error&&error.message==="knowledge_library_limit")return {available:false,reason:"knowledge_library_limit"};
        return {available:false,reason:"knowledge_unavailable",failure:classifyKnowledgeFailure(error,"query","knowledge_index_query_failed")};
      }
    }
    if(["adt_agent_prompt_read","adt_execution_content_read","adt_execution_errors_read","adt_tool_execution_read"].includes(name))return new AdtObservability(this.db,this.definitions,this.promptReader).execute(name,input,context);
    switch(name){
      case "adt_workflow_authoring_context":
        adtDataArgumentSchemas[name].parse(input);
        return readAuthoringContext(this.authoring);
      case "adt_workflow_validate":
        return validateCandidate(adtDataArgumentSchemas[name].parse(input),this.authoring);
      case "adt_workflow_definition_read":
        return readWorkflowTransfer(adtDataArgumentSchemas[name].parse(input),this.definitions,this.authoring?.layout);
      case "adt_resource_evidence":return readAdtResourceEvidence(this.db,context,input,this.resources);
      case "adt_workflows_list":{
        const {offset=0,limit=10,query=""}=adtDataArgumentSchemas[name].parse(input);
        const all=(await this.definitions.listWorkflows()).filter(item=>`${item.definition.id} ${item.definition.name}`.toLowerCase().includes(query.toLowerCase())).sort((a,b)=>a.definition.id.localeCompare(b.definition.id));
        const results=all.slice(offset,offset+limit).map(({definition,fileSha})=>({id:definition.id,name:definition.name,revision:fileSha,nodeCount:definition.nodes.length,executionLimit:definition.limits.maxStepExecutions}));
        return {results,nextOffset:offset+limit<all.length?offset+limit:null};
      }
      case "adt_workflow_read":{
        const {workflowId}=adtDataArgumentSchemas[name].parse(input),item=await this.definitions.getWorkflow(workflowId);
        if(!item)return {available:false,reason:"not_found"};
        const definition=item.definition,agentIds=[...new Set(definition.nodes.filter(node=>node.blockType==="agent").map(node=>(node.config as {agentId:string}).agentId))];
        const agents=await Promise.all(agentIds.map(async id=>{
          const entry=await this.definitions.getAgent(id),agent=entry?.definition;
          if(!agent)return {id,available:false};
          return {id:agent.id,name:agent.name,revision:entry.fileSha,connectionKey:agent.connectionKey,securityProfileId:agent.securityProfileId??null,tools:agent.tools??[],toolApproval:agent.toolApproval??"risk_based",executionLimits:agent.executionLimits??{},options:safeAgentOptions(agent.adapterOptions),prompt:"unavailable:sensitive_content"};
        }));
        // Only structural references and boolean context flags cross the model boundary.
        const nodes=definition.nodes.map(node=>{const config=node.config as Record<string,unknown>;return {id:node.id,blockType:node.blockType,blockVersion:node.blockVersion,...(node.blockType==="agent"?{agentId:config.agentId,context:config.context,conversation:config.conversation,toolRestrictions:config.toolRestrictions}:node.blockType==="subworkflow"?{workflowId:config.workflowId}:node.blockType==="condition"?{operator:config.operator,caseSensitive:config.caseSensitive}:usesInteractiveBlocks({nodes:[node]})?{
          outputPorts:workflowBlockRegistry.ports(node.blockType,node.blockVersion,"outputs",config).map(port=>port.id),
          ...(node.blockType==="human-decision"?{optionSource:config.source,routing:config.routing??"data"}:{}),
          ...(node.blockType==="human-input"?{questionSource:config.questionSource,required:config.required??true}:{}),
        }:{})}});
        return {available:true,id:definition.id,name:definition.name,revision:item.fileSha,nodes,edges:definition.edges,limits:definition.limits,agents,excluded:["prompts","starter_input","condition_text","approval_text","publication_content","credentials"]};
      }
      case "adt_executions_list":{
        const {offset=0,limit=10,...filters}=adtDataArgumentSchemas[name].parse(input),where=adtRunScope(context,filters,this.db.dialect);
        const rows=(await this.db.prepare(`SELECT ${columns},r.workflow_generation FROM workflow_runs r WHERE ${where.sql} ORDER BY r.created_at DESC,r.id DESC LIMIT ? OFFSET ?`).bind(...where.values,limit+1,offset).all<Record<string,unknown>>()).results??[];
        return {results:rows.slice(0,limit).map(metadata),nextOffset:rows.length>limit?offset+limit:null,content:"unavailable:sensitive_content"};
      }
      case "adt_execution_read":{
        const {runId,offset=0,limit=10}=adtDataArgumentSchemas[name].parse(input),where=adtRunScope(context,{},this.db.dialect);
        const row=await this.db.prepare(`SELECT ${columns},r.workflow_generation,r.orchestration_diagnostics_json FROM workflow_runs r WHERE ${where.sql} AND r.id=?`).bind(...where.values,runId).first<Record<string,unknown>>();
        if(!row)return {available:false,reason:"not_found"};
        const attempts=(await this.db.prepare(`SELECT a.step_id,a.graph_activation_id,a.iteration,a.attempt,a.agent_id,a.connection_key,a.status,a.started_at,a.completed_at,a.failure_category,a.retryable,a.provider_poll_count FROM workflow_step_attempts a JOIN workflow_runs r ON r.id=a.run_id WHERE ${where.sql} AND r.id=? ORDER BY a.iteration,a.rowid,a.attempt LIMIT ? OFFSET ?`).bind(...where.values,runId,limit+1,offset).all<Record<string,unknown>>()).results??[];
        const journal=(await this.db.prepare(`SELECT c.node_id,c.activation_id,c.generation,c.iteration,c.attempt,c.state,c.provider,c.model,c.model_turns,c.tool_executions,c.tokens_used,c.active_ms FROM agent_continuations c JOIN workflow_runs r ON r.id=c.run_id WHERE ${where.sql} AND r.id=? ORDER BY c.node_id,c.iteration,c.attempt LIMIT ? OFFSET ?`).bind(...where.values,runId,limit+1,offset).all<Record<string,unknown>>()).results??[];
        let diagnostic;try{diagnostic=parseWorkflowOrchestrationDiagnostic(JSON.parse(String(row.orchestration_diagnostics_json)))}catch{}
        return {available:true,...metadata(row),transitions:row.transition_count,attempts:attempts.slice(0,limit).map(a=>({stepId:a.step_id,activationId:a.graph_activation_id??null,agentId:a.agent_id,connectionKey:a.connection_key,iteration:a.iteration,attempt:a.attempt,status:a.status,startedAt:a.started_at??null,completedAt:a.completed_at??null,durationMs:duration(a.started_at,a.completed_at),failureCategory:safeCategory(a.failure_category),retryable:a.retryable===null?null:Boolean(a.retryable),providerPollCount:a.provider_poll_count})),nextOffset:attempts.length>limit?offset+limit:null,agentProgress:journal.slice(0,limit).map(c=>({nodeId:c.node_id,activationId:c.activation_id,generation:c.generation,iteration:c.iteration,attempt:c.attempt,state:c.state,provider:c.provider,model:c.model,modelTurns:c.model_turns,toolExecutions:c.tool_executions,reportedTokens:c.tokens_used,activeMs:c.active_ms})),agentProgressNextOffset:journal.length>limit?offset+limit:null,diagnostic:diagnostic?{stage:diagnostic.stage,category:diagnostic.category,code:diagnostic.orchestrationCode,consecutiveFailures:diagnostic.consecutiveFailures,observedAt:diagnostic.observedAt}:null,content:"unavailable:sensitive_content"};
      }
      case "adt_execution_metrics":{
        const {compare,...filters}=adtDataArgumentSchemas[name].parse(input);
        if(this.db.dialect==="postgres"){
          const observedAt = new Date();
          const [primary, comparison] = await Promise.all([
            executionAnalytics(this.db,context,filters,observedAt),
            compare ? executionAnalytics(this.db,context,compare,observedAt) : undefined,
          ]);
          return { ...primary, ...(comparison ? { comparison } : {}) };
        }
        const where=adtRunScope(context,filters,this.db.dialect);
        const rows=(await this.db.prepare(`SELECT ${columns},(SELECT count(*) FROM workflow_step_attempts a WHERE a.run_id=r.id AND a.attempt>1) AS retries,(SELECT count(*) FROM agent_continuations c WHERE c.run_id=r.id) AS journaled_activations,(SELECT COALESCE(sum(c.tokens_used),0) FROM agent_continuations c WHERE c.run_id=r.id) AS reported_tokens FROM workflow_runs r WHERE ${where.sql} ORDER BY r.created_at DESC,r.id DESC LIMIT 1001`).bind(...where.values).all<Record<string,unknown>>()).results??[],sample=rows.slice(0,1000),durations=sample.map(row=>duration(row.started_at,row.completed_at)).filter((value):value is number=>value!==null);
        return {sampleSize:sample.length,truncated:rows.length>1000,sampleOrder:"newest_first",statuses:Object.fromEntries(["queued","running","waiting_approval","cancelling","succeeded","failed","cancelled","rejected"].map(status=>[status,sample.filter(row=>row.status===status).length])),meanCompletedDurationMs:durations.length?durations.reduce((a,b)=>a+b,0)/durations.length:null,durationSampleSize:durations.length,retries:sample.reduce((sum,row)=>sum+Number(row.retries),0),tokens:{available:sample.some(row=>Number(row.journaled_activations)>0),recordedTotal:sample.reduce((sum,row)=>sum+Number(row.reported_tokens),0),coverage:"journaled_provider_reports_only",zeroMayMeanUnreported:true},cost:{available:false,reason:"not_recorded"}};
      }
    }
  }
}

export {sameRepositoryContext};
