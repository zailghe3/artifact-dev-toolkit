import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import type { ConversationTargetOption } from "@/lib/conversation-types";
import { workflowError } from "@/lib/workflow-http";
import { createWorkflowDefinitionRepository, getAdvisorTarget } from "@/lib/workflow-services";

export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const repo = createWorkflowDefinitionRepository(auth.access);
    const advisor = new URL(request.url).searchParams.get("view") === "advisor";
    const selected = advisor ? await repo.getWorkflow((await getAdvisorTarget(auth.access.repositoryId)).id) : undefined;
    if (advisor && !selected) throw new Error("advisor_workflow_missing");
    const [agents, workflows] = selected ? [[], [selected]] : await Promise.all([repo.listAgents(), repo.listWorkflows()]);
    const targets: ConversationTargetOption[] = [
      ...agents.map(({ definition }) => ({ kind: "agent" as const, id: definition.id, name: definition.name })),
      ...workflows.map(({ definition }) => ({ kind: "workflow" as const, id: definition.id, name: definition.name,
        starter: definition.runInputTemplate })),
    ];
    return Response.json({ targets }, { headers: noStoreHeaders });
  } catch (error) { return workflowError(error); }
}
