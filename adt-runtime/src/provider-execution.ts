import { z } from "zod";
import { transportReasons } from "./transport-diagnostics.ts";

export const executionFailureCauseSchema = z.enum([
 ...transportReasons, "http_rejected", "unexpected_http_status", "response_body_unreadable", "response_json_invalid",
 "response_schema_invalid", "response_too_large", "invalid_tool_arguments", "tool_arguments_too_large",
 "mcp_endpoint_invalid", "mcp_destination_denied", "mcp_redirect_denied", "mcp_initialization_failed",
 "mcp_catalogue_invalid", "mcp_invocation_response_invalid", "mcp_dispatch_expired",
 "mcp_protocol_version_unsupported", "mcp_rpc_invalid_arguments", "mcp_rpc_method_unavailable", "mcp_rpc_rejected",
 "unexpected_model_failure", "unexpected_tool_failure", "unexpected_security_failure",
 "adrian_lease_contended", "adrian_client_missing", "adrian_call_identity_missing", "adrian_login_unverified",
 "adrian_policy_inactive", "adrian_policy_mode_unsupported", "adrian_invalid_verdict", "adrian_verdict_timeout",
 "adrian_event_publication_failed", "adrian_policy_denied", "adrian_sdk_failed", "adrian_verdict_missing", "adrian_session_disconnected",
 "managed_repository_authority_denied", "managed_publication_response_invalid", "managed_publication_persistence_failed",
 "managed_publication_failed", "invalid_managed_continuation", "conversation_unavailable", "managed_task_has_no_changes", "managed_publication_write_permission_missing", "publication_outcome_unknown",
 "repository_git_timeout", "repository_git_authorization_failed", "repository_git_network_failed", "repository_git_remote_rejected",
 "repository_manager_transport_failed", "repository_manager_timeout", "repository_manager_response_invalid", "repository_manager_authentication_rejected",
 "github_pull_request_permission_denied", "github_pull_request_not_found", "github_pull_request_conflict", "github_pull_request_rate_limited",
 "github_pull_request_temporarily_unavailable", "github_pull_request_malformed_response",
 "vault_read_failed", "vault_write_failed", "vault_binding_conflict", "vault_compensation_failed", "vault_secret_unavailable",
 "vault_encryption_version_unsupported", "vault_master_key_unavailable", "vault_master_key_invalid",
 "vault_encryption_failed", "vault_decryption_failed", "connection_revision_conflict", "connection_repository_mutation_uncertain",
 "postgres_connection_failed", "postgres_permission_denied", "postgres_query_failed", "postgres_transaction_failed", "postgres_timeout", "postgres_installation_invalid",
 "oauth_state_invalid", "oauth_binding_changed", "work_iq_refresh_token_missing", "work_iq_authorization_context_changed",
 "work_iq_credential_bundle_invalid", "work_iq_consent_denied", "work_iq_invalid_grant", "work_iq_invalid_client",
 "work_iq_consent_required", "work_iq_refresh_token_persistence_failed",
 "knowledge_repository_read_failed", "knowledge_index_head_changed", "knowledge_index_refresh_failed", "knowledge_index_query_failed",
 "knowledge_index_write_failed", "knowledge_index_recovery_failed", "embedding_configuration_invalid", "embedding_connection_unavailable",
 "embedding_request_failed", "query_rejected_by_secret_safety",
 "invalid_front_matter", "invalid_metadata", "invalid_body", "artifact_tree_truncated", "work_iq_content_policy_rejected",
 "provider_stream_incomplete", "provider_stream_rejected", "provider_stream_invalid_encoding",
 "repository_authorization_storage_failed",
]);
export type ExecutionFailureCause = z.infer<typeof executionFailureCauseSchema>;
export const executionFailureEvidenceSchema = z.object({
 cause: executionFailureCauseSchema,
 secondaryCause: executionFailureCauseSchema.optional(),
 upstreamStatus: z.number().int().min(100).max(599).optional(),
 component: z.enum(["adt_runtime","worker","codex_runner","repository_manager","github"]).optional(),
 operation: z.enum(["managed_publication","work_iq_conversation_create","work_iq_chat","execution_path_probe","provider_discovery","workflow_node_callback","workflow_checkpoint_callback","repository_definition_read","repository_definition_write","runtime_readiness","repository_authorization"]).optional(),
 upstreamCode: z.enum(["rate_limit_error","overloaded_error","api_error","authentication_error","permission_error","invalid_request_error"]).optional(),
 outcome: z.enum(["not_started","failed","unconfirmed","completed"]).optional(),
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
