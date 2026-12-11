import { resolveAgentTeam } from "./agent-team-admission.ts";
import { createSkillRepository } from "./skill-repository.ts";
import { validateCurrentSkillGrants } from "./skill-admission.ts";
import {
  hydrateAgentDefinition, persistedAgentDefinitionSchema, validateAgentForConnection,
  workflowDefinitionSchema, validateAndComposeWorkflow, validatePublishGitHubPrAuthoringSources,
  validateWorkflowAgentModels, validateWorkflowReferences,
} from "@/lib/workflow-definitions";
import {
  createSecurityProfileDefinitionRepository, createToolDefinitionRepository, createWorkflowDefinitionRepository,
  listWorkflowConnectionDescriptors, listWorkflowConnectionIdentityDescriptors, validateCodexRunnerAgentOptions,
} from "@/lib/workflow-services";
import { getArtifact } from "@/lib/artifacts";
import { validateAgentMcpGrants } from "@/lib/mcp-tool-service";
import type { RepositoryAccessContext } from "@/lib/repository-authorization";

export async function writeReviewedDefinition(
  access: RepositoryAccessContext, kind: "agent" | "workflow", value: unknown, revision: string, exact = false,
) {
  const repository = createWorkflowDefinitionRepository(access);
  if (kind === "agent") {
    const hydrated = hydrateAgentDefinition(persistedAgentDefinitionSchema.parse(value));
    const connection = (await listWorkflowConnectionDescriptors(undefined, access)).find(item => item.key === hydrated.connectionKey);
    if (!connection || (!connection.enabled && connection.adapter !== "codex-runner")) throw new Error("connection_unavailable");
    const definition = await validateAgentMcpGrants(validateAgentForConnection(hydrated, connection), createToolDefinitionRepository(access));
    if (definition.team) await resolveAgentTeam([{definition,fileSha:revision}], id=>repository.getTeamAgent ? repository.getTeamAgent(id) : repository.getAgent(id));
    await validateCurrentSkillGrants(definition, createSkillRepository(access));
    if (definition.securityProfileId && !await createSecurityProfileDefinitionRepository(access).get(definition.securityProfileId))
      throw new Error("security_profile_missing");
    if (connection.adapter === "codex-runner") await validateCodexRunnerAgentOptions(definition.adapterOptions, access.repositoryId);
    if (definition.prompt.source === "artifact") {
      const artifact = await getArtifact(access, definition.prompt.artifactId);
      if (!artifact) throw new Error("prompt_not_found");
      if (artifact.type !== "prompt") throw new Error("prompt_not_prompt_artifact");
    }
    return repository.updateAgent(exact ? hydrated : definition, revision);
  }

  const definition = workflowDefinitionSchema.parse(value);
  const [agents, definitions, connections] = await Promise.all([
    repository.listAgents(), repository.listWorkflows(), listWorkflowConnectionIdentityDescriptors(access),
  ]);
  const composed = validateAndComposeWorkflow(definition,
    definitions.map(item => item.definition.id === definition.id ? definition : item.definition));
  const agentDefinitions = agents.map(item => item.definition);
  const plan = await validateWorkflowReferences(composed, agentDefinitions, new Set(connections.map(item => item.key)));
  validateWorkflowAgentModels(plan, agentDefinitions, connections);
  validatePublishGitHubPrAuthoringSources(composed, agentDefinitions, connections);
  return repository.updateWorkflow(definition, revision);
}
