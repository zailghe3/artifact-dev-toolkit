import {
  agentPlanSchema, DELEGATED_STEP_PREFIX, DELEGATION_TOOL, delegatedStep, delegationProposalSchema, MAX_PLAN_REVISIONS,
  MAX_TEAM_INVOCATIONS_PER_RUN, PLAN_TOOL, type AgentPlan, type DelegationProposal,
} from "../adt-runtime/src/agent-team-contract.ts";
import { approvalPolicySchema, executionLimitsSchema, narrowLimits, redactToolData, type ExecutionLimits } from "../adt-runtime/src/agent-contract.ts";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { agentDigest, type AgentJournal, type ToolInvocation } from "./agent-journal.ts";
import type { AgentTool } from "./agent-execution.ts";
import { effectiveTeam, nodeDelegationRestrictions } from "./agent-team-admission.ts";
import { delegationFileScope } from "./agent-delegation-scope.ts";
import { liveDelegationLineage } from "../adt-runtime/src/agent-team-state.ts";
import { runFileDeliverables } from "./file-execution.ts";
import type { AgentDefinitionV1 } from "./workflow-definitions.ts";
import type { RunDetail, StepAttempt, WorkflowRun } from "./workflow-storage.ts";

export type DelegatedExecution = {
  invocation_id: string; admission_id: string; run_id: string; generation: number;
  parent_id: string; root_id: string; root_node_id: string; node_id: string;
  agent_id: string; agent_revision: string; depth: number; objective: string; context: string;
  file_refs: DelegationProposal["files"]; limits: ExecutionLimits; outcome: Record<string, unknown> | null;
};

type StoredDelegation = Omit<DelegatedExecution,"file_refs"|"limits"|"outcome"> & {
  file_refs:string; limits:string; outcome:string|null;
};
const decodeDelegation = (row: StoredDelegation): DelegatedExecution => ({
  ...row, file_refs:JSON.parse(row.file_refs),limits:executionLimitsSchema.parse(JSON.parse(row.limits)),
  outcome:row.outcome ? JSON.parse(row.outcome) : null,
});

export function frozenTeamFor(run: WorkflowRun, nodeId: string, agent: AgentDefinitionV1) {
  const plan = run.executionPlan;
  const node = plan && "planVersion" in plan ? plan.nodes.find(item => item.id === nodeId) : undefined;
  return effectiveTeam(agent, nodeDelegationRestrictions(node?.blockType === "agent" ? node : undefined),
    run.executionOverrides?.find(item => item.nodeId === nodeId)?.delegation);
}

export function orchestrationTools(run: WorkflowRun, nodeId: string, agent: AgentDefinitionV1, files: DelegationProposal["files"] = []): AgentTool[] {
  const team = frozenTeamFor(run, nodeId, agent);
  const tools: AgentTool[] = [];
  if (team?.maxDepth && team.maxDelegations && team.maxPerAgent && team.members.length) {
    const members = team.members.map(id => {
      const member = run.agentSnapshots[id];
      return { id, name: member.name, description: member.description, adapter: run.connectionSnapshots[member.connectionKey].adapter, revision: run.agentRevisions[id] };
    });
    tools.push({
      key: DELEGATION_TOOL, alias: DELEGATION_TOOL, target: "Authorised Agent team",
      description: ("Optionally delegate one objective with explicit context and admitted file/version pairs. Available Agents: " +
        members.map(member => `${member.id} (${member.adapter}): ${member.name.slice(0,45)} ${member.description.slice(0,28)}`).join("; ")
        + (files.length ? ` Shareable file/version pairs: ${files.map(file=>`${file.id}/${file.versionId}`).join(", ")}` : "")).slice(0,2048),
      schema: {type:"object",additionalProperties:false,required:["agentId","objective"],properties:{
        agentId:{type:"string",minLength:1,maxLength:80},objective:{type:"string",minLength:1,maxLength:2000},
        context:{type:"string",maxLength:12000},files:{type:"array",maxItems:8,items:{
          type:"object",additionalProperties:false,required:["id","versionId"],properties:{
            id:{type:"string",minLength:36,maxLength:36},versionId:{type:"string",minLength:36,maxLength:36},
          },
        }},
      }},
      policy: approvalPolicySchema.parse({classification: "read_only"}),
      frozen: { type: "delegation", version: 1, team, members },
    });
  }
  if (agent.planning && run.connectionSnapshots[agent.connectionKey]?.adapter !== "codex-runner") tools.push({
    key: PLAN_TOOL, alias: PLAN_TOOL, target: "Run activity",
    description: "Optionally report a task plan or revise it. Supply the complete current plan and reuse stable item IDs. Include task steps and their status only.",
    schema: {type:"object",additionalProperties:false,required:["items"],properties:{items:{type:"array",minItems:1,maxItems:16,items:{
      type:"object",additionalProperties:false,required:["id","title","status"],properties:{
        id:{type:"string",minLength:1,maxLength:64},title:{type:"string",minLength:1,maxLength:300},
        status:{type:"string",enum:["pending","in_progress","completed","blocked","failed"]},
      },
    }}}},
    policy: approvalPolicySchema.parse({classification: "read_only"}),
    frozen: { type: "plan", version: 1 },
  });
  return tools;
}

export async function readDelegation(db: PostgresWorkflowDatabase, runId: string, nodeId: string) {
  if (!delegatedStep(nodeId)) return undefined;
  const row = await db.prepare("SELECT * FROM agent_delegations WHERE run_id=? AND node_id=?")
    .bind(runId,nodeId).first<StoredDelegation>();
  return row?decodeDelegation(row):undefined;
}

const teamDefaults = {modelTurns: 12, toolProposals: 12, toolExecutions: 12};
const budgetKeys = ["modelTurns", "toolProposals", "toolExecutions", "toolResultBytes", "activeMs", "totalTokens"] as const;
const minimum = { modelTurns: 1, toolProposals: 1, toolExecutions: 1, toolResultBytes: 1024, activeMs: 1000, totalTokens: 1 };

/** Reserve disjoint parent and child allowances up front, including for a running Codex turn. */
export function teamBudget(agent: AgentDefinitionV1, narrowed: Partial<ExecutionLimits> | undefined, canDelegate: boolean) {
  const total = narrowLimits(agent.team ? {...teamDefaults, ...agent.executionLimits} : agent.executionLimits, narrowed);
  const personal = {...total};
  if (canDelegate) for (const key of budgetKeys) personal[key] = Math.max(minimum[key], Math.ceil(total[key] / 2));
  return { total, personal };
}

function childBudget(agent: AgentDefinitionV1, limits: ReturnType<typeof teamBudget>, remainingCalls: number, reserved: ExecutionLimits[]) {
  const child = narrowLimits(agent.team ? {...teamDefaults,...agent.executionLimits} : agent.executionLimits);
  for (const key of budgetKeys) {
    const available = limits.total[key] - limits.personal[key] - reserved.reduce((sum, value) => sum + value[key], 0);
    if (available < minimum[key]) return undefined;
    child[key] = Math.min(child[key], Math.max(minimum[key],Math.floor(available / remainingCalls)));
  }
  child.pendingApprovals = Math.min(child.pendingApprovals, limits.total.pendingApprovals);
  return executionLimitsSchema.parse(child);
}

const denied = (code: string) => ({ok:false, denied:true, code, result:{status:"denied", code}});
const active = (status: StepAttempt["status"]) => status === "starting" || status === "waiting_provider";
const continuationId = (child: DelegatedExecution) =>
  agentDigest([child.run_id,child.generation,child.node_id,child.node_id,1,1]);

export async function writeAgentPlan(db: PostgresWorkflowDatabase, continuationId: string, sourceId: string,
  source: "native" | "codex", plan: AgentPlan) {
  const items = agentPlanSchema.parse(redactToolData(plan)).items;
  return db.transaction(async tx => {
    const row = await tx.prepare(`SELECT c.id FROM agent_continuations c JOIN workflow_runs r ON r.id=c.run_id
      WHERE c.id=? AND c.generation=r.workflow_generation AND r.status IN ('running','waiting_approval')
      AND r.cancel_requested_at IS NULL AND r.failure_code IS NULL AND c.codex_turn_lost_at IS NULL
      AND ${liveDelegationLineage("c")} FOR UPDATE OF c`)
      .bind(continuationId).first<{id:string}>();
    if (!row) return undefined;
    const previous = await tx.prepare("SELECT revision FROM agent_plan_updates WHERE continuation_id=? AND source_id=?")
      .bind(continuationId,sourceId).first<{revision:number}>();
    if (previous) return previous.revision;
    const latest = await tx.prepare("SELECT revision,items FROM agent_plan_updates WHERE continuation_id=? ORDER BY revision DESC LIMIT 1")
      .bind(continuationId).first<{revision:number;items:string}>();
    if (latest && agentDigest(JSON.parse(latest.items)) === agentDigest(items)) return latest.revision;
    const revision = (latest?.revision ?? 0) + 1;
    if (revision > MAX_PLAN_REVISIONS) return undefined;
    await tx.prepare("INSERT INTO agent_plan_updates (continuation_id,source_id,revision,source,items) VALUES (?,?,?,?,?::jsonb)")
      .bind(continuationId,sourceId,revision,source,JSON.stringify(items)).run();
    return revision;
  });
}

export async function progressTeamTool(input: {
  db: PostgresWorkflowDatabase; journal: AgentJournal; call: ToolInvocation; detail: RunDetail; parentAttempt: StepAttempt;
  agent: AgentDefinitionV1; verifyAuthority?:()=>Promise<unknown>; budget: ReturnType<typeof teamBudget>; advance: (child: DelegatedExecution) => Promise<void>;
}) {
  const { db, journal, call, detail, parentAttempt, agent, budget } = input;
  if (call.tool_key === PLAN_TOOL) {
    const plan = agentPlanSchema.safeParse(JSON.parse(call.arguments_json));
    if (!plan.success) return denied("agent_plan_invalid");
    const revision = await writeAgentPlan(db,call.continuation_id,call.id,"native",plan.data);
    return revision ? {ok:true,result:{revision}} : denied("agent_plan_unavailable");
  }
  const proposal = delegationProposalSchema.safeParse(JSON.parse(call.arguments_json));
  if (!proposal.success) return denied("delegation_invalid");
  const {run} = detail;
  const parent = await readDelegation(db,run.id,parentAttempt.stepId);
  if (delegatedStep(parentAttempt.stepId)&&!parent) throw new Error("agent_team_snapshot_invalid");
  const target = Object.hasOwn(run.agentSnapshots,proposal.data.agentId) ? run.agentSnapshots[proposal.data.agentId] : undefined;
  const team = frozenTeamFor(run,parentAttempt.stepId,agent);
  if (!target || !team?.members.includes(target.id)) return denied("delegation_not_authorised");
  const connection = run.connectionSnapshots[target.connectionKey];
  const rootNode = parent?.root_node_id ?? parentAttempt.stepId;
  const rootId = parent?.root_id ?? call.continuation_id;
  const depth = (parent?.depth ?? 0) + 1;
  const refs = proposal.data.files ?? [];

  const existing = await readDelegation(db,run.id,DELEGATED_STEP_PREFIX+call.id);
  if (!existing && input.verifyAuthority) {
    try { await input.verifyAuthority(); }
    catch { return denied("delegation_repository_authority_unavailable"); }
  }
  const admitted = await db.transaction(async tx => {
    const locked = await tx.prepare(`SELECT id FROM workflow_runs WHERE id=? AND workflow_generation=?
      AND status IN ('running','waiting_approval') AND cancel_requested_at IS NULL AND failure_code IS NULL FOR UPDATE`)
      .bind(run.id,run.workflowGeneration).first<{id:string}>();
    if (!locked) return denied("delegation_parent_inactive");
    const exact = await tx.prepare(`SELECT i.id FROM agent_tool_invocations i JOIN agent_continuations c ON c.id=i.continuation_id
      JOIN workflow_step_attempts a ON a.run_id=c.run_id AND a.step_id=c.node_id AND a.iteration=c.iteration AND a.attempt=c.attempt
      WHERE i.id=? AND i.fingerprint=? AND i.admission_id=? AND c.run_id=? AND c.generation=? AND c.node_id=?
      AND i.state='admitted' AND c.state='tools' AND c.codex_turn_lost_at IS NULL AND a.status IN ('starting','waiting_provider')
      AND ${liveDelegationLineage("c")}`)
      .bind(call.id,call.fingerprint,call.admission_id,run.id,run.workflowGeneration,parentAttempt.stepId).first<{id:string}>();
    if (!exact) return denied("delegation_parent_inactive");
    const prior = await tx.prepare("SELECT * FROM agent_delegations WHERE invocation_id=?").bind(call.id).first<StoredDelegation>();
    if (prior) return decodeDelegation(prior);
    const files = await delegationFileScope(tx,{runId:run.id,generation:run.workflowGeneration,nodeId:parentAttempt.stepId},refs,connection);
    if (!files) return denied("delegation_file_not_authorised");
    const tree = (await tx.prepare("SELECT * FROM agent_delegations WHERE run_id=? ORDER BY depth LIMIT ?")
      .bind(run.id, MAX_TEAM_INVOCATIONS_PER_RUN).all<StoredDelegation>()).results.map(decodeDelegation);
    const currentTree = tree.filter(child => child.root_id === rootId && child.generation === run.workflowGeneration);
    const byContinuation = new Map(currentTree.map(child => [continuationId(child),child]));
    const ancestors: DelegatedExecution[] = [];
    for (let current = parent; current; current = byContinuation.get(current.parent_id)) {
      if (ancestors.length >= depth || !byContinuation.has(continuationId(current)))
        return denied("delegation_parent_inactive");
      ancestors.push(current);
    }
    if (ancestors.length !== depth - 1 || (ancestors.at(-1)?.parent_id ?? call.continuation_id) !== rootId)
      return denied("delegation_parent_inactive");
    const root = await tx.prepare("SELECT node_id,provider FROM agent_continuations WHERE id=?")
      .bind(rootId).first<{node_id:string;provider:string}>();
    const rootNodeDefinition = run.executionPlan && "planVersion" in run.executionPlan
      ? run.executionPlan.nodes.find(node => node.id === root?.node_id) : undefined;
    if (rootNodeDefinition?.blockType !== "agent") return denied("delegation_parent_inactive");
    const rootAgent = run.agentSnapshots[rootNodeDefinition.config.agentId];
    const rootTeam = frozenTeamFor(run, rootNode, rootAgent);
    if (!rootTeam) return denied("delegation_not_authorised");
    if ([rootAgent.id,...ancestors.map(child => child.agent_id)].includes(target.id)) return denied("delegation_cycle");
    if (run.connectionSnapshots[target.connectionKey].adapter === "codex-runner" &&
      (root?.provider === "codex-runner" || ancestors.some(child =>
        run.connectionSnapshots[run.agentSnapshots[child.agent_id].connectionKey].adapter === "codex-runner")))
      return denied("delegation_codex_capacity_occupied");
    const direct = currentTree.filter(child => child.parent_id === call.continuation_id);
    if (tree.length >= MAX_TEAM_INVOCATIONS_PER_RUN) return denied("delegation_limit_reached");
    const scopes = [{id:rootId,depth:0,team:rootTeam}, ...ancestors.map(child => ({
      id:continuationId(child),depth:child.depth,team:frozenTeamFor(run,child.node_id,run.agentSnapshots[child.agent_id]),
    }))];
    for (const scope of scopes) {
      const subtree = scope.id === rootId ? currentTree : currentTree.filter(candidate => {
        for (let current: DelegatedExecution | undefined = candidate; current && current.depth > scope.depth;
          current = byContinuation.get(current.parent_id)) {
          if (current.parent_id === scope.id) return true;
        }
        return false;
      });
      if (!scope.team || depth - scope.depth > scope.team.maxDepth || subtree.length >= scope.team.maxDelegations ||
        subtree.filter(child => child.agent_id === target.id).length >= scope.team.maxPerAgent)
        return denied("delegation_limit_reached");
    }
    const limits = childBudget(target,budget,Math.min(2,team.maxDelegations-direct.length),direct.map(child => child.limits));
    if (!limits) return denied("delegation_budget_exhausted");
    const nodeId = DELEGATED_STEP_PREFIX + call.id;
    await tx.prepare(`INSERT INTO agent_delegations (invocation_id,admission_id,run_id,generation,parent_id,root_id,root_node_id,
      node_id,agent_id,agent_revision,depth,objective,context,file_refs,limits)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?::jsonb,?::jsonb)`)
      .bind(call.id,call.admission_id,run.id,run.workflowGeneration,call.continuation_id,rootId,rootNode,nodeId,target.id,
        run.agentRevisions[target.id],depth,proposal.data.objective,proposal.data.context ?? "",JSON.stringify(refs),JSON.stringify(limits)).run();
    await tx.prepare(`INSERT INTO workflow_step_attempts (run_id,step_id,graph_activation_id,iteration,attempt,agent_id,connection_key,status)
      VALUES (?,?,?,1,1,?,?,'pending')`).bind(run.id,nodeId,nodeId,target.id,target.connectionKey).run();
    return decodeDelegation((await tx.prepare("SELECT * FROM agent_delegations WHERE invocation_id=?").bind(call.id).first<StoredDelegation>())!);
  });
  if ("ok" in admitted) return admitted;
  if (admitted.outcome) return admitted.outcome;
  await input.advance(admitted);
  const recorded=await recordDelegationOutcome(db,admitted,{successfulOnly:true});
  // The original call can be closed while the child result is being recorded.
  return (await journal.call(call.id))?.state === "admitted" ? recorded : undefined;
}

export async function recordDelegationOutcome(db:PostgresWorkflowDatabase, admitted:Pick<DelegatedExecution,"node_id"|"run_id"|"invocation_id"|"agent_id"|"agent_revision">,
  options:{successfulOnly?:boolean}={}) {
  const child = await db.prepare(`SELECT status,output_text,safe_failure_message,failure_category FROM workflow_step_attempts
    WHERE run_id=? AND step_id=? AND iteration=1 AND attempt=1`).bind(admitted.run_id,admitted.node_id)
    .first<{status:StepAttempt["status"];output_text:string|null;safe_failure_message:string|null;failure_category:string|null}>();
  if (!child || active(child.status) || child.status === "pending" || options.successfulOnly&&child.status!=="succeeded") return;
  const deliverables = child.status === "succeeded" ? (await runFileDeliverables(db,admitted.run_id)).filter(file => file.nodeId === admitted.node_id)
    .map(({id,versionId,filename}) => ({id,versionId,filename})) : [];
  const status = child.status === "succeeded" ? "completed" : child.status === "cancelled" || child.failure_category === "cancelled" ? "cancelled" :
    child.failure_category === "provider_start_ambiguous" ? "uncertain" : "failed";
  const result = redactToolData({ok:status === "completed",result:{
    status,executionId:admitted.node_id,agentId:admitted.agent_id,agentRevision:admitted.agent_revision,
    ...(child.status === "succeeded" ? { output: child.output_text?.slice(0,12000) ?? "", deliverables } :
      { message: child.safe_failure_message ?? "The delegated execution stopped." }),
  }});
  await db.prepare("UPDATE agent_delegations SET outcome=?::jsonb WHERE invocation_id=? AND outcome IS NULL")
    .bind(JSON.stringify(result),admitted.invocation_id).run();
  return (await readDelegation(db,admitted.run_id,admitted.node_id))?.outcome ?? undefined;
}

export async function inspectAgentOrchestration(db: PostgresWorkflowDatabase, run: WorkflowRun) {
  const delegations = (await db.prepare(`SELECT d.*, c.node_id AS parent_node, c.activation_id AS parent_activation,
    c.iteration AS parent_iteration, c.attempt AS parent_attempt, s.status, s.safe_failure_message,s.output_text,
    EXISTS(SELECT 1 FROM agent_continuations child JOIN agent_tool_invocations i ON i.continuation_id=child.id
      WHERE child.run_id=d.run_id AND child.node_id=d.node_id AND child.generation=d.generation AND i.state IN ('waiting','unknown')) AS waiting
    FROM agent_delegations d JOIN agent_continuations c ON c.id=d.parent_id
    JOIN workflow_step_attempts s ON s.run_id=d.run_id AND s.step_id=d.node_id AND s.iteration=1 AND s.attempt=1
    WHERE d.run_id=? ORDER BY d.created_at,d.node_id LIMIT ?`).bind(run.id,MAX_TEAM_INVOCATIONS_PER_RUN)
    .all<StoredDelegation & {parent_node:string;parent_activation:string;parent_iteration:number;parent_attempt:number;
      status:StepAttempt["status"];safe_failure_message:string|null;output_text:string|null;waiting:boolean}>()).results;
  const plans = (await db.prepare(`SELECT DISTINCT ON (p.continuation_id) p.continuation_id,p.revision,p.source,p.items,
    c.node_id,c.activation_id,c.generation,c.iteration,c.attempt,s.agent_id,s.status
    FROM agent_plan_updates p JOIN agent_continuations c ON c.id=p.continuation_id
    JOIN workflow_step_attempts s ON s.run_id=c.run_id AND s.step_id=c.node_id AND s.iteration=c.iteration AND s.attempt=c.attempt
    WHERE c.run_id=? ORDER BY p.continuation_id,p.revision DESC LIMIT 128`).bind(run.id)
    .all<{continuation_id:string;revision:number;source:string;items:string;node_id:string;activation_id:string;
      generation:number;iteration:number;attempt:number;agent_id:string;status:string}>()).results;
  const plan = run.executionPlan;
  const teams = plan && "planVersion" in plan ? plan.nodes.flatMap(node => {
    if (node.blockType !== "agent") return [];
    const agent = run.agentSnapshots[node.config.agentId], team = frozenTeamFor(run,node.id,agent);
    if (!team) return [];
    return [{nodeId:node.id,name:agent.name,members:team.maxDepth&&team.maxDelegations&&team.maxPerAgent
      ? team.members.map(id=>({id,name:run.agentSnapshots[id].name})) : []}];
  }) : [];
  return {
    teams,
    delegations:delegations.map(row=>({
      id:row.node_id,nodeId:row.root_node_id,parentNodeId:row.parent_node,parentActivationId:row.parent_activation,
      generation:row.generation,parentIteration:row.parent_iteration,parentAttempt:row.parent_attempt,
      name:run.agentSnapshots[row.agent_id]?.name??row.agent_id,revision:row.agent_revision,
      objective:redactToolData(row.objective),status:row.waiting&&active(row.status)?"waiting":row.status,
      outcome:row.outcome?JSON.parse(row.outcome).result:row.status==="succeeded"?
        {status:"completed",output:redactToolData(row.output_text?.slice(0,12000)??"")}:undefined,
      message:row.safe_failure_message??undefined,
    })),
    plans:plans.map(row=>({id:row.continuation_id,revision:row.revision,source:row.source,
      items:agentPlanSchema.parse({items:JSON.parse(row.items)}).items,nodeId:row.node_id,activationId:row.activation_id,
      generation:row.generation,iteration:row.iteration,attempt:row.attempt,name:run.agentSnapshots[row.agent_id]?.name??row.agent_id,status:row.status})),
  };
}
