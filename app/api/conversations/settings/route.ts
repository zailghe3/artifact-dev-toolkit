import { conversationTargetSchema } from "../../../../adt-runtime/src/conversation-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { compileWorkflowV2ExecutionPlan, composeVersionedWorkflowV2, workflowDefinitionSchema } from "@/lib/workflow-definitions";
import { executionOptions, fileContextRecipients } from "@/lib/conversation-execution";
import { workflowError } from "@/lib/workflow-http";
import { createWorkflowDefinitionRepository, listWorkflowConnectionIdentityDescriptors } from "@/lib/workflow-services";

export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const params = new URL(request.url).searchParams;
    const target = conversationTargetSchema.parse({ kind: params.get("kind"), id: params.get("id") });
    const repository = createWorkflowDefinitionRepository(auth.access);
    const [agents, available, workflows] = await Promise.all([
      repository.listAgents(), listWorkflowConnectionIdentityDescriptors(auth.access),
      target.kind === "workflow" ? repository.listWorkflows() : [],
    ]);
    const agent = agents.find(item => item.definition.id === target.id);
    const root = workflows.find(item => item.definition.id === target.id);
    const workflow = target.kind === "agent" && agent ? workflowDefinitionSchema.parse({
      schemaVersion: 2, id: "conversation-settings", name: agent.definition.name, description: "", status: "draft",
      nodes: [{ id: "respond", blockType: "agent", blockVersion: 1, config: { agentId: target.id } }],
      edges: [], limits: { maxStepExecutions: 1 },
    }) : root && composeVersionedWorkflowV2(root, workflows).workflow;
    if (!workflow) throw new Error(target.kind === "agent" ? "missing_agent" : "missing_workflow");
    const agentSnapshots = Object.fromEntries(agents.map(item => [item.definition.id, item.definition]));
    const connectionSnapshots = Object.fromEntries(available.filter(item => item.enabled).map(item => [item.key, item]));
    const executionPlan = compileWorkflowV2ExecutionPlan(workflow, Object.values(agentSnapshots));
    const options = params.get("attachments") === "1" ? fileContextRecipients : executionOptions;
    return Response.json(options({ executionPlan, agentSnapshots, connectionSnapshots }, target.kind === "agent"),
      { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}
