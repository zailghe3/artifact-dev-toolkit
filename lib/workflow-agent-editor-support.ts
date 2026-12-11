import "server-only";

import type { RepositoryAccessContext } from "@/lib/repository-authorization";
import {
  createWorkflowDefinitionRepository, createToolDefinitionRepository, listSafeSecurityProfiles, listWorkflowConnectionDescriptors, readCodexRunnerCatalog,
} from "@/lib/workflow-services";

export async function getWorkflowAgentEditorSupport(access: RepositoryAccessContext) {
  const snapshot = readCodexRunnerCatalog(access.repositoryId);
  const [codexSnapshot, connections, tools, profiles, agents] = await Promise.all([
    snapshot,
    listWorkflowConnectionDescriptors(snapshot, access),
    createToolDefinitionRepository(access).list(),
    listSafeSecurityProfiles(access),
    createWorkflowDefinitionRepository(access).listAgents(),
  ]);
  return {
    codexSnapshot,
    connections,
    teamCandidates: agents.map(({definition}) => {
      const connection = connections.find(item => item.key === definition.connectionKey);
      return {id:definition.id,name:definition.name,description:definition.description,
        execution:connection?.name ?? definition.connectionKey,
        available:Boolean(connection?.enabled && ["openai-agents","anthropic-messages","ollama-chat","ollama-browser","codex-runner"].includes(connection.adapter))};
    }),
    mcpServers: tools.map(({ definition }) => ({
      ...definition,
      authentication: {
        mode: definition.authentication.mode,
        credentialConfigured: definition.authentication.mode === "bearer",
      },
    })),
    securityProfiles: profiles.map(({ definition: { id, name, credentialConfigured } }) => ({
      id, name, credentialConfigured,
    })),
  };
}
