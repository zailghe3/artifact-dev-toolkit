import { executionFailureEvidenceSchema } from "../adt-runtime/src/provider-execution.ts";
import { transportReasons } from "./safe-transport-exception.ts";
import {z} from "zod";
import {failureCategories} from "./workflow-adapter.ts";
import {runtimeSafeErrorCodes} from "./workflow-orchestration-diagnostics.ts";

export const agentOperationDiagnosticsSchema=z.object({
  operation:z.enum(["model_progression","tool_execution","security_decision"]),
  stage:z.enum(["preparation","readiness","dispatch","response"]),
  clientRequestId:z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
  outcome:z.enum(["not_dispatched","response_received","timeout","network_error"]),
  reason:z.enum(transportReasons).optional(),
  runtimeErrorName:z.enum(["TypeError","AbortError","Error"]).optional(),
  runtimeCode:z.enum([...runtimeSafeErrorCodes,"wrapping_key_invalid","unexpected_redirect"]).optional(),
  elapsedMs:z.number().int().min(0).max(3_600_000),
  httpStatus:z.number().int().min(100).max(599).optional(),
  providerExecutionEntered:z.boolean().optional(),
  execution:executionFailureEvidenceSchema.optional(),
}).strict();
export type AgentOperationDiagnostics=z.infer<typeof agentOperationDiagnosticsSchema>;

export const agentFailureCauseSchema = z.enum(["provider_response_invalid","provider_call_identity_reused",
 "tool_proposal_unauthorized","tool_proposal_arguments_invalid","model_result_persistence_failed","model_failure_unknown"]);
export type AgentFailureCause = z.infer<typeof agentFailureCauseSchema>;

export const journaledAgentFailureSchema=z.object({
  category:z.enum(failureCategories),
  safeMessage:z.string().min(1).max(512),
  diagnostics:agentOperationDiagnosticsSchema.optional(),
  cause:agentFailureCauseSchema.optional(),
  execution:executionFailureEvidenceSchema.optional(),
}).strict();
export type JournaledAgentFailure=z.infer<typeof journaledAgentFailureSchema>;

export function parseJournaledAgentFailure(value:unknown):JournaledAgentFailure|undefined{
  if(typeof value!=="string"||value.length>4096)return;
  try{return journaledAgentFailureSchema.safeParse(JSON.parse(value)).data}catch{return undefined}
}
