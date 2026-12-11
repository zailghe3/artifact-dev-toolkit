import type { WorkflowRun } from "./workflow-storage.ts";

export const CODEX_INTEGRATION_VERSION = 1;

export function agentHasCodexIntegration(agent: WorkflowRun["agentSnapshots"][string]) {
  return Boolean(agent.tools?.length || agent.skills?.length || agent.securityProfileId || agent.team || agent.planning ||
    (agent.adapterOptions as { collectDeliverables?: boolean } | undefined)?.collectDeliverables);
}

export function requiresCodexIntegration(run: WorkflowRun, files: readonly { original?: true }[] = []) {
  return files.some(file => file.original) || Object.values(run.agentSnapshots).some(agent =>
    run.connectionSnapshots[agent.connectionKey]?.adapter === "codex-runner" && agentHasCodexIntegration(agent));
}
