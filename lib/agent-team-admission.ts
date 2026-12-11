import { MAX_TEAM_DEPENDENCIES, type delegationRestrictionsSchema } from "../adt-runtime/src/agent-team-contract.ts";
import type { z } from "zod";
import type { Versioned } from "./workflow-definition-repository.ts";
import type { AgentDefinitionV1, GenericWorkflowExecutionPlan } from "./workflow-definitions.ts";
import type { WorkflowRun } from "./workflow-storage.ts";

type Revision = Versioned<AgentDefinitionV1>;
type AgentNode = Extract<GenericWorkflowExecutionPlan["nodes"][number], { blockType: "agent" }>;
type Restrictions = z.infer<typeof delegationRestrictionsSchema>;

export function nodeDelegationRestrictions(node: AgentNode | undefined) {
  return node?.blockVersion === 4 || node?.blockVersion === 5 ? node.config.delegationRestrictions : undefined;
}

export function effectiveTeam(agent: AgentDefinitionV1, workflow?: Restrictions, execution?: Restrictions) {
  const team = agent.team;
  if (!team) {
    if (workflow || execution) throw new Error("agent_team_expansion");
    return undefined;
  }
  let members = team.members;
  for (const restriction of [workflow, execution]) {
    if (restriction?.allowlist?.some(id => !members.includes(id))) throw new Error("agent_team_expansion");
    if (restriction?.allowlist) members = restriction.allowlist;
  }
  return {
    members,
    maxDepth: Math.min(team.maxDepth, workflow?.maxDepth ?? Infinity, execution?.maxDepth ?? Infinity),
    maxDelegations: Math.min(team.maxDelegations, workflow?.maxDelegations ?? Infinity, execution?.maxDelegations ?? Infinity),
    maxPerAgent: Math.min(team.maxPerAgent, workflow?.maxPerAgent ?? Infinity, execution?.maxPerAgent ?? Infinity),
  };
}

/** Resolve only declared edges. Verify cycles independently from a root's runtime limits. */
export async function resolveAgentTeam(roots: Revision[], getAgent: (id: string) => Promise<Revision | undefined>) {
  const entries = new Map(roots.map(item => [item.definition.id, item]));
  const specialists = new Set<string>();
  const visiting = new Set<string>();
  const visited = new Set<string>();
  async function visit(item: Revision) {
    const { id, team } = item.definition;
    if (visiting.has(id)) throw new Error("agent_team_cycle");
    if (visited.has(id)) return;
    visiting.add(id);
    for (const member of team?.members ?? []) {
      specialists.add(member);
      if (specialists.size > MAX_TEAM_DEPENDENCIES) throw new Error("agent_team_too_large");
      let definition = entries.get(member);
      if (!definition) {
        definition = await getAgent(member);
        if (!definition || definition.definition.id !== member) throw new Error(`agent_team_member_missing:${member}`);
        entries.set(member, definition);
      }
      await visit(definition);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const root of roots) await visit(root);
  return { agents: [...entries.values()], specialists };
}

export function assertFrozenAgentTeam(run: WorkflowRun) {
  const plan = run.executionPlan;
  if (!plan || !("planVersion" in plan)) return;
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const specialists = new Set<string>();
  function visit(id: string) {
    if (visiting.has(id)) throw new Error("agent_team_cycle");
    if (visited.has(id)) return;
    visiting.add(id);
    const agent = Object.hasOwn(run.agentSnapshots, id) ? run.agentSnapshots[id] : undefined;
    if (!agent) throw new Error("agent_team_snapshot_invalid");
    for (const member of agent.team?.members ?? []) {
      specialists.add(member);
      if (specialists.size > MAX_TEAM_DEPENDENCIES || !Object.hasOwn(run.agentRevisions, member) ||
        !run.agentRevisions[member]) throw new Error("agent_team_snapshot_invalid");
      visit(member);
    }
    visiting.delete(id);
    visited.add(id);
  }
  for (const node of plan.nodes) {
    if (node.blockType !== "agent") continue;
    visit(node.config.agentId);
    effectiveTeam(run.agentSnapshots[node.config.agentId], nodeDelegationRestrictions(node),
      run.executionOverrides?.find(override => override.nodeId === node.id)?.delegation);
  }
  if (Object.values(run.agentSnapshots).some(agent => (agent.team || agent.planning) && !visited.has(agent.id)))
    throw new Error("agent_team_snapshot_invalid");
}

/** Only an explicitly reachable Codex specialist may receive an original attachment. */
export function canDelegateOriginal(run: Pick<WorkflowRun,"agentSnapshots"|"connectionSnapshots"|"executionOverrides">, node: AgentNode) {
  const lead = run.agentSnapshots[node.config.agentId];
  if (!lead) return false;
  const team = effectiveTeam(lead,nodeDelegationRestrictions(node),
    run.executionOverrides?.find(override=>override.nodeId===node.id)?.delegation);
  if (!team?.maxDepth || !team.maxDelegations || !team.maxPerAgent) return false;
  function hasRecipient(ids: string[], depth: number): boolean {
    if (depth<=0) return false;
    return ids.some(id=>{
      const agent=run.agentSnapshots[id];
      if(!agent)return false;
      if(run.connectionSnapshots[agent.connectionKey]?.adapter==="codex-runner")return true;
      return Boolean(agent.team?.maxDelegations && agent.team.maxPerAgent &&
        hasRecipient(agent.team.members,Math.min(depth-1,agent.team.maxDepth)));
    });
  }
  return hasRecipient(team.members,team.maxDepth);
}
