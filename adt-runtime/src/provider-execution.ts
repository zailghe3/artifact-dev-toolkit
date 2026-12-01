import { z } from "zod";
import { transportReasons } from "./transport-diagnostics.ts";

export const postgresFailureCauseSchema = z.enum([
 "postgres_connection_failed", "postgres_permission_denied", "postgres_query_failed", "postgres_transaction_failed", "postgres_timeout",
]);
export type PostgresFailureCause = z.infer<typeof postgresFailureCauseSchema>;
// The Runtime HTTP server and application can load PostgreSQL code in different bundles.
export const postgresOperationFailure = Symbol.for("adt.postgres-operation-failure");
export function recordedPostgresFailureCause(error: unknown): PostgresFailureCause | undefined {
 if (error instanceof Error && postgresOperationFailure in error && error[postgresOperationFailure] === true && "code" in error)
  return postgresFailureCauseSchema.safeParse(error.code).data;
}

export async function reconcilePostgresWrite<T>(primary: unknown, read: () => Promise<T>): Promise<T> {
 try { return await read(); }
 catch (failure) {
  const cause = recordedPostgresFailureCause(primary);
  const secondary = recordedPostgresFailureCause(failure);
  if (!cause) throw secondary ? failure : primary;
  throw Object.assign(new Error(cause), {
   code: cause,
   [postgresOperationFailure]: true,
   executionEvidence: {
    component: "adt_runtime",
    cause,
    outcome: "unconfirmed",
    secondaryCause: secondary ?? "workflow_reconciliation_read_failed",
   } satisfies ExecutionFailureEvidence,
  });
 }
}

export const repositoryBrokerCauseSchema = z.enum([
  "broker_authentication_rejected", "broker_authority_denied", "broker_request_invalid", "broker_replay_rejected",
  "broker_replay_storage_unavailable", "broker_claim_unverified", "broker_dispatch_failed", "github_app_configuration_invalid",
  "github_installation_missing", "github_credential_rejected", "github_authentication_rejected",
  "github_rate_limited", "github_timeout", "github_unavailable", "github_response_invalid",
  "github_dns_failure", "github_tls_failure", "github_connection_refused", "github_connection_lost",
  "github_response_json_invalid", "github_response_schema_invalid", "github_response_body_unreadable", "github_response_too_large",
]);

export const executionFailureCauseSchema = z.enum([
 ...transportReasons, "http_rejected", "unexpected_http_status", "response_body_unreadable", "response_json_invalid",
 "response_schema_invalid", "response_too_large", "invalid_tool_arguments", "tool_arguments_too_large",
 "checkpoint_authority_invalid", "checkpoint_state_invalid", "checkpoint_state_conflicting", "checkpoint_operation_invalid",
 "checkpoint_operation_too_large", "checkpoint_processing_failed", "graph_node_authority_invalid", "graph_node_processing_failed",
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
 "repository_inspection_failed", "repository_state_read_failed", "repository_state_invalid",
 "filesystem_permission_denied", "filesystem_missing", "filesystem_not_directory", "filesystem_full", "filesystem_read_only",
 "repository_manager_transport_failed", "repository_manager_timeout", "repository_manager_response_invalid", "repository_manager_authentication_rejected",
 "github_pull_request_permission_denied", "github_pull_request_not_found", "github_pull_request_conflict", "github_pull_request_rate_limited",
 "github_pull_request_temporarily_unavailable", "github_pull_request_malformed_response",
 "vault_read_failed", "vault_write_failed", "vault_binding_conflict", "vault_compensation_failed", "vault_secret_unavailable",
 "vault_secret_id_invalid", "vault_secret_exists", "vault_binding_scope_invalid", "vault_binding_target_invalid",
 "vault_encryption_version_unsupported", "vault_master_key_unavailable", "vault_master_key_invalid",
 "vault_encryption_failed", "vault_decryption_failed", "connection_exists", "connection_revision_conflict", "connection_repository_mutation_uncertain",
 ...postgresFailureCauseSchema.options, "postgres_installation_invalid",
 "oauth_state_invalid", "oauth_binding_changed", "work_iq_refresh_token_missing", "work_iq_authorization_context_changed",
 "work_iq_credential_bundle_invalid", "work_iq_consent_denied", "work_iq_invalid_grant", "work_iq_invalid_client",
 "work_iq_consent_required", "work_iq_refresh_token_persistence_failed",
 "knowledge_repository_read_failed", "knowledge_publish_failed", "knowledge_publication_persistence_failed",
 "knowledge_revision_conflict", "knowledge_secret_rejected",
 "proposal_publication_failed", "proposal_publication_persistence_failed", "proposal_revision_conflict",
 "proposal_validation_rejected", "proposal_verification_evidence_unverified",
 "proposal_evidence_unavailable",
 "security_profile_definition_delete_failed",
 "knowledge_index_head_changed", "knowledge_index_refresh_failed", "knowledge_index_query_failed",
 "knowledge_index_write_failed", "knowledge_index_recovery_failed", "embedding_configuration_invalid", "embedding_connection_unavailable",
 "knowledge_library_limit",
 "embedding_request_failed", "query_rejected_by_secret_safety",
 "invalid_front_matter", "invalid_metadata", "invalid_body", "artifact_tree_truncated", "work_iq_content_policy_rejected",
 "provider_stream_incomplete", "provider_stream_rejected", "provider_stream_invalid_encoding",
 "provider_output_missing", "provider_execution_failed", "provider_execution_incomplete", "provider_execution_cancelled",
 "provider_turn_limit", "provider_refusal", "provider_configuration_invalid",
 "workflow_reconciliation_read_failed",
 "repository_authorization_storage_failed", "repository_authorization_token_unreadable",
 "catalogue_generation_read_failed", "catalogue_generation_invalid", "catalogue_pointer_read_failed", "catalogue_chunk_read_failed",
 "catalogue_snapshot_invalid", "catalogue_chunk_write_failed", "catalogue_pointer_write_failed", "catalogue_generation_changed",
 "catalogue_revision_changed", "catalogue_revision_verification_failed",
 "catalogue_cleanup_generation_write_failed", "catalogue_cleanup_pointer_delete_failed",
 ...repositoryBrokerCauseSchema.options, "request_timeout", "request_aborted", "request_signing_failed", "transport_unknown",
 "runtime_url_missing", "runtime_authentication_missing", "runtime_url_invalid", "runtime_authentication_invalid",
 "unexpected_redirect", "unexpected_html", "protocol_incompatible", "response_fields_inconsistent",
]);
export type ExecutionFailureCause = z.infer<typeof executionFailureCauseSchema>;
export const checkpointGatewayOperationSchema = z.enum(["get", "list", "put", "putWrites", "deleteThread"]);
export type CheckpointGatewayOperation = z.infer<typeof checkpointGatewayOperationSchema>;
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
