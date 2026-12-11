import { DELEGATED_STEP_PREFIX } from "../adt-runtime/src/agent-team-contract.ts";
import { createHash } from "node:crypto";
import type { WorkflowRun } from "./workflow-storage.ts";
import type { StepFailure } from "./workflow-operation-diagnostics.ts";
import { agentOutputContractSchema, validateAgentOutput, WorkflowDataError, type AgentOutputContract } from "../adt-runtime/src/workflow-structured-data.ts";
import { workflowDataMessages } from "../adt-runtime/src/workflow-condition.ts";

export class InvalidWorkflowAgentPlan extends Error {
  readonly category = "configuration_invalid" as const;
  readonly safeMessage = "The frozen Workflow Agent block or output contract is invalid.";
  readonly retryable = false;

  constructor() { super("invalid_workflow_agent_plan"); }
}

export function frozenWorkflowNode(run: WorkflowRun, nodeId: string) {
  const plan = run.executionPlan;
  // Historical linear plans have no planVersion and cannot define Agent output contracts.
  if (!plan || typeof plan !== "object" || !("planVersion" in plan) || plan.planVersion !== 2) return;
  if (!Array.isArray(plan.nodes)) throw new InvalidWorkflowAgentPlan();
  const node = plan.nodes.find(node => node?.id === nodeId);
  if (!node && !nodeId.startsWith(DELEGATED_STEP_PREFIX)) throw new InvalidWorkflowAgentPlan();
  return node;
}

export function workflowAgentOutput(run: WorkflowRun, nodeId: string) {
  const node = frozenWorkflowNode(run,nodeId);
  if (node?.blockType !== "agent" || node.blockVersion !== 5) return;
  const contract = agentOutputContractSchema.safeParse(node.config?.output);
  if (!contract.success) throw new InvalidWorkflowAgentPlan();
  return contract.data;
}

export function withAgentOutputInstructions(prompt: string, contract: AgentOutputContract | undefined) {
  return contract?.mode === "json" ? `${prompt}\n\nFinal response contract\nUse any authorized tools as needed. Return exactly one JSON value matching this JSON Schema as the final response. Do not use code fences or surrounding prose.\n${JSON.stringify(contract.schema)}` : prompt;
}

export function agentOutputFailure(contract: AgentOutputContract | undefined, text: string): StepFailure | undefined {
  if (contract?.mode !== "json") return;
  try { validateAgentOutput(contract,text); }
  catch (error) {
    if (!(error instanceof WorkflowDataError)) throw error;
    const category = error.code === "invalid_json" ? "structured_output_invalid_json" :
      error.code === "schema_mismatch" ? "structured_output_schema_mismatch" : "structured_output_limit";
    return {category,safeMessage:workflowDataMessages[error.code],retryable:false,
      diagnostic:{component:"adt_runtime",operation:"agent_result_recovery",stage:"response",outcome:"failed",
        schemaDigest:createHash("sha256").update(JSON.stringify(contract.schema)).digest("hex")}};
  }
}

export function assertWorkflowAgentOutput(run: WorkflowRun, nodeId: string, text: string) {
  const failure = agentOutputFailure(workflowAgentOutput(run,nodeId),text);
  if (failure) throw Object.assign(new Error(failure.category),failure);
}
