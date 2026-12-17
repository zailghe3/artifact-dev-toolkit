import {projectWorkflowAgents} from "./workflow-authoring-validation.ts";
import "server-only";

import type { RepositoryAccessContext } from "@/lib/repository-authorization";
import { createWorkflowDefinitionRepository, listWorkflowConnectionIdentityDescriptors } from "@/lib/workflow-services";

export async function getWorkflowAuthoringAgents(access: RepositoryAccessContext) {
  const [agents, connections] = await Promise.all([
    createWorkflowDefinitionRepository(access).listAgents(),
    listWorkflowConnectionIdentityDescriptors(access),
  ]);
  return projectWorkflowAgents(agents, connections);
}
