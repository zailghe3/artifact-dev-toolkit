import {createHash} from "node:crypto";
import type {z} from "zod";
import type {adtDataArgumentSchemas} from "./adt-data-contract.ts";
import {resolveAgentTeam} from "./agent-team-admission.ts";
import {assertNoSecrets} from "./artifact-repository.ts";
import {createWorkflowAuthoringContext,reusableWorkflowAuthoringCandidates} from "./workflow-authoring-context.ts";
import {catalogueDiagnostic,projectWorkflowAgents,validateWorkflowCatalogue,type AuthoringCatalogue} from "./workflow-authoring-validation.ts";
import type {WorkflowDefinitionRepository} from "./workflow-definition-repository.ts";
import {assertReusableWorkflowUpdateCompatible,workflowAgentReferences} from "./workflow-definitions.ts";
import type {WorkflowDiagnostic} from "./workflow-diagnostics.ts";
import {assertReadOnlyConfiguration,assertWorkflowPolicyCommissioned,requiredExecutionPolicy} from "./workflow-execution-policy.ts";
import type {WorkflowLayoutRepository} from "./workflow-layout-repository.ts";
import {parseWorkflowTransfer,workflowTransferSchema} from "./workflow-transfer.ts";

export type AuthoringReaders = {
  catalogue: () => Promise<AuthoringCatalogue>;
  layout?: Pick<WorkflowLayoutRepository,"getLayout">;
};
type Arguments<K extends keyof typeof adtDataArgumentSchemas> = z.infer<typeof adtDataArgumentSchemas[K]>;
const unavailable = {available:false,reason:"catalogue_unavailable"} as const;

function disclose(value: object) {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > 120000) return {available:false,reason:"content_limit"};
  try {assertNoSecrets(text)} catch {return {available:false,reason:"secret_safety_check"}}
  return {available:true,untrusted:true,...value};
}

export async function readAuthoringContext(readers?: AuthoringReaders) {
  if (!readers) return unavailable;
  const {agents,workflows,connections} = await readers.catalogue();
  const projected = projectWorkflowAgents(agents,connections);
  const reusable = reusableWorkflowAuthoringCandidates(workflows.map(item=>item.definition),projected);
  return disclose({context:createWorkflowAuthoringContext(projected,reusable)});
}

export async function readWorkflowTransfer(
  {workflowId,includeLayout}: Arguments<"adt_workflow_definition_read">,
  definitions: Pick<WorkflowDefinitionRepository,"getWorkflow">, layouts?: AuthoringReaders["layout"],
) {
  const item = await definitions.getWorkflow(workflowId);
  if (!item || item.definition.id !== workflowId) return {available:false,reason:"not_found"};
  if (includeLayout && !layouts) return {available:false,reason:"layout_unavailable"};
  const saved = includeLayout ? await layouts?.getLayout(workflowId) : undefined;
  const transfer = {format:"adt-workflow-transfer",version:1,definition:item.definition};
  const withLayout = saved && workflowTransferSchema.safeParse({...transfer,layout:saved.definition});
  return disclose({
    id:workflowId,name:item.definition.name,revision:item.fileSha,layoutRevision:saved?.fileSha,
    transfer:withLayout?.success ? withLayout.data : transfer,
    ...(withLayout && !withLayout.success && {warning:"stale_layout_omitted"}),
  });
}

type Status = "passed" | "failed" | "not-evaluated" | "unavailable" | "absent";
type Stages = Record<WorkflowDiagnostic["stage"],Status>;

/** This is an observation of one candidate. It grants no authority over the candidate or its dependencies. */
export async function validateCandidate(input: Arguments<"adt_workflow_validate">, readers?: AuthoringReaders) {
  const candidateDigest = createHash("sha256").update(input.transfer).digest("hex");
  const validation: Stages = {transfer:"not-evaluated",definition:"not-evaluated",layout:"not-evaluated",
    references:"not-evaluated",policy:"not-evaluated"};
  const result = (diagnostics:WorkflowDiagnostic[],truncated=false) => ({
    valid: Object.values(validation).every(status=>status==="passed"||status==="absent"),
    candidateDigest,intent:input.intent,validation,diagnostics,truncated,
    draftLoadable:validation.transfer==="passed" && validation.definition==="passed" &&
      (validation.layout==="passed" || validation.layout==="absent"),
    limitations:["No live readiness, functional correctness, save or Run approval. Recheck current references at save and admission."],
  });
  const parsed = parseWorkflowTransfer(input.transfer);
  if (!parsed.ok) {
    for (const issue of parsed.diagnostics) validation[issue.stage] = issue.code==="validation_unavailable"?"unavailable":"failed";
    if (!parsed.truncated && validation.transfer==="not-evaluated") validation.transfer="passed";
    if (!parsed.truncated && validation.transfer==="passed" && validation.definition==="not-evaluated") validation.definition="passed";
    return result(parsed.diagnostics,parsed.truncated);
  }
  const {definition,layout} = parsed.transfer;
  validation.transfer=validation.definition="passed";
  validation.layout=layout?"passed":"absent";
  const fail = (code:string,message:string,stage:"references"|"policy"="references",status:"failed"|"unavailable"="failed")=>{
    validation[stage]=status;
    return result([{code,severity:"error",stage,message,path:status==="failed"?["definition","id"]:[]}]);
  };
  let catalogue: AuthoringCatalogue;
  try {
    if (!readers) return fail("catalogue_unavailable","Retry when the catalogue is available.","references","unavailable");
    catalogue=await readers.catalogue();
  } catch(error) {
    if (error instanceof Error && error.message==="permission_denied") throw error;
    return fail("catalogue_unavailable","Could not read the current catalogue. Retry before claiming validation.","references","unavailable");
  }
  const current=catalogue.workflows.find(item=>item.definition.id===definition.id);
  if(input.intent==="create" && current)return fail("workflow_id_conflict","Choose a new Workflow ID or explicitly validate an edit.");
  if(input.intent==="edit" && !current)return fail("workflow_not_found","Inspect the current Workflow and preserve its ID.");
  if(input.expectedRevision && current?.fileSha!==input.expectedRevision)
    return fail("workflow_revision_changed","Read the current definition again before editing.");

  let stage:"references"|"policy"="references";
  try {
    const {workflow,plan,composition}=await validateWorkflowCatalogue(definition,catalogue);
    if(current)assertReusableWorkflowUpdateCompatible(current.definition,definition,catalogue.workflows.map(item=>item.definition));
    const ids=new Set(workflowAgentReferences(workflow));
    const {agents}=await resolveAgentTeam(catalogue.agents.filter(item=>ids.has(item.definition.id)),
      async id=>catalogue.agents.find(item=>item.definition.id===id));
    validation.references="passed";
    stage="policy";
    const sources={workflowId:definition.id,semanticWorkflowSnapshot:definition,compositionSnapshot:composition,
      agentSnapshots:Object.fromEntries(agents.map(item=>[item.definition.id,item.definition]))};
    assertWorkflowPolicyCommissioned(sources);
    if(requiredExecutionPolicy(sources))assertReadOnlyConfiguration(plan,agents.map(item=>item.definition),catalogue.connections);
    validation.policy="passed";
    return result([]);
  } catch(error) {
    const diagnostic=catalogueDiagnostic(error,definition,stage);
    if(!diagnostic)return fail("validation_unavailable","Validation could not complete. Retry or review manually.",stage,"unavailable");
    validation[stage]="failed";
    return result([diagnostic]);
  }
}
