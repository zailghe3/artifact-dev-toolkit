import { SKILL_EXECUTION_VERSION, SKILL_TOOL, skillSnapshotSchema, type SkillInitialPolicyConflict, type FrozenSkill, type NodeSkillSelection, type SkillGrant, type SkillSelection } from "../adt-runtime/src/skill-contract.ts";
import { isAgentToolAllowed } from "../adt-runtime/src/agent-contract.ts";
import { supportsAgentSkills } from "./provider-connection-types.ts";
import type { AgentDefinitionV1, GenericWorkflowExecutionPlan } from "./workflow-definitions.ts";
import type { WorkflowRun } from "./workflow-storage.ts";
import type { GitHubSkillRepository } from "./skill-repository.ts";
import { SkillError } from "./skill-package.ts";

type AgentNode = Extract<GenericWorkflowExecutionPlan["nodes"][number], { blockType: "agent" }>;
export const blockSkillToolRestrictions = (node: AgentNode) =>
  node.blockVersion === 4 || node.blockVersion === 5 ? node.config.toolRestrictions : undefined;

export function initialSkillPolicy(agent: Pick<AgentDefinitionV1, "toolApproval" | "securityProfileId">,
  tools?: { allowlist?: string[]; requireApproval?: string[] }, executionTools?: string[]): SkillInitialPolicyConflict | undefined {
  if (!isAgentToolAllowed(SKILL_TOOL, tools?.allowlist) || !isAgentToolAllowed(SKILL_TOOL, executionTools))
    return "skill_initial_tool_disabled";
  if (agent.toolApproval === "approval" || agent.securityProfileId || tools?.requireApproval?.includes(SKILL_TOOL))
    return "skill_initial_review_required";
}

export function assertInitialSkillPolicy(agent: Pick<AgentDefinitionV1, "toolApproval" | "securityProfileId">, required: boolean,
  tools?: Parameters<typeof initialSkillPolicy>[1], executionTools?: string[]) {
  if (!required) return;
  const conflict = initialSkillPolicy(agent, tools, executionTools);
  if (conflict) throw new SkillError(conflict);
}

export const skillOverrideAllowed = (node: AgentNode, single: boolean) => single || (
  (node.blockVersion === 4 || node.blockVersion === 5) && (node.config.executionOverrides?.includes("skills") ?? false));

export function effectiveSkillGrants<T extends SkillGrant>(grants: T[], node: AgentNode, selection?: SkillSelection) {
  const blockAllowlist = node.blockVersion === 4 || node.blockVersion === 5 ? node.config.skillRestrictions?.allowlist : undefined;
  function narrow(items: T[], allowlist?: string[]) {
    if (!allowlist) return items;
    if (allowlist.some(id => !items.some(item => item.id === id)) || items.some(item => item.mandatory && !allowlist.includes(item.id)))
      throw new SkillError("skill_configuration");
    return items.filter(item => allowlist.includes(item.id));
  }
  const effective = narrow(narrow(grants, blockAllowlist), selection?.allowlist);
  for (const selected of selection?.selected ?? []) {
    const grant = effective.find(item => item.id === selected.id);
    if (!grant) throw new SkillError("skill_configuration");
    if (grant.revision !== selected.revision) throw new SkillError("skill_changed");
  }
  return effective;
}

export function skillSelections(settings: readonly { nodeId: string; skills?: SkillSelection }[] = []) {
  return settings.flatMap(item => item.skills ? [{ nodeId: item.nodeId, skills: item.skills }] : []);
}

export function sameSkillSelections(left: NodeSkillSelection[] = [], right: NodeSkillSelection[] = []) {
  const key = (values: NodeSkillSelection[]) => JSON.stringify(values.map(({ nodeId, skills }) =>
    [nodeId, skills.selected.map(skill => `${skill.id}@${skill.revision}`).sort(), skills.allowlist ? [...skills.allowlist].sort() : null]).sort());
  return key(left) === key(right);
}

function skillNodes(plan: WorkflowRun["executionPlan"]) {
  return plan && "planVersion" in plan ? plan.nodes.filter((node): node is AgentNode => node.blockType === "agent") : [];
}

type SkillRun = Pick<WorkflowRun, "agentSnapshots" | "executionPlan" | "connectionSnapshots" | "skillSnapshot" | "executionOverrides">;

function validateBlockSkills(run: SkillRun, node: AgentNode, selections: NodeSkillSelection[]) {
  const agent = run.agentSnapshots[node.config.agentId];
  const selection = selections.find(item => item.nodeId === node.id)?.skills;
  const skills = effectiveSkillGrants(agent?.skills ?? [], node, selection);
  const codex = run.connectionSnapshots[agent?.connectionKey]?.adapter === "codex-runner";
  if (agent) assertInitialSkillPolicy(agent, codex && skills.length > 0 ||
    skills.some(skill => skill.mandatory) || Boolean(selection?.selected.length),
    blockSkillToolRestrictions(node), run.executionOverrides?.find(item => item.nodeId === node.id)?.tools);
}

/** Revalidate persisted authority before any execution. No current editable data participates. */
export function assertRunSkills(run: SkillRun, single = false) {
  const agents = Object.values(run.agentSnapshots).filter(agent => agent.skills?.length);
  const nodes = skillNodes(run.executionPlan);
  if (!run.skillSnapshot && !agents.length) {
    nodes.forEach(node => effectiveSkillGrants([], node));
    return;
  }
  if (!run.skillSnapshot || !agents.length || !skillSnapshotSchema.safeParse(run.skillSnapshot).success)
    throw new SkillError("skill_configuration");
  const { catalogues, selections } = run.skillSnapshot;
  if (Object.keys(catalogues).length !== agents.length) throw new SkillError("skill_configuration");
  for (const agent of agents) {
    const frozen = Object.hasOwn(catalogues, agent.id) ? catalogues[agent.id] : [];
    if (!agent.skills || frozen.length !== agent.skills.length || agent.skills.some((item, index) =>
      frozen[index].id !== item.id || frozen[index].revision !== item.revision || frozen[index].mandatory !== item.mandatory))
      throw new SkillError("skill_configuration");
    if (!supportsAgentSkills(run.connectionSnapshots[agent.connectionKey]?.adapter)) throw new SkillError("skill_unsupported");
  }
  for (const selection of selections) {
    const node = nodes.find(item => item.id === selection.nodeId);
    if (!node || !skillOverrideAllowed(node, single)) throw new SkillError("skill_configuration");
  }
  for (const node of nodes) validateBlockSkills(run, node, selections);
}

export async function freezeRunSkills(run: SkillRun, selections: NodeSkillSelection[], single: boolean,
  repo: Pick<GitHubSkillRepository, "head" | "read">) {
  const grants = new Map<string, SkillGrant>();
  const agents = Object.values(run.agentSnapshots).filter(agent => agent.skills?.length);
  const nodes = skillNodes(run.executionPlan);
  for (const selection of selections) {
    const node = nodes.find(item => item.id === selection.nodeId);
    if (!node || !skillOverrideAllowed(node, single) || !run.agentSnapshots[node.config.agentId]?.skills?.length)
      throw new SkillError("skill_configuration");
  }
  for (const node of nodes) validateBlockSkills(run, node, selections);
  if (!agents.length) return undefined;
  for (const agent of agents) {
    if (!supportsAgentSkills(run.connectionSnapshots[agent.connectionKey]?.adapter)) throw new SkillError("skill_unsupported");
    for (const grant of agent.skills ?? []) {
      if (grants.has(grant.id) && grants.get(grant.id)?.revision !== grant.revision) throw new SkillError("skill_changed");
      grants.set(grant.id, grant);
    }
  }
  if (grants.size > 32) throw new SkillError("skill_configuration");
  const commit = await repo.head();
  const validated = new Map<string, Pick<FrozenSkill, "id" | "revision" | "commit" | "description">>();
  // Bound GitHub concurrency even when several Workflow blocks share the same package.
  for (const grant of grants.values()) {
    const skill = await repo.read(grant.id, commit, grant.revision);
    validated.set(grant.id, { id: grant.id, revision: skill.revision, commit, description: skill.metadata.description });
  }
  const catalogues = Object.fromEntries(agents.map(agent => [agent.id, agent.skills!.map(grant =>
    ({ ...validated.get(grant.id)!, ...(grant.mandatory ? { mandatory: true as const } : {}) }))]));
  const snapshot = skillSnapshotSchema.parse({ version: SKILL_EXECUTION_VERSION, catalogues, selections });
  assertRunSkills({ ...run, skillSnapshot: snapshot }, single);
  return snapshot;
}

export async function validateCurrentSkillGrants(agent: AgentDefinitionV1, repo: Pick<GitHubSkillRepository, "head" | "read">) {
  if (!agent.skills?.length) return;
  const commit = await repo.head();
  for (const grant of agent.skills) await repo.read(grant.id, commit, grant.revision);
}

export function skillsForNode(run: SkillRun, nodeId: string) {
  const node = skillNodes(run.executionPlan).find(item => item.id === nodeId);
  if (!node) return { catalogue: [], selected: [] };
  const selection = run.skillSnapshot?.selections.find(item => item.nodeId === node.id)?.skills;
  const catalogues = run.skillSnapshot?.catalogues;
  return { catalogue: effectiveSkillGrants(catalogues && Object.hasOwn(catalogues, node.config.agentId) ? catalogues[node.config.agentId] : [], node, selection),
    selected: selection?.selected.map(skill => skill.id) ?? [] };
}

/** The specialist owns its catalogue. An enclosing explicit restriction can only intersect it. */
export function skillsForDelegation(run: Pick<WorkflowRun,"skillSnapshot">, agentId: string, allowlist?: string[]) {
  const frozen = run.skillSnapshot?.catalogues[agentId] ?? [];
  const catalogue = allowlist === undefined ? frozen : frozen.filter(skill=>allowlist.includes(skill.id));
  if (frozen.some(skill=>skill.mandatory&&!catalogue.includes(skill))) throw new SkillError("skill_configuration");
  return {catalogue, selected:[] as string[]};
}
