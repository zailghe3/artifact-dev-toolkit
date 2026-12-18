"use client";
import {describeDiagnostic,workflowDiagnostics} from "@/lib/workflow-diagnostics";
import { WorkflowAgentOutputEditor, WorkflowConditionEditor } from "./WorkflowConditionEditor";
import { compareConditionSourceIds, DEFAULT_CONDITION_V2 } from "../adt-runtime/src/workflow-condition.ts";
import { WorkflowSkillRestrictions } from "./WorkflowSkillRestrictions";
import { WorkflowConversationAgentSettings } from "./WorkflowConversationAgentSettings";
import {WorkflowAgentToolRestrictions} from "@/components/WorkflowAgentToolRestrictions";
import {FormActions,Panel,buttonStyles} from "@/components/Ui";
import {useCallback,useReducer,useRef,useState, type DragEvent, type FormEvent} from "react";
import {flushSync} from "react-dom";
import {ChevronDown} from "lucide-react";
import {useRouter} from "next/navigation";
import {addEdge,Background,Controls,Handle,Position,ReactFlow,type Connection,type Edge,type IsValidConnection,type Node,type OnEdgesChange,type OnNodesChange,type ReactFlowInstance,type Viewport,type XYPosition} from "@xyflow/react";
import {definitionIdDraftReducer,DEFINITION_ID_MAX_LENGTH} from "@/lib/definition-id";
import {MAX_STEP_EXECUTIONS,WORKFLOW_RUN_INPUT_MAX_LENGTH,workflowDefinitionV2Schema,type WorkflowDefinitionV2} from "@/lib/workflow-definitions";
import {normalizeWorkflowLayout,placeNodeInViewport,type WorkflowLayoutV1} from "@/lib/workflow-layout";
import {apiErrorMessage} from "@/lib/api-request";
import {persistWorkflowLayout,persistWorkflowSemantics} from "@/lib/workflow-editor-persistence";
import {canContinueWorkflowConversation,createPublishNode,publishAvailability,publishUnavailableMessage,type WorkflowEditorAgent} from "@/lib/workflow-publish-authoring";
import {PendingButtonContent} from "@/components/PendingButtonContent";
import {workflowBlockPresentation,workflowGraphNodeClass} from "@/components/WorkflowGraphNodeStyles";
import {WorkflowBlockLabel} from "@/components/WorkflowBlockLabel";
import {WorkflowWaypointEdge} from "@/components/WorkflowWaypointEdge";

import {hydrateWorkflowEditor,isInteractiveEditorBlock,workflowDefinitionFromEditor,type ReusableWorkflow} from "@/lib/workflow-editor-state";
import {parseWorkflowTransfer,type WorkflowTransfer} from "@/lib/workflow-transfer";
import {workflowAuthoringFindings} from "@/lib/workflow-authoring-preflight";
import {WorkflowTextAuthoring} from "@/components/WorkflowTextAuthoring";

import { WorkflowInteractiveBlockEditor, WorkflowInteractiveGraphNode } from "@/components/WorkflowInteractiveBlockEditor";
import { workflowBlockRegistry } from "@/lib/workflow-block-registry";
import { draggedWorkflowBlock, WorkflowBlockPalette, workflowBlockDragType, type PaletteBlock } from "./WorkflowBlockPalette";

type Agent=WorkflowEditorAgent;type SavedLayout={definition:WorkflowLayoutV1;fileSha:string};
function AgentNode({data}:{data:{label:string}}){return <div className={workflowGraphNodeClass("agent")} ><Handle id="in" type="target" position={Position.Left}/><WorkflowBlockLabel type="agent">{data.label}</WorkflowBlockLabel><Handle id="out" type="source" position={Position.Right}/></div>}
function ConditionNode(props: Parameters<typeof WorkflowInteractiveGraphNode>[0]){
 if (props.data.blockVersion===2) return <WorkflowInteractiveGraphNode {...props}/>;
 return <div className={workflowGraphNodeClass("condition")} ><Handle id="in" type="target" position={Position.Left}/><WorkflowBlockLabel type="condition">Condition</WorkflowBlockLabel><Handle id="true" type="source" position={Position.Right} style={{top:"35%"}}/><span className="block text-right text-xs">true</span><Handle id="false" type="source" position={Position.Right} style={{top:"70%"}}/><span className="block text-right text-xs">false</span></div>}
function KnowledgeProposalNode(){return <div className={workflowGraphNodeClass("knowledge-proposal")}>
 <Handle id="in" type="target" position={Position.Left}/><WorkflowBlockLabel type="knowledge-proposal">Knowledge Proposal</WorkflowBlockLabel><span className="block text-xs">Optional review</span><Handle id="out" type="source" position={Position.Right}/>
 </div>}
function SubworkflowNode({data}:{data:{label:string;missing?:boolean}}){return <div className={workflowGraphNodeClass("subworkflow",data.missing)}><Handle id="in" type="target" position={Position.Left}/><WorkflowBlockLabel type="subworkflow">{data.label}</WorkflowBlockLabel><span className="block text-xs">Reusable workflow</span><Handle id="out" type="source" position={Position.Right}/></div>}
function PublishGitHubPrNode(){return <div className={workflowGraphNodeClass("publish-github-pr")}><Handle id="managed-result" type="target" position={Position.Left}/><WorkflowBlockLabel type="publish-github-pr">Publish GitHub PR</WorkflowBlockLabel><span className="block text-xs">Managed Codex result</span><Handle id="pull-request" type="source" position={Position.Right}/></div>}
function JoinNode(){return <div className={workflowGraphNodeClass("join")}><Handle id="in" type="target" position={Position.Left}/><WorkflowBlockLabel type="join">Join</WorkflowBlockLabel><span className="block text-xs">Wait for every branch</span><Handle id="out" type="source" position={Position.Right}/></div>}
const nodeTypes={agent:AgentNode,condition:ConditionNode,approval:WorkflowInteractiveGraphNode,"human-input":WorkflowInteractiveGraphNode,"human-edit":WorkflowInteractiveGraphNode,
 "human-decision":WorkflowInteractiveGraphNode,"select-output":WorkflowInteractiveGraphNode,"display-output":WorkflowInteractiveGraphNode,"improvement-proposal":WorkflowInteractiveGraphNode,"artifact-proposal":WorkflowInteractiveGraphNode,"knowledge-proposal":KnowledgeProposalNode,join:JoinNode,subworkflow:SubworkflowNode,"publish-github-pr":PublishGitHubPrNode},edgeTypes={waypoint:WorkflowWaypointEdge};
export function WorkflowDefinitionEditor(props:{agents:Agent[];reusableWorkflows?:ReusableWorkflow[];initial?:WorkflowDefinitionV2;fileSha?:string;initialLayout?:SavedLayout;authoringContext?:string;existingWorkflowIds?:string[];draftId?:string}){return <V2Editor {...props} initial={props.initial}/>;}
function V2Editor({agents,reusableWorkflows=[],initial,fileSha,initialLayout,authoringContext="",existingWorkflowIds=[],draftId}:{agents:Agent[];reusableWorkflows?:ReusableWorkflow[];initial?:WorkflowDefinitionV2;fileSha?:string;initialLayout?:SavedLayout;authoringContext?:string;existingWorkflowIds?:string[];draftId?:string}){
 const router=useRouter(),workflow=initial;
 const [hydrated]=useState(()=>workflow?hydrateWorkflowEditor(workflow,initialLayout?.definition,agents,reusableWorkflows):undefined);
 const [nodes,setNodes]=useState<Node[]>(()=>hydrated?.nodes??[]);
 const graphRef=useRef<HTMLDivElement>(null);
 const blockSettingsHeading=useRef<HTMLHeadingElement>(null);
 const flow=useRef<ReactFlowInstance<Node, Edge>>(null);
 const [expandedBlocks,setExpandedBlocks]=useState<ReadonlySet<string>>(() => new Set());
 const [confirmRemoval,setConfirmRemoval]=useState<string>();
 const [edges,setEdges]=useState<Edge[]>(()=>hydrated?.edges??[]),[viewport,setViewport]=useState<Viewport>(hydrated?.viewport??{x:0,y:0,zoom:1}),[layoutSha,setLayoutSha]=useState(initialLayout?.fileSha),[workflowSha,setWorkflowSha]=useState(fileSha),[exposableAsBlock,setExposableAsBlock]=useState(workflow?.exposableAsBlock??false),[description,setDescription]=useState(workflow?.description??""),[runInputTemplate,setRunInputTemplate]=useState(workflow?.runInputTemplate??""),[maxStepExecutions,setMaxStepExecutions]=useState<number|"">(workflow?.limits.maxStepExecutions??32),[createdId,setCreatedId]=useState<string>(),[error,setError]=useState(""),[status,setStatus]=useState(""),[pending,setPending]=useState<"workflow"|"layout">();
 const [executionPolicy,setExecutionPolicy]=useState(workflow?.executionPolicy);
 const [knowledgeQuery,setKnowledgeQuery]=useState(workflow?.knowledgeQuery??"");
 const [edgeWaypoints,setEdgeWaypoints]=useState<Record<string,{x:number;y:number}[]>>(hydrated?.edgeWaypoints??{});
 const [identity,updateIdentity]=useReducer(definitionIdDraftReducer,{name:workflow?.name??"",id:workflow?.id??draftId??"",idOverridden:Boolean(workflow||draftId)});
 const [reusableWorkflowId,setReusableWorkflowId]=useState(reusableWorkflows[0]?.id??"");
 const routedEdges:Edge[]=edges.map(edge=>({...edge,type:"waypoint",data:{waypoints:edgeWaypoints[edge.id],onChange:(points:{x:number;y:number}[])=>setEdgeWaypoints(old=>({...old,[edge.id]:points}))}}));
 const onNodesChange=useCallback<OnNodesChange>(changes=>setNodes(current=>changes.applyTo(current)),[]);
 const onEdgesChange=useCallback<OnEdgesChange>(changes=>setEdges(current=>changes.applyTo(current)),[setEdges]);
 const onConnect=useCallback((connection:Connection)=>setEdges(current=>addEdge({...connection,type:"waypoint",id:`edge-${connection.source}-${connection.sourceHandle??"out"}-${connection.target}`,label:connection.sourceHandle&& !["out","pull-request"].includes(connection.sourceHandle)?connection.sourceHandle:undefined},current)),[setEdges]);
 const isValidConnection: IsValidConnection<Edge> = connection => {
  const source = nodes.find(node => node.id === connection.source);
  if (!source || !isInteractiveEditorBlock(source.type ?? "", Number(source.data.blockVersion))) return true;
  try {
   const port = workflowBlockRegistry.port(source.type!, Number(source.data.blockVersion), "outputs",
    connection.sourceHandle ?? undefined, source.data.config);
   const routed = source.type === "condition" || source.type === "approval" || source.type === "human-decision" &&
    (source.data.config as { routing?: string }).routing === "branches";
   return !routed || !edges.some(edge => edge.source === source.id && edge.sourceHandle === port);
  } catch { return false; }
 };
 const publishState = publishAvailability(nodes, agents);
 function openBlock(id: string) {
  setExpandedBlocks(current => current.has(id) ? current : new Set([...current, id]));
 }
 function locateBlock(id: string) {
  openBlock(id);
  const header = graphRef.current?.ownerDocument.getElementById(`configure-${id}`);
  header?.focus();
  header?.scrollIntoView({ block: "nearest" });
 }
 function revealInvalidBlock(event: FormEvent<HTMLFormElement>) {
  const field = event.target;
  if (!(field instanceof HTMLElement)) return;
  const card = field.closest<HTMLElement>("[data-workflow-block]");
  const id = card?.dataset.workflowBlock;
  if (!id) return;
  // Native validation focuses the first invalid control after dispatching invalid events.
  // Open its disclosure synchronously so that control is eligible for focus.
  for (let parent = field.parentElement; parent && parent !== card; parent = parent.parentElement) {
   if (parent instanceof HTMLDetailsElement) parent.open = true;
  }
  flushSync(() => openBlock(id));
 }
 function unavailableBlock({ type, managed }: PaletteBlock) {
  if (type === "agent" && !(managed ? agents.some(agent => agent.publishEligible) : agents.length)) {
   return "Configure an Agent in Workflows to add it here.";
  }
  if (type === "subworkflow" && !reusableWorkflows.some(value => value.id === reusableWorkflowId)) {
   return "Expose a compatible Workflow as a reusable block first.";
  }
  if (type === "publish-github-pr" && !publishState.available) return publishUnavailableMessage(publishState.reason);
 }
 function addBlock(block: PaletteBlock, drop?: XYPosition) {
  if (unavailableBlock(block)) return false;
  const { type, version, managed } = block;
  const prefix = type === "agent" ? "node" : type === "knowledge-proposal" ? "knowledge" : type === "publish-github-pr" ? "publish" : type;
  const id = `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  const registered = workflowBlockRegistry.resolve(type, version);
  setNodes(current => {
   const position = drop ?? placeNodeInViewport(flow.current?.getViewport() ?? viewport,
    { width: graphRef.current?.clientWidth ?? 0, height: graphRef.current?.clientHeight ?? 0 },
    current.map(node => node.position), { x: current.length * 220, y: 180 });
   if (type === "publish-github-pr") {
    const { node } = createPublishNode(current, agents, id, position);
    return node ? [...current, node] : current;
   }

   let data: Record<string, unknown>;
   if (type === "agent") {
    const agent = managed ? agents.find(item => item.publishEligible) : agents[0];
    if (!agent) return current;
    data = { label: agent.name, agentId: agent.id, blockVersion: version, publishOutput: false, includeRunInput: false, includeNodeOutputs: [] };
   } else if (type === "subworkflow") {
    const reusable = reusableWorkflows.find(value => value.id === reusableWorkflowId);
    if (!reusable) return current;
    data = { workflowId: reusable.id, label: reusable.name };
   } else if (type === "knowledge-proposal") {
    data = { label: registered.ui.label, sectionLabel: "" };
   } else if (isInteractiveEditorBlock(type, version)) {
    data = { label: registered.ui.label, blockVersion: version, config: structuredClone(registered.authoring.configTemplate) };
   } else {
    data = structuredClone(registered.authoring.configTemplate) as Record<string, unknown>;
   }
   return [...current, { id, type, position, data }];
  });
  openBlock(id);
  return true;
 }
 function removeBlock(id: string) {
  setNodes(current => current.filter(node => node.id !== id).map(node => {
   const outputs = node.data.includeNodeOutputs;
   return Array.isArray(outputs) && outputs.includes(id)
     ? { ...node, data: { ...node.data, includeNodeOutputs: outputs.filter(output => output !== id) } }
     : node;
  }));
  setEdges(current => current.filter(edge => edge.source !== id && edge.target !== id));
  setExpandedBlocks(current => new Set([...current].filter(key => key !== id)));
  setConfirmRemoval(undefined);
  blockSettingsHeading.current?.focus();
 }
 function dropBlock(event: DragEvent<HTMLDivElement>) {
  const block = draggedWorkflowBlock(event.dataTransfer.getData(workflowBlockDragType));
  if (!block || !flow.current) return;
  event.preventDefault();
  addBlock(block, flow.current.screenToFlowPosition({ x: event.clientX, y: event.clientY }));
 }
 const currentDefinition=workflowDefinitionFromEditor({id:identity.id,name:identity.name,description,runInputTemplate,knowledgeQuery,exposableAsBlock,executionPolicy,maxStepExecutions},nodes,edges),[savedWorkflow,setSavedWorkflow]=useState<WorkflowDefinitionV2|undefined>(()=>workflow?currentDefinition:undefined),positions=Object.fromEntries(nodes.map(node=>[node.id,node.position])),currentLayout=/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(currentDefinition.id)?normalizeWorkflowLayout(currentDefinition,positions,viewport,edgeWaypoints):undefined;
 const [layoutRetryRequired,setLayoutRetryRequired]=useState(false),[persistedLayout,setPersistedLayout]=useState<WorkflowLayoutV1|undefined>(()=>initialLayout?.definition??(workflow?normalizeWorkflowLayout(workflow,positions,viewport,edgeWaypoints):undefined));
 const semanticDirty=Boolean(savedWorkflow)&&JSON.stringify(currentDefinition)!==JSON.stringify(savedWorkflow),layoutDirty=layoutRetryRequired||(Boolean(persistedLayout)&&Boolean(currentLayout)&&JSON.stringify(currentLayout)!==JSON.stringify(persistedLayout));
 const rawIssues = workflowDefinitionV2Schema.safeParse(currentDefinition).error?.issues ?? [];
 const issues = workflowDiagnostics(rawIssues.map(issue=>({...issue,path:["definition",...issue.path]})),currentDefinition)
  .map(issue=>({path:issue.path.slice(1),message:describeDiagnostic(issue)}));
 const findings = workflowAuthoringFindings(currentDefinition, agents, reusableWorkflows, workflow ? [] : existingWorkflowIds);
 const nodeIssues = new Map<string, Set<string>>();
 function addNodeIssue(id: string | undefined, message: string) {
  if (!id) return;
  const messages = nodeIssues.get(id) ?? new Set<string>();
  messages.add(message);
  nodeIssues.set(id, messages);
 }
 for (const { nodeId, message } of findings) addNodeIssue(nodeId, message);
 for (const issue of issues) {
  const [section, index] = issue.path;
  if (typeof index !== "number") continue;
  if (section === "nodes") addNodeIssue(nodes[index]?.id, issue.message);
  if (section === "edges") {
   addNodeIssue(edges[index]?.source, issue.message);
   addNodeIssue(edges[index]?.target, issue.message);
  }
 }
 const preflight = [...new Set([
  ...findings.map(finding => finding.message),
  ...(currentDefinition.nodes.some(node=>isInteractiveEditorBlock(node.blockType,node.blockVersion)||node.blockType==="agent"&&node.blockVersion===5)
   ? issues.filter(issue=>issue.path[0]==="nodes"||issue.path[0]==="edges").map(issue=>issue.message) : []),
 ])];
 const [pendingTransfer,setPendingTransfer]=useState<WorkflowTransfer>();
 const [importError,setImportError]=useState<Extract<ReturnType<typeof parseWorkflowTransfer>,{ok:false}>>();
 const [imported,setImported]=useState(false);
 const meaningfulDraft=workflow?semanticDirty||layoutDirty:Boolean(identity.name||identity.id||description||runInputTemplate||knowledgeQuery||exposableAsBlock||executionPolicy||nodes.length||edges.length||maxStepExecutions!==32);
 function loadTransfer(transfer:WorkflowTransfer){
  const layout=transfer.layout??(workflow?normalizeWorkflowLayout(transfer.definition,positions,viewport,edgeWaypoints):undefined);
  const next=hydrateWorkflowEditor(transfer.definition,layout,agents,reusableWorkflows);
  setExpandedBlocks(new Set());setConfirmRemoval(undefined);setNodes(next.nodes);setEdges(next.edges);setViewport(next.viewport);setEdgeWaypoints(next.edgeWaypoints);
  updateIdentity({type:"id",value:next.fields.id});updateIdentity({type:"name",value:next.fields.name});
  setDescription(next.fields.description);setRunInputTemplate(next.fields.runInputTemplate);setKnowledgeQuery(next.fields.knowledgeQuery??"");setExposableAsBlock(next.fields.exposableAsBlock);setExecutionPolicy(next.fields.executionPolicy);setMaxStepExecutions(next.fields.maxStepExecutions);
  setPendingTransfer(undefined);setImportError(undefined);setError("");setStatus(workflow?"Edit loaded. Review the unsaved changes before saving.":"Workflow loaded as an unsaved draft. Review it before creating.");setImported(true);
 }
 function requestImport(text:string){
  setPendingTransfer(undefined);const result=parseWorkflowTransfer(text);
  if(!result.ok){setImportError(result);return}setImportError(undefined);
  if(workflow && result.transfer.definition.id!==workflow.id){
   const message="Keep the ID of the Workflow being edited. Use New workflow to create a different ID.";
   setImportError({ok:false,error:message,truncated:false,diagnostics:[{
    code:"workflow_edit_id_mismatch",severity:"error",stage:"definition",path:["definition","id"],message,
   }]});
   return;
  }
  if(meaningfulDraft)setPendingTransfer(result.transfer);else loadTransfer(result.transfer);
 }
 async function persistCurrentLayout(value:WorkflowDefinitionV2,expectedWorkflowSha=workflowSha){const layout=normalizeWorkflowLayout(value,positions,viewport,edgeWaypoints);if(!expectedWorkflowSha)throw new Error("Workflow revision is unavailable. Refresh and reconcile before saving layout.");const savedSha=await persistWorkflowLayout(fetch,layout,layoutSha,expectedWorkflowSha);setLayoutSha(savedSha);setPersistedLayout(layout);setLayoutRetryRequired(false)}
 async function saveLayout(){if(!savedWorkflow||pending||semanticDirty)return;setPending("layout");setError("");setStatus("Saving layout…");try{await persistCurrentLayout(savedWorkflow);setStatus("Layout saved. No Workflow definition changes were pending.");}catch(cause){setStatus("");setError(apiErrorMessage(cause,cause instanceof Error?cause.message:"Layout could not be saved.","Check the current layout before retrying."));}finally{setPending(undefined)}}
 async function submit(event:React.FormEvent<HTMLFormElement>){
  event.preventDefault();if(pending||createdId||preflight.length)return;setPending("workflow");setError("");setStatus("Saving Workflow and layout…");const value=currentDefinition;
  if(workflow){
   let semanticsSaved=false;
   try{
    let semanticSha=workflowSha;
    if(semanticDirty){semanticSha=await persistWorkflowSemantics(fetch,value,workflowSha);setWorkflowSha(semanticSha);setSavedWorkflow(value);semanticsSaved=true;}
    try{await persistCurrentLayout(value,semanticSha);setStatus(semanticsSaved?"Workflow and layout saved.":"Layout saved. No Workflow definition changes were pending.");}
    catch(cause){
     if(semanticsSaved)setLayoutRetryRequired(true);
     setStatus("");
     const message=semanticsSaved?"Workflow saved, but layout could not be saved.":"Layout could not be saved.";
     setError(message+" "+apiErrorMessage(cause,"The Workflow definition has no pending changes.","Check the current layout before retrying."));
    }
   }catch(cause){setStatus("");setError(apiErrorMessage(cause,"Workflow could not be saved.","Check the current Workflow before saving again."));}
   finally{setPending(undefined)}
   return;
  }
  try{
   const semanticSha=await persistWorkflowSemantics(fetch,value,workflowSha);
   try{await persistWorkflowLayout(fetch,normalizeWorkflowLayout(value,positions,viewport,edgeWaypoints),undefined,semanticSha);}
   catch(cause){
    setStatus("");setCreatedId(value.id);setPending(undefined);
    setError("Workflow was created. The optional layout save could not be confirmed. "+apiErrorMessage(cause,"Open the created Workflow to inspect its layout.","Open the created Workflow and check its layout before saving again."));
    return;
   }
   router.push(`/workflows/definitions/${value.id}`);router.refresh();
  }catch(cause){setStatus("");setError(apiErrorMessage(cause,"Workflow could not be saved.","Check the current Workflow before saving again."));setPending(undefined);}
 }

 const reaches=(source:string,target:string)=>{const seen=new Set<string>();const visit=(id:string):boolean=>id===target?true:seen.has(id)?false:(seen.add(id),edges.filter(edge=>edge.source===id).some(edge=>visit(edge.target)));return visit(source)};
 const contextSources=(consumerId:string,includePrevious=false)=>nodes.filter(candidate=>candidate.type==="agent"&&
   (candidate.id!==consumerId?reaches(candidate.id,consumerId):includePrevious&&edges.some(edge=>edge.source===consumerId&&reaches(edge.target,consumerId)))&&
   Boolean(candidate.data.publishOutput)).sort((a,b)=>a.id.localeCompare(b.id));
 const conversationSources=(consumerId:string)=>{const target=nodes.find(value=>value.id===consumerId),agent=agents.find(value=>value.id===target?.data.agentId);if(!agent||agent.adapter!=="codex-runner"||agent.agentContinueFrom)return[];return nodes.filter(candidate=>{if(candidate.type!=="agent"||candidate.id===consumerId||!reaches(candidate.id,consumerId))return false;const source=agents.find(value=>value.id===candidate.data.agentId);return canContinueWorkflowConversation(source,agent)}).sort((a,b)=>a.id.localeCompare(b.id))};
 const updateAgentContext=(nodeId:string,change:Record<string,unknown>)=>setNodes(old=>old.map(item=>item.id===nodeId?{...item,data:{...item.data,blockVersion:Math.max(2,Number(item.data.blockVersion)||2),...change}}:item));
 const changeBlockConfig=(nodeId:string,config:Record<string,unknown>)=>{
  setNodes(old=>old.map(item=>item.id===nodeId?{...item,data:{...item.data,config}}:item));
  if (config.errorRoute===false) setEdges(old=>old.filter(edge=>edge.source!==nodeId||edge.sourceHandle!=="error"));
 };
 const setPublishOutput=(nodeId:string,enabled:boolean)=>setNodes(old=>old.map(item=>item.id===nodeId?{...item,data:{...item.data,blockVersion:Math.max(2,Number(item.data.blockVersion)||2),publishOutput:enabled}}:enabled||item.type!=="agent"?item:{...item,data:{...item.data,includeNodeOutputs:(Array.isArray(item.data.includeNodeOutputs)?item.data.includeNodeOutputs:[]).filter(value=>value!==nodeId)}}));
 return <form onSubmit={submit} onInvalid={revealInvalidBlock} className="mt-6 grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4"><WorkflowTextAuthoring editing={Boolean(workflow)} context={authoringContext} onLoad={requestImport} error={importError} disabled={Boolean(pending)||Boolean(createdId)} onTextChange={()=>{setPendingTransfer(undefined);setImportError(undefined)}}/>{pendingTransfer&&<Panel role="group" aria-label="Replace unsaved Workflow draft"><p>Your unsaved Workflow draft will be replaced. Nothing will be saved.</p><button type="button" className={buttonStyles.secondary} onClick={()=>setPendingTransfer(undefined)}>Cancel</button><button type="button" className={buttonStyles.danger} onClick={()=>loadTransfer(pendingTransfer)}>Replace unsaved draft</button></Panel>}{preflight.length>0&&<div role="alert">{preflight.map(message=><p key={message}>{message}</p>)}</div>}<p className="text-sm">Workflow graph changes (blocks and connections) are semantic. Dragging changes presentation layout only.</p><label>Name *<input name="name" required value={identity.name} onChange={e=>updateIdentity({type:"name",value:e.target.value})} className="adt-field"/></label><label>ID *<input name="id" required readOnly={Boolean(workflow)} value={identity.id} onChange={e=>updateIdentity({type:"id",value:e.target.value})} maxLength={DEFINITION_ID_MAX_LENGTH} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" className="adt-field"/></label><label><input type="checkbox" checked={exposableAsBlock} onChange={event=>setExposableAsBlock(event.target.checked)}/> Expose as reusable block</label><label>Execution policy<select className="adt-field" value={executionPolicy??""} onChange={event=>{
  const selected=event.target.value;
  setExecutionPolicy(selected==="standard"||selected==="read-only"?selected:undefined);
 }}><option value="">Inherit from Agents and reusable Workflows</option><option value="read-only">Read-only</option><option value="standard">Standard (ordinary grants)</option></select></label><label>Published knowledge query<input className="adt-field" name="knowledgeQuery" value={knowledgeQuery} maxLength={120}
  onChange={event=>setKnowledgeQuery(event.target.value)}/></label><label>Description<textarea name="description" value={description} onChange={event=>setDescription(event.target.value)} className="adt-field"/></label><label>Run input template (optional)<textarea name="runInputTemplate" value={runInputTemplate} onChange={event=>setRunInputTemplate(event.target.value)} maxLength={WORKFLOW_RUN_INPUT_MAX_LENGTH} className="adt-field min-h-32"/></label><label>Maximum block executions per run<input aria-describedby="execution-limit-help" type="number" min={1} max={MAX_STEP_EXECUTIONS} value={maxStepExecutions} onChange={event=>setMaxStepExecutions(event.target.value===""?"":Number(event.target.value))} className="adt-field"/></label><p id="execution-limit-help" className="text-sm">Each block activation counts. A paused Approval counts once when resumed. Provider polling and retries do not. Reaching this bound fails the run before another graph activation.</p>
 <WorkflowBlockPalette add={addBlock} unavailable={unavailableBlock} offerManagedAgent={publishState.reason==="eligible-agent-not-added"}
   reusableWorkflows={reusableWorkflows} reusableWorkflowId={reusableWorkflowId} setReusableWorkflowId={setReusableWorkflowId}>
   <div ref={graphRef} className="workflow-graph h-full min-w-0 flex-1 rounded-lg border border-border bg-card"
     onDragOver={event => {
       if (!event.dataTransfer.types.includes(workflowBlockDragType)) return;
       event.preventDefault();
       event.dataTransfer.dropEffect = "copy";
     }} onDrop={dropBlock}>
     <ReactFlow nodes={nodes} edges={routedEdges} edgeTypes={edgeTypes} nodeTypes={nodeTypes} onNodesChange={onNodesChange}
       onEdgesChange={onEdgesChange} onConnect={onConnect} isValidConnection={isValidConnection}
       onInit={instance => { flow.current = instance; }} onNodeDoubleClick={(_, node) => locateBlock(node.id)}
       onMoveEnd={(_,next)=>setViewport(next)} viewport={viewport} onViewportChange={setViewport} deleteKeyCode={null}
       fitView={!initialLayout&&!imported}><Background/><Controls/></ReactFlow>
   </div>
 </WorkflowBlockPalette>
 {publishState.available && <p id="publish-github-pr-help" className="text-sm text-muted-foreground">Connect an eligible Agent directly to the Publish block. Use its Source Agent selector to change the source.</p>}
 <section aria-labelledby="block-settings-heading">
   <header className="flex flex-wrap items-center justify-between gap-2">
     <h2 ref={blockSettingsHeading} id="block-settings-heading" tabIndex={-1} className="text-xl font-bold">Block settings</h2>
     <div className="flex flex-wrap gap-1">
       {nodes.filter(node => node.selected).map(node => <button key={node.id} type="button" className={buttonStyles.subtle} onClick={() => locateBlock(node.id)}>
         Configure {node.id}
       </button>)}
       <button type="button" className={buttonStyles.subtle} disabled={nodes.every(node => expandedBlocks.has(node.id))}
         onClick={() => setExpandedBlocks(new Set(nodes.map(node => node.id)))}>Expand all</button>
       <button type="button" className={buttonStyles.subtle} disabled={nodes.every(node => !expandedBlocks.has(node.id))}
         onClick={() => setExpandedBlocks(new Set())}>Collapse all</button>
     </div>
   </header>
   <div className="mt-3 grid gap-2">
     {nodes.map(node => {
       const type = node.type!;
       const registered = workflowBlockRegistry.resolve(type, Number(node.data.blockVersion ?? 1));
       const { icon: Icon, color } = workflowBlockPresentation(type);
       const config = node.data.config as Record<string, unknown> | undefined;
       const label = String(config?.label || config?.question || config?.message || node.data.sectionLabel || node.data.label || node.data.value || registered.ui.label);
       const problems = nodeIssues.get(node.id);
       const expanded = expandedBlocks.has(node.id);
       const configId = `block-config-${node.id}`;
       return <article key={node.id} data-workflow-block={node.id} className={`rounded-lg border border-border ${node.selected ? "ring-2 ring-ring" : ""}`}>
         <h3>
           <button id={`configure-${node.id}`} type="button" aria-expanded={expanded} aria-controls={configId}
             className={`flex min-h-11 w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border px-3 py-2 text-left text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${color}`}
             onClick={() => setExpandedBlocks(current => {
               const next = new Set(current);
               if (next.has(node.id)) next.delete(node.id);
               else next.add(node.id);
               return next;
             })}>
             <Icon className="size-4 shrink-0" aria-hidden="true" />
             <strong>{registered.ui.label}</strong>
             {label !== registered.ui.label && <span className="max-w-full truncate">{label}</span>}
             <code className="text-xs opacity-80">{node.id}</code>
             {problems?.size ? <span className="rounded bg-background px-1.5 text-xs font-semibold text-destructive">{problems.size} {problems.size === 1 ? "issue" : "issues"}</span> : null}
             <ChevronDown className={`ml-auto size-4 shrink-0 ${expanded ? "rotate-180" : ""}`} aria-hidden="true" />
           </button>
         </h3>
         <div id={configId} hidden={!expanded} className={expanded ? "grid gap-3 p-3" : "hidden"}>
           {problems?.size ? <ul className="list-disc space-y-1 pl-5 text-sm text-destructive">
             {[...problems].map(problem => <li key={problem}>{problem}</li>)}
           </ul> : null}
           {node.type==="condition"&&node.data.blockVersion===2?<WorkflowConditionEditor
   config={node.data.config as Record<string,unknown>} onChange={config=>changeBlockConfig(node.id,config)}
   sources={contextSources(node.id).map(source=>({id:source.id,label:String(source.data.label)}))}
   joinSources={edges.filter(edge=>edges.some(next=>next.source===edge.target&&next.target===node.id)&&nodes.some(item=>item.id===edge.target&&item.type==="join"))
    .map(edge=>edge.source).sort(compareConditionSourceIds)}/>:node.type==="select-output"?<label>Published Agent output
   <select className="adt-field" value={String((node.data.config as {sourceNodeId?:string}).sourceNodeId??"")}
    onChange={event=>changeBlockConfig(node.id,{sourceNodeId:event.target.value})}>
    <option value="">Select an output</option>{contextSources(node.id).map(source=><option key={source.id} value={source.id}>{String(source.data.label)} ({source.id})</option>)}
   </select></label>:node.type==="condition"?<><button type="button" className={buttonStyles.secondary}
   onClick={()=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,blockVersion:2,config:{...DEFAULT_CONDITION_V2,
    value:String(item.data.value),caseSensitive:Boolean(item.data.caseSensitive)}}}:item))}>Upgrade to Condition v2</button><label>Condition predicate value<input aria-label={`${node.id} predicate value`} required maxLength={4096} className="adt-field" value={String(node.data.value)} onChange={e=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,value:e.target.value}}:item))}/></label><label className="flex items-center gap-2"><input type="checkbox" checked={Boolean(node.data.caseSensitive)} onChange={e=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,caseSensitive:e.target.checked}}:item))}/> Case sensitive</label></>:isInteractiveEditorBlock(node.type??"",Number(node.data.blockVersion))?<WorkflowInteractiveBlockEditor
   type={node.type!} version={Number(node.data.blockVersion)} config={node.data.config as Record<string,unknown>}
   onChange={config=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,config}}:item))}/>
   :node.type==="approval"?<label>Approval message<input aria-label={`${node.id} approval message`} maxLength={2000} required className="adt-field" value={String(node.data.message)} onChange={e=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,message:e.target.value}}:item))}/></label>:node.type==="knowledge-proposal"?<label>Response section label (optional)
 <input maxLength={120} className="adt-field" value={String(node.data.sectionLabel??"")}
 onChange={event=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,sectionLabel:event.target.value}}:item))}/>
 </label>:node.type==="publish-github-pr"?<><label>Source Agent<select className="adt-field" value={String(node.data.sourceNodeId)} onChange={e=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,sourceNodeId:e.target.value}}:item))}>{!publishState.eligibleSourceNodeIds.some(id=>id===String(node.data.sourceNodeId))&&<option value={String(node.data.sourceNodeId)}>Unavailable source: {String(node.data.sourceNodeId)}</option>}{publishState.eligibleSourceNodeIds.map(id=><option key={id} value={id}>{id}</option>)}</select></label><label>PR title<input aria-label={`${node.id} PR title`} required maxLength={256} className="adt-field" value={String(node.data.title)} onChange={e=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,title:e.target.value}}:item))}/></label><label>PR body<textarea aria-label={`${node.id} PR body`} required maxLength={65536} className="adt-field min-h-24" value={String(node.data.body)} onChange={e=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,body:e.target.value}}:item))}/></label><label className="flex items-center gap-2"><input type="checkbox" checked={Boolean(node.data.draft)} onChange={e=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,draft:e.target.checked}}:item))}/> Draft</label></>:node.type==="subworkflow"?<label>Reusable workflow<select className="adt-field" value={String(node.data.workflowId)} onChange={e=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,workflowId:e.target.value,label:reusableWorkflows.find(value=>value.id===e.target.value)?.name??`Missing workflow: ${e.target.value}`,missing:!reusableWorkflows.some(value=>value.id===e.target.value)}}:item))}>{!reusableWorkflows.some(value=>value.id===node.data.workflowId)&&<option value={String(node.data.workflowId)}>Missing: {String(node.data.workflowId)}</option>}{reusableWorkflows.map(value=><option key={value.id} value={value.id}>{value.name}</option>)}</select></label>:node.type==="join"?<span>Join barrier</span>:<><label>Agent<select value={String(node.data.agentId)} onChange={e=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,agentId:e.target.value,label:agents.find(a=>a.id===e.target.value)?.name??e.target.value}}:item))} className="adt-field mt-1">{!agents.some(agent=>agent.id===node.data.agentId)&&<option value={String(node.data.agentId)}>Missing Agent: {String(node.data.agentId)}</option>}{agents.map(agent=><option key={agent.id} value={agent.id}>{agent.name}{agent.publishEligible?" (managed Git)":""}</option>)}</select></label><details className="rounded-md border border-border p-3"><summary className="cursor-pointer text-sm font-medium">Response visibility and execution overrides</summary><WorkflowConversationAgentSettings visibility={node.data.responseVisibility} allowed={node.data.executionOverrides}
 onChange={values=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,blockVersion:Math.max(4,Number(item.data.blockVersion)),...values}}:item))}/></details>
{(agents.find(agent=>agent.id===node.data.agentId)?.team?.length || Boolean(node.data.delegationRestrictions)) &&
 <details className="rounded-md border border-border p-3"><summary className="cursor-pointer text-sm font-medium">Delegation restrictions</summary>
  {(agents.find(agent=>agent.id===node.data.agentId)?.team??[]).map(id=>{
   const available=agents.find(agent=>agent.id===node.data.agentId)?.team??[];
   const allowed=(node.data.delegationRestrictions as {allowlist?:string[]}|undefined)?.allowlist??available;
   return <label className="flex gap-2" key={id}><input type="checkbox" checked={allowed.includes(id)} onChange={event=>
    updateAgentContext(node.id,{blockVersion:Math.max(4,Number(node.data.blockVersion)),delegationRestrictions:{
     ...(node.data.delegationRestrictions as object|undefined),
     allowlist:event.target.checked?[...allowed,id]:allowed.filter(item=>item!==id)}})}/>
    {agents.find(agent=>agent.id===id)?.name??id}</label>;
  })}
  {Boolean(node.data.delegationRestrictions)&&<button type="button" className="adt-button adt-button-secondary"
   onClick={()=>updateAgentContext(node.id,{delegationRestrictions:undefined})}>Use Agent team defaults</button>}
 </details>}
{(["openai-agents","anthropic-messages","ollama-chat","codex-runner"].includes(agents.find(agent=>agent.id===node.data.agentId)?.adapter??"")||Boolean(node.data.toolRestrictions))&&<details className="rounded-md border border-border p-3"><summary className="cursor-pointer text-sm font-medium">Tool restrictions</summary><WorkflowAgentToolRestrictions grants={agents.find(agent=>agent.id===node.data.agentId)?.toolKeys??[]} value={node.data.toolRestrictions} onChange={toolRestrictions=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,blockVersion:Math.max(4,Number(item.data.blockVersion)),toolRestrictions}}:item))}/></details>}
<WorkflowSkillRestrictions skills={agents.find(agent=>agent.id===node.data.agentId)?.skills ?? []}
 value={node.data.skillRestrictions} onChange={skillRestrictions=>updateAgentContext(node.id,{blockVersion:Math.max(4,Number(node.data.blockVersion)),skillRestrictions})}/>
<WorkflowAgentOutputEditor output={node.data.output} onChange={output=>updateAgentContext(node.id,{blockVersion:5,output})}/>
<details className="rounded-md border border-border p-3"><summary className="cursor-pointer text-sm font-medium">Additional context</summary><fieldset className="mt-2 grid gap-1" aria-label="Additional context"><p className="text-sm">Normal incoming Workflow text remains the primary input. Selected items are added only as reference context.</p><label><input type="checkbox" checked={Boolean(node.data.publishOutput)} onChange={event=>setPublishOutput(node.id,event.target.checked)}/> Make this output available as context</label><label><input type="checkbox" checked={Boolean(node.data.includeRunInput)} onChange={event=>updateAgentContext(node.id,{includeRunInput:event.target.checked})}/> Initial workflow request</label><label><input type="checkbox" checked={Boolean(node.data.includeFiles)} onChange={event=>updateAgentContext(node.id,{includeFiles:event.target.checked})}/> Attached file context</label>{contextSources(node.id,node.data.blockVersion===5).map(source=><label key={source.id}><input type="checkbox" checked={(Array.isArray(node.data.includeNodeOutputs)?node.data.includeNodeOutputs:[]).includes(source.id)} onChange={event=>{const selected=new Set(Array.isArray(node.data.includeNodeOutputs)?node.data.includeNodeOutputs.map(String):[]);if(event.target.checked)selected.add(source.id);else selected.delete(source.id);updateAgentContext(node.id,{includeNodeOutputs:[...selected].sort()})}}/> {source.id===node.id?"Previous output of this block":<>Output from <code>{source.id}</code> — {String(source.data.label)}</>}</label>)}</fieldset></details>{(agents.find(value=>value.id===node.data.agentId)?.adapter==="codex-runner"||Boolean(node.data.conversationSourceNodeId))&&<details className="rounded-md border border-border p-3"><summary className="cursor-pointer text-sm font-medium">Conversation lineage</summary><fieldset className="mt-2 grid gap-1" aria-label="Conversation lineage"><label><input type="radio" name={`conversation-${node.id}`} checked={!node.data.conversationSourceNodeId} onChange={()=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,conversationSourceNodeId:""}}:item))}/> Start new conversation</label><label><input type="radio" name={`conversation-${node.id}`} checked={Boolean(node.data.conversationSourceNodeId)} onChange={()=>{const source=conversationSources(node.id)[0];if(source)setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,blockVersion:Math.max(3,Number(item.data.blockVersion)),conversationSourceNodeId:source.id}}:item))}}/> Continue conversation from</label>{Boolean(node.data.conversationSourceNodeId)&&<select aria-label={`${node.id} conversation source`} className="adt-field" value={String(node.data.conversationSourceNodeId)} onChange={event=>setNodes(old=>old.map(item=>item.id===node.id?{...item,data:{...item.data,blockVersion:Math.max(3,Number(item.data.blockVersion)),conversationSourceNodeId:event.target.value}}:item))}>{!conversationSources(node.id).some(source=>source.id===node.data.conversationSourceNodeId)&&<option value={String(node.data.conversationSourceNodeId)}>Unavailable source: {String(node.data.conversationSourceNodeId)}</option>}{conversationSources(node.id).map(source=><option key={source.id} value={source.id}>{String(source.data.label)} — {agents.find(value=>value.id===source.data.agentId)?.name}</option>)}</select>}</fieldset></details>}</>}<div className="border-t border-border pt-3">
             {confirmRemoval === node.id ? <div className="flex flex-wrap items-center gap-2">
               <p className="text-sm">Remove this block and its connections?</p>
               <button type="button" className={buttonStyles.danger} onClick={() => removeBlock(node.id)}>Confirm removal</button>
               <button type="button" className={buttonStyles.subtle} onClick={() => setConfirmRemoval(undefined)}>Cancel</button>
             </div> : <button type="button" className={buttonStyles.danger} onClick={() => setConfirmRemoval(node.id)}>Remove block</button>}
           </div>
         </div>
       </article>;
     })}
   </div>
 </section>
 <section aria-labelledby="connections-heading"><h2 id="connections-heading" className="text-xl font-bold">Connections</h2><p className="mt-1 text-sm">Conditions and configured human routes can connect back to an earlier block.</p><ul className="mt-3 grid gap-2">{edges.map(edge=><li className="flex flex-wrap items-center gap-3 rounded-lg border border-slate-300 p-3 dark:border-slate-700" key={edge.id}><span><code>{edge.source}</code>{edge.sourceHandle?<> via <strong>{edge.sourceHandle}</strong></>:null} <span aria-hidden="true">→</span> <code>{edge.target}</code></span><button type="button" className={`${buttonStyles.danger} ml-auto`} onClick={()=>setEdges(old=>old.filter(item=>item.id!==edge.id))}>Remove connection</button></li>)}</ul></section><FormActions label="Workflow save actions" feedback={<>{semanticDirty&&<p id="layout-save-help" className="text-sm text-amber-700 dark:text-amber-300">Workflow changes are pending. Use “Save all changes” to save blocks, connections, and layout.</p>}<div id="workflow-save-feedback">{error&&<p role="alert" className="rounded border border-red-600 p-3">{error}</p>}{status&&<p role="status" className="rounded border p-3">{status}</p>}{createdId&&<a className="underline" href={`/workflows/definitions/${createdId}`}>Open created Workflow</a>}</div></>}>{workflow&&<button type="button" onClick={saveLayout} disabled={Boolean(pending)||semanticDirty||!layoutDirty} aria-busy={pending==="layout"} aria-describedby={semanticDirty?"layout-save-help":"workflow-save-feedback"} className={buttonStyles.secondary}><PendingButtonContent pending={pending==="layout"}>{pending==="layout"?"Saving…":"Save layout only"}</PendingButtonContent></button>}<button disabled={preflight.length>0||Boolean(createdId)||Boolean(pending)||(Boolean(workflow)&&!semanticDirty&&!layoutDirty)} aria-busy={pending==="workflow"} aria-describedby="workflow-save-feedback" className={buttonStyles.primary}><PendingButtonContent pending={pending==="workflow"}>{pending==="workflow"?"Saving…":workflow?"Save all changes":"Create workflow"}</PendingButtonContent></button></FormActions></form>;
}
