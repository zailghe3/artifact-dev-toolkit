import { z } from "zod";
import { transportReasons } from "./transport-diagnostics.ts";

export const executionFailureCauseSchema = z.enum([
 ...transportReasons, "http_rejected", "unexpected_http_status", "response_body_unreadable", "response_json_invalid",
 "response_schema_invalid", "response_too_large", "invalid_tool_arguments", "tool_arguments_too_large",
 "mcp_endpoint_invalid", "mcp_destination_denied", "mcp_redirect_denied", "mcp_initialization_failed",
 "mcp_catalogue_invalid", "mcp_invocation_response_invalid", "mcp_dispatch_expired",
 "unexpected_model_failure", "unexpected_tool_failure", "unexpected_security_failure",
 "adrian_lease_contended", "adrian_client_missing", "adrian_call_identity_missing", "adrian_login_unverified",
 "adrian_policy_inactive", "adrian_policy_mode_unsupported", "adrian_invalid_verdict", "adrian_verdict_timeout",
 "adrian_event_publication_failed", "adrian_policy_denied", "adrian_sdk_failed",
]);
export type ExecutionFailureCause = z.infer<typeof executionFailureCauseSchema>;
export const executionFailureEvidenceSchema = z.object({
 cause: executionFailureCauseSchema,
 upstreamStatus: z.number().int().min(100).max(599).optional(),
}).strict();
export type ExecutionFailureEvidence = z.infer<typeof executionFailureEvidenceSchema>;

/** Safe failures shared by all provider executors. Never retain upstream errors. */
export type SafeFailure = {category:string;safeMessage:string;retryable:false;evidence?:ExecutionFailureEvidence};
export class RuntimeFailure extends Error implements SafeFailure {
 readonly retryable=false as const;
 readonly category:string;
 readonly safeMessage:string;
 readonly evidence?:ExecutionFailureEvidence;
 constructor(category:string,safeMessage:string,evidence?:ExecutionFailureEvidence){
  super(category);this.category=category;this.safeMessage=safeMessage;this.evidence=evidence;
 }
}
export const MAX_PROVIDER_OUTPUT_BYTES=262_144;
export function boundedProviderOutput(value:string){
 if(Buffer.byteLength(value,"utf8")>MAX_PROVIDER_OUTPUT_BYTES)throw new RuntimeFailure("output_too_large","Provider output exceeded the permitted size.");
 return value;
}
