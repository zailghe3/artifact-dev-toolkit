import { executionFailureEvidenceSchema } from "../adt-runtime/src/provider-execution.ts";
import { conversationSchema } from "../adt-runtime/src/agent-contract.ts";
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
 "tool_proposal_unauthorized","tool_proposal_arguments_invalid","model_result_persistence_failed","model_failure_unknown",
 "model_outcome_unknown","agent_connection_unavailable","agent_snapshot_invalid","agent_progression_failed","agent_final_state_invalid","tool_result_budget_exceeded","tool_outcome_unknown"]);
export type AgentFailureCause = z.infer<typeof agentFailureCauseSchema>;

export const journaledAgentFailureSchema=z.object({
  category:z.enum(failureCategories),
  safeMessage:z.string().min(1).max(512),
  diagnostics:agentOperationDiagnosticsSchema.optional(),
  cause:agentFailureCauseSchema.optional(),
  execution:executionFailureEvidenceSchema.optional(),
  origin:z.enum(["agent","adt_runtime"]).optional(),
  outcome:z.enum(["not_started","failed","unknown","completed"]).optional(),
}).strict();
export type JournaledAgentFailure=z.infer<typeof journaledAgentFailureSchema>;
export const agentFailureEvidenceSchema=journaledAgentFailureSchema.omit({safeMessage:true});
export type AgentFailureEvidence=z.infer<typeof agentFailureEvidenceSchema>;

export function readCompletedAgentResult(value:string):{state:"completed";outputText:string}|{state:"failed";failure:JournaledAgentFailure}{
 const invalid=(cause:"response_json_invalid"|"response_schema_invalid")=>({state:"failed" as const,failure:{
  category:"internal_error" as const,cause:"agent_final_state_invalid" as const,
  safeMessage:"The saved Agent result could not be read.",outcome:"unknown" as const,
  execution:{component:"adt_runtime" as const,cause,outcome:"unconfirmed" as const},
 }});
 let decoded:unknown;
 try{decoded=JSON.parse(value)}catch{return invalid("response_json_invalid")}
 const parsed=conversationSchema.safeParse(decoded),last=parsed.data?.at(-1);
 if(last?.role!=="assistant"||last.calls.length)return invalid("response_schema_invalid");
 return {state:"completed",outputText:last.text};
}

export function parseJournaledAgentFailure(value:unknown):JournaledAgentFailure|undefined{
  if(typeof value!=="string"||value.length>4096)return;
  try{return journaledAgentFailureSchema.safeParse(JSON.parse(value)).data}catch{return undefined}
}

export function agentFailureEvidence(failure:JournaledAgentFailure|undefined):AgentFailureEvidence|undefined {
 if(!failure)return;
 const {safeMessage:_,...evidence}=failure;
 const {category,cause,diagnostics,execution}=evidence;
 return {...evidence,
  origin:evidence.origin??(diagnostics||execution?"adt_runtime":"agent"),
  execution:execution??diagnostics?.execution,
  outcome:evidence.outcome??(category==="provider_start_ambiguous"?"unknown":
   cause==="model_result_persistence_failed"?"completed":diagnostics?.providerExecutionEntered===false||
   diagnostics?.outcome==="not_dispatched"?"not_started":undefined),
 };
}

/** The invoking model can see failure classification and timing. Request references stay in operator views. */
export function agentFailureForModel(value:unknown) {
 const failure=agentFailureEvidence(parseJournaledAgentFailure(value));
 if(!failure)return null;
 const {diagnostics,...rest}=failure;
 if(!diagnostics)return rest;
 return {...rest,diagnostics:agentOperationForModel(diagnostics)};
}

export function agentOperationForModel(diagnostics:AgentOperationDiagnostics) {
 const {clientRequestId:_,...transport}=diagnostics;
 return transport;
}

// The caller scopes a.run_id to the authorised run. An attempt's identity includes its graph activation.
export const agentFailureForAttemptSql=`(
 SELECT c.failure_json FROM agent_continuations c
 WHERE c.run_id=a.run_id AND c.node_id=a.step_id AND c.activation_id=COALESCE(a.graph_activation_id,a.step_id)
   AND c.iteration=a.iteration AND c.attempt=a.attempt AND c.failure_json IS NOT NULL
 ORDER BY c.generation DESC LIMIT 1
)`;

export const toolDiagnosticCodes = ["policy_denied","human_rejected","approval_expired","tool_authority_changed",
 "mandatory_security_or_authority_unavailable","approver_authority_revoked","reviewer_authority_revoked","no_authorized_reviewer",
 "security_denied","security_timeout","security_unavailable","tool_execution_failed","tool_authentication_failed",
 "tool_permission_denied","tool_arguments_or_configuration_invalid","tool_rate_limited","tool_timeout","tool_unavailable",
 "tool_response_invalid","tool_result_too_large","tool_reported_failure"] as const;
export const toolDiagnosticCodeSchema=z.enum(toolDiagnosticCodes);
export type ToolDiagnosticCode=z.infer<typeof toolDiagnosticCodeSchema>;

export const toolFailureCodes:Partial<Record<JournaledAgentFailure["category"],ToolDiagnosticCode>>={
 authentication_failed:"tool_authentication_failed",permission_denied:"tool_permission_denied",
 configuration_invalid:"tool_arguments_or_configuration_invalid",rate_limited:"tool_rate_limited",provider_timeout:"tool_timeout",
 connection_unavailable:"tool_unavailable",malformed_response:"tool_response_invalid",output_too_large:"tool_result_too_large",
};
