import {SKILL_TOOL} from "../adt-runtime/src/skill-contract.ts";
import {grantKey} from "../adt-runtime/src/agent-contract.ts";
import {isAgentPublishAuthoringEligible} from "./workflow-publish-eligibility.ts";
import {z} from "zod";
import {ProviderModelCompatibilityError} from "./provider-connection-types.ts";
import {SkillError} from "./skill-package.ts";
import type {ConnectionDescriptor} from "./workflow-connections.ts";
import type {Versioned} from "./workflow-definition-repository.ts";
import {
  composeVersionedWorkflowV2, validatePublishGitHubPrAuthoringSources,
  validateWorkflowAgentModels, validateWorkflowReferences,
  type AgentDefinitionV1, type WorkflowDefinition, type VersionedWorkflowDefinition,
} from "./workflow-definitions.ts";
import type {WorkflowDiagnostic} from "./workflow-diagnostics.ts";

export type AuthoringCatalogue = {
  agents: Versioned<AgentDefinitionV1>[];
  workflows: VersionedWorkflowDefinition[];
  connections: ConnectionDescriptor[];
};

/** Shared create, update and native validation path. No persistence or live provider checks. */
export async function validateWorkflowCatalogue(definition: WorkflowDefinition, catalogue: AuthoringCatalogue) {
  const {workflows, connections} = catalogue;
  const agents = catalogue.agents.map(item => item.definition);
  const root = {definition, fileSha:"candidate"};
  const {workflow, composition} = composeVersionedWorkflowV2(root, workflows.map(item =>
    item.definition.id === definition.id ? root : item));
  const plan = await validateWorkflowReferences(workflow, agents, new Set(connections.map(item => item.key)));
  validateWorkflowAgentModels(plan, agents, connections);
  validatePublishGitHubPrAuthoringSources(workflow, agents, connections);
  return {workflow, plan, composition};
}

const constraints: Record<string,string> = {
  missing_agent: "Select an existing Agent.",
  connection_unavailable: "A referenced Agent needs a configured connection.",
  missing_subworkflow: "Select an existing reusable Workflow.",
  subworkflow_not_exposed: "Select a Workflow exposed as a reusable block.",
  subworkflow_not_v2: "Select a version 2 Workflow.",
  subworkflow_cycle: "Remove the recursive reusable Workflow reference.",
  subworkflow_depth_exceeded: "Reduce reusable Workflow nesting.",
  subworkflow_expansion_too_large: "Reduce the number of nodes or edges after composition.",
  subworkflow_identity_collision: "Change conflicting block or edge IDs in the composition.",
  workflow_dependency_incompatible: "This change invalidates a dependent Workflow. Review its use as a reusable block.",
  unsupported_workflow_topology: "Check entry, terminal and routes after reusable Workflow expansion.",
  workflow_tool_expansion: "Only restrict or require approval for tools granted to the Agent.",
  agent_tool_runtime_unsupported: "Use a tool-capable Agent for tool restrictions.",
  agent_runtime_security_unsupported: "Select an Agent with a compatible Security Profile and provider.",
  agent_team_expansion: "Restrict delegation to members of the Agent's team.",
  agent_team_member_missing: "A team member is unavailable. Review the referenced team.",
  agent_team_cycle: "Resolve the cycle in the Agent team.",
  agent_team_too_large: "Reduce the size of the Agent team.",
  agent_team_provider_incompatible: "Select an Agent whose provider supports its team.",
  conversation_source_invalid: "Select an existing Agent as conversation source.",
  conversation_source_incompatible: "Use compatible Codex Agents in the same conversation group or remove continuation.",
  publish_source_not_agent: "Connect publication directly to an Agent.",
  publish_source_agent_missing: "Select an available publication source Agent.",
  publish_source_not_codex_runner: "Select a Codex Runner Agent for publication.",
  publish_source_managed_git_required: "Select a source Agent with managed Git.",
  publish_source_environment_required: "Select a source Agent with a managed environment.",
  execution_read_only_required: "Read-only execution excludes external tools, Codex and publication. Review inherited restrictions.",
  execution_read_only_provider: "Read-only execution requires compatible providers and excludes continuation.",
  workflow_policy_commissioning_required: "Explicitly configure the Workflow execution policy.",
};

/** Project only known service error identities. Never expose connection or nested catalogue details. */
export function catalogueDiagnostic(error: unknown, definition: WorkflowDefinition | undefined, stage: "references"|"policy"): WorkflowDiagnostic | undefined {
  const base = {severity:"error" as const, stage, path:["definition","nodes"]};
  if (error instanceof ProviderModelCompatibilityError)
    return {...base,code:error.code,message:"The Agent's model is incompatible with its settings or effective grants."};
  if (error instanceof SkillError)
    return {...base,code:error.code,message:"Check the Agent's Skill grants, revisions and restrictions."};
  if (error instanceof z.ZodError)
    return {...base,code:"workflow_composition_invalid",message:"Check the expanded graph and referenced Agent configurations."};
  if (!(error instanceof Error)) return;
  const [code, id] = error.message.split(":");
  if (!Object.hasOwn(constraints,code)) return;
  const key = code === "missing_agent" ? "agentId" : code.startsWith("subworkflow_") || code==="missing_subworkflow" ? "workflowId" : undefined;
  const index = key && id && definition ? definition.nodes.findIndex(n => (n.config as Record<string,unknown>)[key] === id) : -1;
  return {...base,code,message:constraints[code],...(index >= 0 && key && definition && {
    nodeId:definition.nodes[index].id,referencedId:id,path:[...base.path,index,"config",key],
  })};
}

export function projectWorkflowAgents(agents: AuthoringCatalogue["agents"], connections: ConnectionDescriptor[]) {
  return agents.map(({ definition }) => {
    const options = definition.adapterOptions as { environmentKey?: unknown; managedGit?: unknown; continueFrom?: unknown } | undefined;
    return {
      id: definition.id,
      name: definition.name,
      team: definition.team?.members,
      toolKeys: [...(definition.tools ?? []).map(grantKey), ...(definition.skills?.length ? [SKILL_TOOL] : [])],
      ...(definition.skills?.length ? { skills: definition.skills } : {}),
      description: definition.description,
      publishEligible: isAgentPublishAuthoringEligible(definition, connections),
      connectionKey: definition.connectionKey,
      adapter: connections.find(connection => connection.key === definition.connectionKey)?.adapter,
      environmentKey: typeof options?.environmentKey === "string" ? options.environmentKey : undefined,
      managedGit: options?.managedGit === true,
      agentContinueFrom: Boolean(options?.continueFrom),
    };
  });
}
