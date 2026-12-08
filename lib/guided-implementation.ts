import type { WorkflowD1Database } from "./workflow-d1-storage.ts";
import { implementationLineageSchema, type ImplementationLineage } from "../adt-runtime/src/advisor-proposal-contract.ts";
import { codexRunnerOptionsSchema } from "./workflow-adapter.ts";
import type { WorkflowRun } from "./workflow-storage.ts";
import { assertRunExecutionPolicy, hasReadOnlyExecution } from "./workflow-execution-policy.ts";

export function guidedImplementationPlan(run: WorkflowRun) {
  const plan = run.executionPlan;
  if (!plan || !("planVersion" in plan)) throw Error("proposal_continuation_unavailable");
  const managed = run.managedCodeRepositoryContexts ?? {};
  const agents = plan.nodes.filter(node => node.blockType === "agent" && Object.hasOwn(managed, node.config.agentId));
  const publications = plan.nodes.filter(node => node.blockType === "publish-github-pr");
  const agent = agents[0], publication = publications[0];
  if (agents.length !== 1 || Object.keys(managed).length !== 1 || publications.length !== 1 ||
      agent.blockType !== "agent" || publication.blockType !== "publish-github-pr" || publication.config.sourceNodeId !== agent.id ||
      (agent.blockVersion === 3 || agent.blockVersion === 4 || agent.blockVersion === 5) && agent.config.conversation) throw Error("proposal_continuation_unavailable");
  const definition = run.agentSnapshots[agent.config.agentId];
  const options = codexRunnerOptionsSchema.parse(definition?.adapterOptions);
  if (!options.managedGit || run.connectionSnapshots[definition.connectionKey]?.adapter !== "codex-runner") throw Error("proposal_continuation_unavailable");
  return { agent, publication, definition, options, repository: managed[definition.id] };
}

export function verificationRunKey(proposalId: string, id: string) {
  return `improvement-verification:${proposalId.slice(0, 32)}:${id}`;
}

export function assertVerificationWorkflow(run: WorkflowRun) {
  const plan = run.executionPlan;
  if (!hasReadOnlyExecution(run) || !plan || !("planVersion" in plan) ||
      plan.nodes.length !== 1 || plan.nodes[0].blockType !== "agent") throw Error("proposal_verifier_incompatible");
  assertRunExecutionPolicy(run);
}

export async function guidedLineageForRun(db: WorkflowD1Database, run: WorkflowRun): Promise<ImplementationLineage | undefined> {
  if (!run.clientIdempotencyKey?.startsWith("improvement:")) return;
  const value = await db.prepare("SELECT lineage FROM workflow_proposal_attempts WHERE run_id=?").bind(run.id).first<string>("lineage");
  return value ? implementationLineageSchema.parse(JSON.parse(value)) : undefined;
}
