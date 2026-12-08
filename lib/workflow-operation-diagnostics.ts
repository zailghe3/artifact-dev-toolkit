import { z } from "zod";
import { executionFailureEvidenceSchema } from "../adt-runtime/src/provider-execution.ts";
import { parseRunnerJobDiagnostic, readRunnerFailureEvidence, type RunnerFailureEvidence, type RunnerJobDiagnostic } from "../codex-runner/src/runner-failure-contract.ts";
import { transportReasons } from "./safe-transport-exception.ts";
import { agentFailureCauseSchema } from "./workflow-agent-diagnostics.ts";

const requestReference = z.string().regex(/^[A-Za-z0-9:_-]{1,256}$/);
const transport = z.object({
 clientRequestId:requestReference,requestId:requestReference.optional(),httpStatus:z.number().int().min(100).max(599).optional(),
 elapsedMs:z.number().int().min(0).max(3_600_000),processingMs:z.number().int().min(0).max(3_600_000).optional(),
 outcome:z.enum(["response_received","timeout","network_error"]),reason:z.enum(transportReasons).optional(),
 runtimeErrorName:z.enum(["TypeError","AbortError","Error"]).optional(),
}).strict();
const runner = z.unknown().transform((value, ctx):RunnerJobDiagnostic => {
 const checked=parseRunnerJobDiagnostic(value);
 if(checked)return checked;
 ctx.addIssue({code:"custom",message:"Invalid Runner evidence"});return z.NEVER;
});
const runnerRequest = z.record(z.string(),z.unknown()).transform((value):RunnerFailureEvidence => readRunnerFailureEvidence(value));

export const workflowOperationDiagnosticSchema = z.object({
 component:z.enum(["worker","adt_runtime","codex_runner","repository_manager","github"]),
 operation:z.enum(["agent_preparation","agent_result_recovery","provider_start","provider_poll","provider_cancel","managed_publication"]),
 stage:z.enum(["preparation","dispatch","response","reconciliation","persistence","rollback"]).optional(),
 cause:z.enum([...agentFailureCauseSchema.options,"provider_task_identity_missing","cancellation_failed","cancellation_pending",
  "provider_connection_unavailable","provider_adapter_unavailable","execution_result_persistence_failed","publication_outcome_unknown",
  "managed_repository_authority_denied","invalid_managed_continuation","conversation_unavailable","managed_codex_result_required","managed_task_has_no_changes","managed_publication_write_permission_missing",
  "managed_publication_conflict","managed_publication_response_invalid","managed_publication_persistence_failed","managed_publication_failed",
  "github_pull_request_permission_denied","github_pull_request_not_found","github_pull_request_conflict","github_pull_request_rate_limited",
  "github_pull_request_temporarily_unavailable","github_pull_request_malformed_response"]).optional(),
 outcome:z.enum(["not_started","failed","completed","unconfirmed"]).optional(),
 schemaDigest:z.string().regex(/^[a-f0-9]{64}$/).optional(),
 transport:transport.optional(),execution:executionFailureEvidenceSchema.optional(),runner:runner.optional(),runnerRequest:runnerRequest.optional(),
}).strict();
export type WorkflowOperationDiagnostic=z.infer<typeof workflowOperationDiagnosticSchema>;
export type StepFailure={category:import("./workflow-adapter.ts").FailureCategory;safeMessage:string;retryable:boolean;diagnostic?:WorkflowOperationDiagnostic};

export const cancellationDiagnosticsSchema=z.array(z.object({
 stepId:z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),iteration:z.number().int().positive(),attempt:z.number().int().positive(),
 diagnostic:workflowOperationDiagnosticSchema,
}).strict()).max(8);
export type CancellationDiagnostic=z.infer<typeof cancellationDiagnosticsSchema>[number];

export function parseStoredOperationDiagnostics<T>(value:unknown,schema:{safeParse(value:unknown):{data?:T}}):T|undefined{
 if(typeof value!=="string"||value.length>32_768)return;
 try{return schema.safeParse(JSON.parse(value)).data}catch{return undefined}
}

export function workflowOperationForModel(diagnostic:WorkflowOperationDiagnostic|undefined){
 if(!diagnostic)return null;
 const {transport,runner,runnerRequest,...safe}=diagnostic;
 const {clientRequestId:_,requestId:__,...timing}=transport??{};
 const {incidentId:___,...runnerCause}=runner??{};
 const {incidentId:____,...runnerRequestCause}=runnerRequest??{};
 return {...safe,...(transport?{transport:timing}:{}),...(runner?{runner:runnerCause}:{}),...(runnerRequest?{runnerRequest:runnerRequestCause}:{})};
}
