import { z } from "zod";
import { checkpointGatewayOperationSchema, executionFailureEvidenceSchema } from "../adt-runtime/src/provider-execution.ts";
import { managementEvidenceSchema } from "../adt-runtime/src/runtime-control-contract.ts";
import { transportReasons } from "./safe-transport-exception.ts";
import type { FailureCategory, ProviderTransportDiagnostics } from "./workflow-adapter.ts";

export const MAX_WORKFLOW_ORCHESTRATION_DIAGNOSTIC_BYTES = 4096;
export const workflowOrchestrationStages = ["runtime_readiness", "runtime_transport", "checkpoint_gateway", "graph_node_gateway",
 "runtime_response", "runtime_langgraph", "runtime_scheduler"] as const;
export const workflowOrchestrationCodes = ["capability_unavailable", "authentication_failed", "protocol_incompatible", "runtime_unavailable",
 "timeout", "network_error", "checkpoint_unavailable", "checkpoint_authority_invalid", "checkpoint_backend_unavailable",
 "checkpoint_state_conflicting", "checkpoint_state_invalid", "graph_node_unavailable", "graph_node_authority_invalid",
 "graph_node_backend_unavailable", "malformed_response", "execution_failed"] as const;
export type WorkflowOrchestrationStage = typeof workflowOrchestrationStages[number];
export type WorkflowOrchestrationCode = typeof workflowOrchestrationCodes[number];

const gatewayStages = ["checkpoint_gateway", "graph_node_gateway"] as const;
const transportOutcomes = ["response_received", "timeout", "network_error"] as const;
const validGatewayStageCode = (stage: unknown, code: unknown) => stage === "checkpoint_gateway" ? String(code).startsWith("checkpoint_") :
 stage === "graph_node_gateway" ? String(code).startsWith("graph_node_") : true;
const runtimeOrchestrationEvidenceSchema = z.strictObject({
 stage: z.enum(gatewayStages), code: z.enum(workflowOrchestrationCodes),
 httpStatus: z.number().int().min(100).max(599).optional(),
 transportOutcome: z.enum(transportOutcomes).optional(),
}).refine(value => validGatewayStageCode(value.stage, value.code));
export type RuntimeOrchestrationEvidence = z.infer<typeof runtimeOrchestrationEvidenceSchema>;

export function parseRuntimeOrchestrationEvidence(value: unknown): RuntimeOrchestrationEvidence | undefined {
 return runtimeOrchestrationEvidenceSchema.safeParse(value).data;
}

export const schedulerExecutionEvidenceSchema = executionFailureEvidenceSchema.extend({
 gateway: runtimeOrchestrationEvidenceSchema.optional(),
 checkpointOperation: checkpointGatewayOperationSchema.optional(),
 brokerRequestId: managementEvidenceSchema.shape.requestId.optional(),
}).refine(evidence => (!evidence.checkpointOperation || evidence.operation === "workflow_checkpoint_callback") &&
 (!evidence.brokerRequestId || evidence.operation === "repository_authorization") &&
 (!evidence.gateway || evidence.operation === (evidence.gateway.stage === "checkpoint_gateway" ? "workflow_checkpoint_callback" : "workflow_node_callback")));
export type WorkflowExecutionEvidence = z.infer<typeof schedulerExecutionEvidenceSchema>;

export function workflowExecutionEvidenceForModel(evidence: WorkflowExecutionEvidence | undefined) {
 if (!evidence) return null;
 const safe = { ...evidence };
 delete safe.brokerRequestId;
 return safe;
}

export const workflowSchedulerCauses = ["invalid_run_snapshot", "execution_plan_invalid", "workflow_output_unverified",
 "postgres_connection_failed", "postgres_permission_denied", "postgres_query_failed", "postgres_transaction_failed", "postgres_timeout",
 "checkpoint_failure", "graph_node_failure", "lease_release_failed", "repository_credential_failed", "unexpected_progression_failure"] as const;
export type WorkflowSchedulerCause = typeof workflowSchedulerCauses[number];
const schedulerCauses = new Set<string>(workflowSchedulerCauses);

export type WorkflowOrchestrationDiagnostic = {
 version: 1;
 stage: WorkflowOrchestrationStage;
 category: FailureCategory;
 runtimeCode?: RuntimeSafeErrorCode;
 orchestrationCode: WorkflowOrchestrationCode;
 schedulerCause?: WorkflowSchedulerCause;
 originalSchedulerCause?: WorkflowSchedulerCause;
 execution?: WorkflowExecutionEvidence;
 originalExecution?: WorkflowExecutionEvidence;
 runtimeTransport?: Pick<ProviderTransportDiagnostics, "outcome" | "reason" | "runtimeErrorName" | "httpStatus" | "elapsedMs" | "clientRequestId">;
 gatewayTransport?: { outcome: typeof transportOutcomes[number]; httpStatus?: number };
 consecutiveFailures: number;
 recoveryRetriesAllowed: number;
 transportTurnCount?: number;
 runtimeReadinessAttemptCount?: number;
 runtimeExecutionRequestCount?: number;
 externalSubrequestCount?: number;
 observedAt: string;
};
export const runtimeSafeErrorCodes = ["runtime_authentication_failed", "invalid_request", "credential_invalid", "unsupported_operation",
 "protocol_incompatible", "capability_unavailable", "runtime_unavailable", "execution_failed", "malformed_response"] as const;
export type RuntimeSafeErrorCode = typeof runtimeSafeErrorCodes[number];

const stages = new Set<string>(workflowOrchestrationStages), codes = new Set<string>(workflowOrchestrationCodes);
const categories = new Set<string>(["authentication_failed", "configuration_invalid", "connection_unavailable", "provider_unavailable",
 "provider_rejected", "provider_timeout", "provider_start_ambiguous", "malformed_response", "output_too_large", "internal_error"]);
const outcomes = new Set<string>(transportOutcomes), reasons = new Set<string>(transportReasons);
const errorNames = new Set(["AbortError", "TypeError", "Error"]), runtimeCodes = new Set<string>(runtimeSafeErrorCodes);
const integer = (value: unknown, min: number, max: number) => Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
const identifier = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 256 && /^[A-Za-z0-9:_-]+$/.test(value);

export function parseWorkflowOrchestrationDiagnostic(value: unknown): WorkflowOrchestrationDiagnostic | undefined {
 if (!value || Array.isArray(value) || typeof value !== "object") return;
 const v = value as Record<string, unknown>;
 if (Object.keys(v).some(key => !["version", "stage", "category", "runtimeCode", "orchestrationCode", "schedulerCause",
  "originalSchedulerCause", "execution", "originalExecution", "runtimeTransport", "gatewayTransport", "consecutiveFailures",
  "recoveryRetriesAllowed", "transportTurnCount", "runtimeReadinessAttemptCount", "runtimeExecutionRequestCount",
  "externalSubrequestCount", "observedAt"].includes(key)) || v.version !== 1 || !stages.has(String(v.stage)) ||
  !categories.has(String(v.category)) || !codes.has(String(v.orchestrationCode)) || !validGatewayStageCode(v.stage, v.orchestrationCode) ||
  !integer(v.consecutiveFailures, 1, 32769) || !integer(v.recoveryRetriesAllowed, 0, 32768) ||
  [v.transportTurnCount, v.runtimeReadinessAttemptCount, v.runtimeExecutionRequestCount, v.externalSubrequestCount]
   .some(count => count !== undefined && !integer(count, 0, 32768)) ||
  typeof v.observedAt !== "string" || !Number.isFinite(Date.parse(v.observedAt)) ||
  v.runtimeCode !== undefined && !runtimeCodes.has(String(v.runtimeCode))) return;

 const scheduler = v.stage === "runtime_scheduler";
 if (scheduler ? !schedulerCauses.has(String(v.schedulerCause)) ||
    v.originalSchedulerCause !== undefined && !schedulerCauses.has(String(v.originalSchedulerCause)) :
    v.schedulerCause !== undefined || v.originalSchedulerCause !== undefined || v.originalExecution !== undefined) return;

 let runtimeTransport: WorkflowOrchestrationDiagnostic["runtimeTransport"];
 if (v.runtimeTransport !== undefined) {
  if (!v.runtimeTransport || Array.isArray(v.runtimeTransport) || typeof v.runtimeTransport !== "object") return;
  const t = v.runtimeTransport as Record<string, unknown>;
  if (Object.keys(t).some(key => !["outcome", "reason", "runtimeErrorName", "httpStatus", "elapsedMs", "clientRequestId"].includes(key)) ||
   !outcomes.has(String(t.outcome)) || t.reason !== undefined && !reasons.has(String(t.reason)) ||
   t.runtimeErrorName !== undefined && !errorNames.has(String(t.runtimeErrorName)) ||
   t.httpStatus !== undefined && !integer(t.httpStatus, 100, 599) || !integer(t.elapsedMs, 0, 3_600_000) || !identifier(t.clientRequestId)) return;
  runtimeTransport = t as WorkflowOrchestrationDiagnostic["runtimeTransport"];
 }
 let gatewayTransport: WorkflowOrchestrationDiagnostic["gatewayTransport"];
 if (v.gatewayTransport !== undefined) {
  if (!gatewayStages.some(stage => stage === v.stage) || !v.gatewayTransport ||
      Array.isArray(v.gatewayTransport) || typeof v.gatewayTransport !== "object") return;
  const t = v.gatewayTransport as Record<string, unknown>;
  if (Object.keys(t).some(key => !["outcome", "httpStatus"].includes(key)) || !outcomes.has(String(t.outcome)) ||
   t.httpStatus !== undefined && !integer(t.httpStatus, 100, 599)) return;
  gatewayTransport = t as WorkflowOrchestrationDiagnostic["gatewayTransport"];
 }
 const execution = (scheduler ? schedulerExecutionEvidenceSchema : executionFailureEvidenceSchema).safeParse(v.execution).data;
 const originalExecution = schedulerExecutionEvidenceSchema.safeParse(v.originalExecution).data;
 if (v.execution !== undefined && !execution || v.originalExecution !== undefined && !originalExecution) return;

 const parsed = { version: 1, stage: v.stage, category: v.category, orchestrationCode: v.orchestrationCode,
  ...(v.runtimeCode === undefined ? {} : { runtimeCode: v.runtimeCode }),
  ...(v.schedulerCause === undefined ? {} : { schedulerCause: v.schedulerCause }),
  ...(v.originalSchedulerCause === undefined ? {} : { originalSchedulerCause: v.originalSchedulerCause }),
  ...(runtimeTransport ? { runtimeTransport } : {}), ...(execution ? { execution } : {}),
  ...(originalExecution ? { originalExecution } : {}), ...(gatewayTransport ? { gatewayTransport } : {}),
  consecutiveFailures: v.consecutiveFailures, recoveryRetriesAllowed: v.recoveryRetriesAllowed,
  ...(v.transportTurnCount === undefined ? {} : { transportTurnCount: v.transportTurnCount }),
  ...(v.runtimeReadinessAttemptCount === undefined ? {} : { runtimeReadinessAttemptCount: v.runtimeReadinessAttemptCount }),
  ...(v.runtimeExecutionRequestCount === undefined ? {} : { runtimeExecutionRequestCount: v.runtimeExecutionRequestCount }),
  ...(v.externalSubrequestCount === undefined ? {} : { externalSubrequestCount: v.externalSubrequestCount }),
  observedAt: v.observedAt,
 } as WorkflowOrchestrationDiagnostic;
 return new TextEncoder().encode(JSON.stringify(parsed)).byteLength <= MAX_WORKFLOW_ORCHESTRATION_DIAGNOSTIC_BYTES ? parsed : undefined;
}

export function serializeWorkflowOrchestrationDiagnostic(value: WorkflowOrchestrationDiagnostic) {
 const parsed = parseWorkflowOrchestrationDiagnostic(value);
 if (!parsed) throw new Error("invalid_orchestration_diagnostic");
 return JSON.stringify(parsed);
}
