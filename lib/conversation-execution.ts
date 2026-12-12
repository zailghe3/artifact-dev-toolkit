import { canDelegateOriginal, effectiveTeam, nodeDelegationRestrictions } from "./agent-team-admission.ts";
import { SKILL_TOOL, type SkillGrant, type SkillInitialPolicyConflict } from "../adt-runtime/src/skill-contract.ts";
import { assertInitialSkillPolicy, blockSkillToolRestrictions, effectiveSkillGrants, initialSkillPolicy } from "./skill-admission.ts";
import { grantKey, isAgentToolAllowed, type ExecutionLimits } from "../adt-runtime/src/agent-contract.ts";
import { executionOverrideFields, type ExecutionOverride, type ExecutionOverrideField } from "../adt-runtime/src/conversation-execution-contract.ts";
import type { AgentDefinitionV1, GenericWorkflowExecutionPlan } from "./workflow-definitions.ts";
import { validateAgentAdapterOptions } from "./workflow-definitions.ts";
import { getProviderConnectionType, usesJournaledAgentProgression, validateProviderModelCompatibility } from "./provider-connection-types.ts";
import type { WorkflowRun } from "./workflow-storage.ts";
import type { ConnectionDescriptor } from "./workflow-connections.ts";

type AgentNode = Extract<GenericWorkflowExecutionPlan["nodes"][number], { blockType: "agent" }>;
export type ExecutionOption = {
  nodeId: string; name: string; connectionKey: string; adapter: string; model?: string; reasoningEffort?: string; verbosity?: string;
  eligible: ExecutionOverrideField[];
  tools: string[];
  skills?: SkillGrant[];
  team?: string[];
  skillInitialConflict?: SkillInitialPolicyConflict;
};
type SettingsRun = Pick<WorkflowRun, "executionPlan" | "agentSnapshots" | "connectionSnapshots">;

export type FileContextRecipient = { nodeId: string; name: string; adapter?: string; model?: string; delegatedOriginal?: true };

export function fileContextNodes(run: Pick<SettingsRun, "executionPlan">, singleAgent: boolean): AgentNode[] {
  const plan = run.executionPlan;
  if (!plan || !("planVersion" in plan)) return [];
  return plan.nodes.filter((node): node is AgentNode => node.blockType === "agent" &&
    (singleAgent || node.blockVersion !== 1 && node.config.context?.includeFiles === true));
}

export function fileContextRecipients(run: SettingsRun, singleAgent: boolean): FileContextRecipient[] {
  return fileContextNodes(run, singleAgent).map(node => {
    const agent = run.agentSnapshots[node.config.agentId];
    const connection = agent && run.connectionSnapshots[agent.connectionKey];
    return { nodeId: node.id, name: agent?.name ?? node.config.agentId, adapter: connection?.adapter, model: connection?.defaultModel,
      ...(connection?.adapter!=="codex-runner"&&canDelegateOriginal(run,node)?{delegatedOriginal:true as const}:{}) };
  });
}

export function executionOptions(run: SettingsRun, singleAgent: boolean): ExecutionOption[] {
  const plan = run.executionPlan;
  if (!plan || !("planVersion" in plan)) return [];
  return plan.nodes.flatMap(node => {
    if (node.blockType !== "agent") return [];
    const agent = run.agentSnapshots[node.config.agentId];
    const connection = agent && run.connectionSnapshots[agent.connectionKey];
    const provider = connection && getProviderConnectionType(connection.adapter);
    if (!agent || !connection || (!provider && connection.adapter !== "codex-runner")) return [];
    const allowed = singleAgent ? executionOverrideFields : (node.blockVersion === 4 || node.blockVersion === 5) ? node.config.executionOverrides ?? [] : [];
    const skills = effectiveSkillGrants(agent.skills ?? [], node);
    const tools = [...(agent.tools ?? []).map(grantKey), ...(skills.length ? [SKILL_TOOL] : [])]
      .filter(key => isAgentToolAllowed(key, blockSkillToolRestrictions(node)?.allowlist));
    const toolCapable = connection.adapter === "codex-runner" || provider?.capabilities.agentTools === true;
    const supported = allowed.filter(field => field === "tools" ? toolCapable :
      field === "skills" ? toolCapable && skills.length > 0 :
        field === "delegation" ? Boolean(agent.team) :
        field === "model" ? provider?.model.required && connection.adapter !== "ollama-browser" : provider?.agentSettings === "openai-model");
    if (!supported.length) return [];
    const options = (agent.adapterOptions ?? {}) as ExecutionOverride;
    return [{ nodeId: node.id, name: agent.name, connectionKey: connection.key, adapter: connection.adapter, model: connection.defaultModel, reasoningEffort: options.reasoningEffort,
      verbosity: options.verbosity, eligible: supported, tools,
      ...(agent.team ? { team: effectiveTeam(agent,nodeDelegationRestrictions(node))?.members } : {}),
      ...(skills.length ? { skills, skillInitialConflict: initialSkillPolicy(agent, blockSkillToolRestrictions(node)) } : {}) }];
  });
}

export function executionSettings(run: WorkflowRun, nodeId: string, base: AgentDefinitionV1, connection: ConnectionDescriptor) {
  const override = run.executionOverrides?.find(item => item.nodeId === nodeId);
  return {
    agent: override && (override.reasoningEffort || override.verbosity) ? {
      ...base, adapterOptions: { ...(base.adapterOptions as Record<string, unknown> | undefined), ...(override.reasoningEffort ? { reasoningEffort: override.reasoningEffort } : {}),
        ...(override.verbosity ? { verbosity: override.verbosity } : {}) },
    } : base,
    connection: override?.model ? { ...connection, defaultModel: override.model } : connection,
    tools: override?.tools,
  };
}

export async function validateConversationExecution(run: WorkflowRun, input: ExecutionOverride[], singleAgent: boolean,
  verifyModel: (connection: ConnectionDescriptor, model: string) => Promise<void>) {
  const possible = new Map(executionOptions(run, singleAgent).map(item => [item.nodeId, item]));
  const plan = run.executionPlan;
  if (!plan || !("planVersion" in plan)) throw new Error("conversation_settings_unsupported");
  for (const value of input) {
    const option = possible.get(value.nodeId);
    const node = plan.nodes.find(item => item.id === value.nodeId);
    if (!option || node?.blockType !== "agent" || executionOverrideFields.some(field =>
      value[field] !== undefined && !option.eligible.includes(field)) || value.tools?.some(key => !option.tools.includes(key)))
      throw new Error("conversation_settings_unsupported");
    const base = run.agentSnapshots[node.config.agentId];
    const connection = run.connectionSnapshots[base.connectionKey];
    effectiveTeam(base, nodeDelegationRestrictions(node), value.delegation);
    const skills = effectiveSkillGrants(base.skills ?? [], node, value.skills);
    assertInitialSkillPolicy(base, skills.some(skill => connection.adapter === "codex-runner" || skill.mandatory) || Boolean(value.skills?.selected.length),
      blockSkillToolRestrictions(node), value.tools);
    const effective = executionSettings({ ...run, executionOverrides: [value] }, node.id, base, connection);
    const agent = validateAgentAdapterOptions(effective.agent, connection.adapter);
    const journaled = usesJournaledAgentProgression(connection.adapter, base, node.blockVersion, run.executionPolicy === "read-only");
    validateProviderModelCompatibility(connection.adapter, effective.connection.defaultModel, agent.adapterOptions,
      journaled, Boolean(agent.team || agent.planning) || (value.tools ?? option.tools).some(key => key !== SKILL_TOOL || skills.length > 0));
    if (value.model && value.model !== connection.defaultModel) await verifyModel(connection, value.model);
  }
  return input;
}

export function narrowedRunTools(allowlist: string[] | undefined, base?: {
  allowlist?: string[]; requireApproval?: string[]; limits?: Partial<ExecutionLimits>;
}) {
  if (!allowlist) return base;
  return { ...base, allowlist: allowlist.filter(key => isAgentToolAllowed(key, base?.allowlist)) };
}
