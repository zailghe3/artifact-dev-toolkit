import { browserOllamaBinding } from "./ollama-browser-contract.ts";
import { SKILL_EXECUTION_VERSION, skillInitialPolicyMessages } from "./skill-contract.ts";
import { EVALUATOR_VERSION } from "./workflow-condition.ts";
import { fileSelections } from "./file-contract.ts";
import { executionFailureEvidenceSchema, repositoryBrokerCauseSchema } from "./provider-execution.ts";
import { implementationRequestSchema, proposalOperationSchema, verificationAdmissionSchema } from "./advisor-proposal-contract.ts";
import { z } from "zod";
import { toolPermission, toolPermissionEditSchema, githubUserIdSchema } from "./tool-permissions-contract.ts";
import { knowledgeQuerySchema, knowledgeSettingsInputSchema } from "./knowledge-search-contract.ts";
import { conversationCursorSchema, conversationFiltersSchema, conversationForkSchema, conversationIdSchema,
  conversationPreferencesSchema, conversationSubmissionSchema, conversationTargetSchema,
  conversationTitleSchema, workflowActionIdSchema } from "./conversation-contract.ts";
import { interactionIdSchema, interactionResponseSchema, WORKFLOW_INTERACTION_VERSION } from "./workflow-interaction-contract.ts";
import { writingChangeSchema, writingIdSchema, writingProposalSchema, writingRevisionSchema } from "./writing-contract.ts";
import { notificationCursorSchema, notificationUpdateSchema } from "./execution-notification-contract.ts";
import { historicalGitReferencesSchema, resolvedGitReferencesSchema } from "./conversation-reference-contract.ts";

export const RUNTIME_CONTROL_PATH = "/v1/management/control";
export const RUNTIME_REPOSITORY_BROKER_PATH = "/api/runtime-repository-credential";
export const RUNTIME_CONTROL_BYTES = 16 * 1024 * 1024;
export const RUNTIME_MANAGEMENT_DIAGNOSTIC_SCHEMA = "adt.runtime-management.v1";
export const RUNTIME_MANAGEMENT_DIAGNOSTIC_TIMEOUT_MS = 25_000;
export const runActivityCursorSchema = z.object({ at: z.iso.datetime(), id: z.string().min(1).max(180) }).strict();
export const runContentCursorSchema = z.object({ sequence: z.number().int().positive(), id: z.string().min(1).max(180) }).strict();
export const managementStageSchema = z.enum(["configuration", "transport", "response", "authentication",
  "protocol", "validation", "management", "nonce", "dispatch", "storage", "complete"]);
export const managementResultSchema = z.enum(["ok", "not_configured", "unreachable", "malformed_response",
  "authentication_failed", "protocol_incompatible", "request_rejected", "management_unavailable",
  "nonce_persistence_unavailable", "storage_query_unavailable", "storage_data_invalid", "operation_rejected"]);
export { repositoryBrokerCauseSchema };
export const managementFailureCauseSchema = z.enum([
  "runtime_url_missing", "runtime_authentication_missing", "runtime_url_invalid", "runtime_authentication_invalid",
  "request_signing_failed", "request_timeout", "request_aborted", "dns_failure", "connection_refused", "tls_failure",
  "network_connection_lost", "cross_request_io", "invalid_request_context", "platform_subrequest_limit", "transport_unknown",
  "unexpected_redirect", "unexpected_html", "response_too_large", "response_body_unreadable", "response_json_invalid",
  "response_schema_invalid", "response_correlation_mismatch", "response_fields_inconsistent", "response_evidence_invalid",
  "workflow_history_invalid", "request_invalid", "request_json_invalid", "request_schema_invalid", "replay_rejected",
  "postgres_connection_failed", "postgres_permission_denied", "postgres_query_failed", "postgres_transaction_failed", "postgres_timeout",
  "unexpected_dispatch_failure", "protocol_incompatible", ...repositoryBrokerCauseSchema.options,
]);
export type ManagementFailureCause = z.infer<typeof managementFailureCauseSchema>;
const repositoryBrokerFailure = Symbol.for("adt.repository-broker-failure");
export class RepositoryBrokerError extends Error {
  readonly [repositoryBrokerFailure] = true;
  readonly code: "permission_denied" | "github_broker_unavailable" | "runtime_not_configured" | "protocol_incompatible";
  readonly causeCode: ManagementFailureCause;
  readonly requestId: string;
  readonly httpStatus?: number;

  constructor(code: RepositoryBrokerError["code"], causeCode: ManagementFailureCause, requestId: string, httpStatus?: number) {
    super(code);
    this.code = code;
    this.causeCode = causeCode;
    this.requestId = requestId;
    this.httpStatus = httpStatus;
  }
}
export function isRepositoryBrokerError(error: unknown): error is RepositoryBrokerError {
  return error instanceof Error && repositoryBrokerFailure in error && error[repositoryBrokerFailure] === true;
}
export const managementEvidenceSchema = z.object({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  stage: managementStageSchema,
  result: managementResultSchema,
  authenticated: z.boolean().nullable(),
  protocolCompatible: z.boolean().nullable(),
  noncePersisted: z.boolean().nullable(),
  accepted: z.boolean().nullable(),
  dispatched: z.boolean().nullable(),
}).strict();
export const managementObservationSchema = managementEvidenceSchema.extend({
  httpStatus: z.number().int().min(100).max(599).optional(),
  elapsedMs: z.number().int().nonnegative(),
  cause: managementFailureCauseSchema.optional(),
  execution: executionFailureEvidenceSchema.optional(),
}).strict();
export const dependencyObservationSchema = z.object({
  status: z.enum(["available", "unavailable", "not_verified"]),
  elapsedMs: z.number().int().nonnegative().optional(),
  result: z.enum(["storage_query_unavailable", "storage_data_invalid"]).optional(),
  cause: managementFailureCauseSchema.optional(),
}).strict();
export const managementDependenciesSchema = z.object({
  postgres: dependencyObservationSchema,
  checkpoints: dependencyObservationSchema,
  workflow: dependencyObservationSchema,
  broker: dependencyObservationSchema,
}).strict();
export const runtimeManagementDiagnosticSchema = z.object({
  schema: z.literal(RUNTIME_MANAGEMENT_DIAGNOSTIC_SCHEMA),
  management: managementObservationSchema,
  workflowHistory: managementObservationSchema.optional(),
  dependencies: managementDependenciesSchema,
}).strict();
export type ManagementEvidence = z.infer<typeof managementEvidenceSchema>;
export type ManagementObservation = z.infer<typeof managementObservationSchema>;
export type ManagementDependencies = z.infer<typeof managementDependenciesSchema>;
export type RuntimeManagementDiagnostic = z.infer<typeof runtimeManagementDiagnosticSchema>;

// These statuses and messages describe operation failures. A dependency's
// authentication failure does not establish the browser user's permissions.
const runtimeControlOperationErrors = {
  permission_migration_invalid: { status: 503, error: "A Runtime legacy role list contains an invalid GitHub username. Correct the list and retry." },
  permission_migration_identity_unknown: { status: 503, error: "GitHub could not find an account in the Runtime legacy role lists. Verify the usernames, correct the lists, and retry." },
  permission_migration_unavailable: { status: 503, error: "GitHub identity verification is temporarily unavailable. Retry loading repository permissions to resume the import." },
  permission_migration_scope_required: { status: 503, error: "Configure a Runtime recovery administrator for this repository before importing legacy roles." },
  permission_recovery_configuration_invalid: { status: 503, error: "Set the Runtime recovery administrators to a comma-separated list of numeric repository and GitHub user ID pairs in the format repositoryId:githubUserId." },
  permission_identity_unknown: { status: 422, error: "GitHub could not verify that user identity. Check the username and retry." },
  permission_identity_unavailable: { status: 503, error: "GitHub identity verification is temporarily unavailable. Retry the permission change." },
  conversation_runtime_unavailable: { status: 503, error: "Conversation operations are unavailable. Verify that ADT Runtime supports Conversations." },
  conversation_not_found: { status: 404, error: "Conversation not found." },
  conversation_target_fixed: { status: 409, error: "A conversation keeps its original Agent or Workflow." },
  conversation_head_changed: { status: 409, error: "The conversation changed. Refresh the timeline before sending." },
  conversation_turn_active: { status: 409, error: "Wait for the current turn to finish before sending another message." },
  conversation_summary_pending: { status: 409, error: "Earlier context is being prepared. Retry this submission in a moment." },
  file_context_acknowledgement_required: { status: 422, error: "Review the document coverage and confirm the shortened content, or choose excerpts." },
  file_document_context_limit: { status: 422, error: "The selected document excerpts exceed the shared input budget. Shorten the excerpts or remove attachments." },
  file_excerpt_invalid: { status: 422, error: "A document excerpt is unavailable. Select a passage from the current extraction." },
  file_turn_limit: { status: 422, error: "Use up to eight files and 50 MiB per execution." },
  file_image_limit: { status: 422, error: "Images can be up to 4 MiB each and 12 MiB in total." },
  file_image_target_unsupported: { status: 422, error: "A selected Agent or model cannot receive native images." },
  file_original_mode_invalid: { status: 422, error: "Choose either the original file or a document passage. Check that the original filename is supported." },
  file_original_target_unsupported: { status: 422, error: "Original files require a Codex Agent or an authorised Codex specialist for each attachment recipient." },
  file_original_limit: { status: 422, error: "Codex original-file attachments must fit within the 12 MiB resource transfer budget." },
  codex_integration_unavailable: { status: 503, error: "This Run requires a compatible ADT Runtime and split Codex Runner." },
  file_target_unsupported: { status: 422, error: "The execution target has no compatible Agent configured to receive attached files." },
  file_content_unsupported: { status: 422, error: "A selected file has no usable extracted text or supported image format." },
  file_selection_unavailable: { status: 422, error: "A selected file version is unavailable or no longer authorised." },
  conversation_reference_unavailable: { status: 422, error: "A selected exchange, resource or passage is unavailable." },
  conversation_historical_reference_unavailable: { status: 422, error: "A reference from the original turn is unavailable or you no longer have access. Edit the message to remove or replace that reference." },
  conversation_selection_limit: { status: 422, error: "Select up to eight references and eight exact exchanges in total." },
  conversation_context_too_large: { status: 422, error: "The selected exact exchanges exceed the context budget. Select fewer turns or paste the needed excerpt." },
  conversation_retry_superseded: { status: 409, error: "Only the latest conversation turn can be retried." },
  conversation_branch_unavailable: { status: 409, error: "The selected exchange is unavailable for this operation." },
  skill_configuration: { status: 422, error: "The Skill selection conflicts with the effective grants for this Agent block." },
  skill_initial_tool_disabled: { status: 422, error: skillInitialPolicyMessages.skill_initial_tool_disabled },
  skill_initial_review_required: { status: 422, error: skillInitialPolicyMessages.skill_initial_review_required },
  skill_unsupported: { status: 422, error: "This connection or execution contract does not support native Skills." },
  skill_runtime_unavailable: { status: 503, error: "Update ADT Runtime before launching an execution that uses Skills." },
  skill_missing: { status: 422, error: "A referenced Skill no longer exists." },
  skill_changed: { status: 409, error: "A referenced Skill revision changed. Review the package and update the Agent grant." },
  skill_invalid: { status: 422, error: "The Skill package has invalid or unsupported content." },
  skill_unavailable: { status: 503, error: "The Skill repository is unavailable." },
  skill_conflict: { status: 409, error: "The Skill or repository changed. Refresh before saving." },
  skill_mutation_uncertain: { status: 503, error: "GitHub may have saved the change. Refresh the library and verify the package before trying again." },
  skill_mode_publish_denied: { status: 403, error: "GitHub denied the package update. Check whether the installation and branch rules permit publishing a commit that preserves executable modes." },
  skill_read_denied: { status: 403, error: "The repository denied the requested Skill access." },
  conversation_settings_unsupported: { status: 422, error: "One or more requested execution settings are unavailable for the selected node." },
  unsupported_model_option: { status: 422, error: "The selected model does not support one of the requested execution options." },
  provider_api_unsupported: { status: 422, error: "The selected model does not support this provider execution path." },
  tool_proposals_unsupported: { status: 422, error: "The selected model cannot use the tools configured for this node." },
  conversation_branch_limit: { status: 422, error: "This conversation has reached its branching depth limit." },
  writing_block_not_found: { status: 404, error: "This writing block or revision is unavailable." },
  writing_revision_conflict: { status: 409, error: "The draft has changed. Open the latest revision before saving or accepting." },
  writing_proposal_unavailable: { status: 422, error: "The proposed revision is unavailable. Check the Run and the draft revision." },
  advisor_selection_changed: { status: 409, error: "The Advisor Workflow changed. Refresh Advisor to start with the current selection." },
  advisor_workflow_missing: { status: 404, error: "The selected Advisor Workflow is missing. Choose an existing Workflow in Settings." },
  workflow_policy_commissioning_required: { status: 422, error: "Before running this Advisor Workflow, save an explicit Execution policy in its Workflow editor. Choose Read-only to retain its previous protections." },
  execution_read_only_required: { status: 422, error: "Read-only execution permits native ADT reads and blocks without external side effects." },
  execution_read_only_provider: { status: 422, error: "Read-only execution requires a compatible model connection and disallows Codex continuation." },
  workflow_action_not_found: { status: 404, error: "This response action is unavailable." },
  workflow_condition_runtime_unavailable: { status: 503, error: "Update ADT Runtime to use Condition v2, structured Agent output or Select Output." },
  workflow_interaction_runtime_unavailable: { status: 503, error: "Update ADT Runtime to run Workflows with human interactions or Display Output." },
  interaction_not_found: { status: 404, error: "This interaction is unavailable for this Run." },
  interaction_not_pending: { status: 409, error: "This Run is no longer waiting for that response." },
  interaction_response_invalid: { status: 422, error: "Check the selected option and required fields." },
  interaction_response_conflict: { status: 409, error: "A response has already been accepted for this request." },
  interaction_output_too_large: { status: 422, error: "The combined response and reviewed text are too long. Shorten your response or feedback." },
  workflow_display_not_found: { status: 404, error: "This displayed output is unavailable for this Run." },
  vault_decryption_failed: { status: 503, error: "The credential could not be decrypted. Verify Runtime key material or recover the credential." },
  vault_master_key_unavailable: { status: 503, error: "The Runtime credential encryption key is unavailable." },
  vault_master_key_invalid: { status: 503, error: "The Runtime credential encryption key is invalid." },
  vault_secret_id_invalid: { status: 400, error: "The credential reference is invalid." },
  provider_configuration_invalid: { status: 422, error: "The provider configuration is invalid." },
  ollama_browser_required: { status: 422, error: "Connect local Ollama in this tab before launching this Run." },
  ollama_browser_model_unavailable: { status: 422, error: "The connected tab does not have the selected Ollama model. Load it in Ollama and reconnect." },
  ollama_browser_relay_unavailable: { status: 503, error: "The local Ollama relay is unavailable or incompatible. Verify the Worker and Runtime versions." },
  ollama_browser_runtime_unavailable: { status: 503, error: "Update ADT Runtime to use Browser Ollama." },
  ollama_configuration_invalid: { status: 422, error: "Ollama base URL or authentication mode is invalid." },
  definition_repository_unavailable: { status: 503, error: "The definition repository is temporarily unavailable." },
  invalid_managed_continuation: { status: 409, error: "The prior managed publication is unavailable for continuation." },
  conversation_unavailable: { status: 409, error: "The selected Codex conversation is no longer available." },
  github_pull_request_permission_denied: { status: 502, error: "GitHub denied the pull request operation." },
  github_pull_request_not_found: { status: 404, error: "The GitHub pull request was not found." },
  github_pull_request_conflict: { status: 409, error: "The GitHub pull request operation conflicted with current state." },
  github_pull_request_rate_limited: { status: 429, error: "GitHub rate limited the pull request operation." },
  github_pull_request_temporarily_unavailable: { status: 503, error: "The GitHub pull request service is temporarily unavailable." },
  github_pull_request_malformed_response: { status: 502, error: "GitHub returned an invalid pull request response." },
  configuration_missing: { status: 503, error: "Codex Runner is not configured." },
  runner_unavailable: { status: 503, error: "Codex Runner is temporarily unavailable." },
  access_denied: { status: 502, error: "The request to Codex Runner was denied." },
  runner_unauthorized: { status: 502, error: "Codex Runner rejected service authentication." },
  runner_update_required: { status: 409, error: "Codex Runner requires an update." },
  invalid_response: { status: 502, error: "Codex Runner returned an invalid response." },
  operation_unavailable: { status: 409, error: "This operation is unavailable on Codex Runner." },
  request_too_large: { status: 413, error: "The request exceeds the service limit." },
  not_found: { status: 404, error: "The requested resource was not found." },
  managed_environment_unavailable: { status: 409, error: "The managed Codex environment is unavailable." },
  managed_task_not_found: { status: 404, error: "The managed Codex task was not found." },
  managed_repository_identity_mismatch: { status: 409, error: "The managed repository identity has changed." },
  repository_state_invalid: { status: 409, error: "The managed repository state is invalid." },
  workspace_outside_root: { status: 400, error: "The managed workspace is outside the configured root." },
  repository_operation_failed: { status: 409, error: "The managed repository operation failed." },
  repository_operation_timeout: { status: 503, error: "The managed repository operation timed out." },
  repository_manager_unavailable: { status: 503, error: "The managed repository service is temporarily unavailable." },
  repository_manager_invalid_response: { status: 502, error: "The managed repository service returned an invalid response." },
  repository_publish_result_unknown: { status: 503, error: "The managed repository publication outcome is unknown." },
  agent_team_runtime_unavailable: { status: 503, error: "The installed Runtime does not support Agent teams." },
  agent_team_snapshot_invalid: { status: 422, error: "The frozen Agent team is invalid." },
  agent_team_expansion: { status: 422, error: "Execution settings may only narrow the authorised team." },
  agent_team_cycle: { status: 422, error: "The authorised team contains a cycle." },
  reconciliation_not_pending: { status: 409, error: "This invocation has no pending reconciliation." },
  reconciliation_conflict: { status: 409, error: "The reconciliation decision conflicts with recorded invocation state." },
  reconciliation_evidence_required: { status: 409, error: "Reconciliation requires evidence of the chosen outcome." },
} as const;
type RuntimeControlOperationError = keyof typeof runtimeControlOperationErrors;

export function runtimeControlOperationErrorResponse(code: string) {
  return Object.hasOwn(runtimeControlOperationErrors, code)
    ? runtimeControlOperationErrors[code as RuntimeControlOperationError]
    : undefined;
}

// Application errors that are part of the management protocol. Other failures
// are classified at the boundary, without sending upstream exception messages.
export const runtimeControlErrorCodeSchema = z.enum([
  "runtime_unavailable", "runtime_authentication_failed", "protocol_incompatible", "invalid_request",
  "codex_delivery_not_recoverable", "permission_denied", "knowledge_settings_conflict", "embedding_settings_invalid", "run_not_found", "github_broker_unavailable", "legacy_run_read_only",
  "invalid_run_snapshot", "invalid_retry", "invalid_cancellation", "invalid_launch_state", "invalid_step_claim",
  "invalid_attempt_state", "invalid_run_state", "invalid_graph_activation", "invalid_conversation_source",
  "workflow_generation_conflict", "workflow_idempotency_conflict", "workflow_instance_conflict",
  "run_conflict", "run_not_active", "attempt_not_found", "completion_conflict", "cancellation_result_conflict",
  "approval_invalid", "approval_missing", "approval_wrong_run", "approval_not_pending", "approval_conflict",
  "approval_stale", "approval_consume_conflict", "reconciliation_conflict", "reconciliation_evidence_required",
  "reconciliation_not_pending", "security_evidence_invalid", "managed_codex_result_required",
  "managed_publication_conflict", "managed_publication_failed", "managed_publication_write_permission_missing", "managed_task_has_no_changes",
  "invalid_managed_pr_association", "invalid_managed_continuation", "provider_publish_ambiguous", "conversation_source_incompatible",
  "provider_unavailable", "provider_timeout", "provider_rejected", "provider_request_rejected",
  "authentication_failed", "rate_limited", "credential_required", "malformed_response", "output_too_large",
  "unsupported_adapter", "model_discovery_unsupported", "model_validation_unsupported", "model_required",
  "model_unavailable", "configuration_invalid", "connection_unavailable", "connection_revision_conflict",
  "connection_configuration_immutable", "connection_type_change_incompatible", "credential_source_invalid",
  "authentication_lifecycle_unsupported", "delegated_account_disconnect_required", "oauth_binding_changed",
  "oauth_state_invalid", "advisor_read_only_required", "advisor_provider_incompatible",
  "vault_secret_exists", "vault_secret_unavailable", "vault_credential_empty", "vault_credential_too_large",
  "vault_persistence_failed", "vault_encryption_version_unsupported", "vault_master_key_unavailable", "vault_master_key_invalid",
  "vault_encryption_failed", "vault_decryption_failed", "mcp_policy_unverified", "mcp_policy_conflict", "mcp_policy_tool_unavailable",
  "knowledge_conflict", "knowledge_invalid", "knowledge_library_limit", "knowledge_proposal_not_found",
  "knowledge_publish_uncertain", "knowledge_review_required", "knowledge_secret_rejected", "knowledge_too_large",
  "knowledge_unavailable", "proposal_not_found", "proposal_conflict", "proposal_invalid", "advisor_runtime_unavailable",
  "proposal_continuation_unavailable", "proposal_verifier_incompatible", "proposal_verification_invalid",
  ...Object.keys(runtimeControlOperationErrors) as RuntimeControlOperationError[],
]);
const repositoryId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repoName = z.string().regex(/^[A-Za-z0-9_.-]{1,100}$/);

export const repositoryContextSchema = z.object({
  repositoryId,
  installationId: repositoryId,
  owner: repoName,
  repository: repoName,
  branch: z.string().min(1).max(255),
  root: z.string().min(1).max(255),
}).strict();

export const managedContextSchema = z.object({
  repositoryId,
  installationId: repositoryId,
  owner: repoName,
  repository: repoName,
  baseBranch: z.string().min(1).max(255),
  environmentKey: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  managed: z.literal(true),
}).strict();

export const repositoryBrokerRequestSchema = z.discriminatedUnion("purpose", [
  z.object({ purpose: z.literal("artifacts"), context: repositoryContextSchema }).strict(),
  z.object({
    purpose: z.literal("publication"), scope: repositoryContextSchema, context: managedContextSchema,
    capability: z.enum(["write", "pull_requests"]), runId: z.string().uuid(),
    authority: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  }).strict(),
]);

export const toolDecisionSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("approval"), approvalId: z.string().uuid(), decisionId: z.string().uuid(),
    decision: z.enum(["approved", "rejected"]), sensitiveDisclosureAcknowledged: z.literal(true).optional(),
  }).strict(),
  z.object({
    action: z.literal("reconcile"), invocationId: z.string().regex(/^[a-f0-9]{64}$/), admissionId: z.string().uuid(),
    decisionId: z.string().uuid(), decision: z.enum(["success", "not_executed", "unresolved", "terminate"]),
    basis: z.string().trim().min(1).max(4_000), result: z.string().max(128_000).optional(),
  }).strict(),
]);

export const vaultOperations = [
  "create", "hasCredential", "replace", "delete", "recover",
  "currentMcpServerCredentialBinding", "ensureMcpServerCredentialBinding", "rotateMcpServerCredential",
  "replaceMcpServerCredentialBinding", "restoreMcpServerCredentialBinding",
  "revokeMcpServerCredentialBinding", "createSecurityProfileCredentialBinding", "recoverSecurityProfileCredentialBinding",
  "rotateSecurityProfileCredential", "replaceSecurityProfileCredentialBinding", "currentSecurityProfileCredentialBinding",
  "revokeSecurityProfileCredentialBinding",
] as const;

const runId = z.string().uuid();
const actor = z.string().min(1).max(64).regex(/^[a-zA-Z0-9-]+$/);
const publicationInput = z.object({
  runId, stepId: z.string().min(1).max(128), title: z.string().trim().min(1).max(256),
  body: z.string().max(65_536), draft: z.boolean(),
});
export const policyOperations = ["head","attestation","verify","verifyFrozen","begin","publish","settle","inspect"] as const;
export const workIqOperations = ["begin","lookup","discard","complete","checkConfiguration","updateClientSecret","disconnect"] as const;
export const knowledgeOperations = ["get","list","save","review","claim","finish","discard"] as const;

export const runnerOperations = ["capabilities","managedRepository","environments","workspaceDiagnostics","sandboxDiagnostics",
 "models","authStatus","authEnvironmentDiagnostics","sqliteStorage","createSqliteBackup","restoreSqliteBackup","testCodex",
 "jobs","controlStatus","emergencyStop","resume","startDeviceAuth","logout"] as const;

const providerKey = z.string().min(1).max(120);
const providerSecretRef = z.string().regex(/^sec_[A-Za-z0-9_-]{43}$/);
const suppliedCredential = z.string().min(1).max(8192);

export const providerConnectionSnapshotSchema = z.object({
  key: providerKey, name: z.string().min(1).max(120), adapter: providerKey,
  endpoint: z.string().max(2048).optional(), defaultModel: providerKey.optional(),
  providerConfiguration: z.record(z.string(), z.string().max(2048)).optional(),
  authorizationContextId: providerKey.optional(), enabled: z.boolean(), configured: z.boolean().optional(),
  management: z.literal("git"), credentialSource: z.literal("adt-vault").optional(),
  credentialSecretRef: providerSecretRef.optional(), repositoryRevision: providerKey,
  capabilities: z.object({ asynchronous: z.boolean(), cancellation: z.boolean(),
    agentTools: z.boolean().optional(), runtimeSecurity: z.boolean().optional(), embeddings: z.boolean().optional() }).strict(),
}).strict();

const modelInput = z.object({
  connectionType: providerKey,
  configuration: z.unknown().optional(),
  credentials: z.discriminatedUnion("source", [
    z.object({ source: z.literal("input"), credential: suppliedCredential.optional() }).strict(),
    z.object({ source: z.literal("saved"), connection: providerConnectionSnapshotSchema }).strict(),
  ]),
});

export const providerManagementSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("describe"), connections: providerConnectionSnapshotSchema.array().max(25) }).strict(),
  z.object({ action: z.literal("snapshot"), connection: providerConnectionSnapshotSchema }).strict(),
  z.object({ action: z.literal("test"), connection: providerConnectionSnapshotSchema }).strict(),
  modelInput.extend({ action: z.literal("models") }).strict(),
  modelInput.extend({ action: z.literal("validate"), model: providerKey.optional() }).strict(),
]);

export type ProviderManagementRequest = z.infer<typeof providerManagementSchema>;
export const providerReadinessSchema = z.object({
  enabled: z.boolean(), configured: z.boolean().optional(),
  authorizationContextId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
  readinessCause: z.enum(["credential_missing", "credential_unavailable", "account_disconnected", "provider_rejected",
    "provider_unavailable", "provider_model_unavailable", "configuration_invalid", "runtime_unavailable", "response_invalid",
    "verification_failed"]).optional(),
  readinessEvidence: executionFailureEvidenceSchema.optional(),
});
export type ProviderReadiness = z.infer<typeof providerReadinessSchema>;
export type ProviderReadinessCause = NonNullable<ProviderReadiness["readinessCause"]>;

export const codexDeliveryRecoverySchema=z.object({
  nodeId:z.string().min(1).max(128),
  iteration:z.number().int().positive().max(2147483647),
  attempt:z.number().int().positive().max(2147483647),
}).strict();

export const runtimeControlSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("runs.health"), repositoryId, scope: repositoryContextSchema }).strict(),
  z.object({ operation: z.literal("runs.diagnose"), repositoryId, scope: repositoryContextSchema,
    includeFailureCauses: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("runs.list"), repositoryId, limit: z.number().int().min(1).max(100), pendingCleanupActorId: githubUserIdSchema.optional() }).strict(),
  z.object({ operation: z.literal("runs.detail"), repositoryId, runId }).strict(),
  z.object({ operation: z.literal("runs.find"), repositoryId, key: z.string().min(1).max(128) }).strict(),
  z.object({ operation: z.literal("runs.launch"), repositoryId, browserOllamaVersion: z.literal(1).optional(), snapshot: z.record(z.string(), z.unknown()), implementation: implementationRequestSchema.optional(), advisorVersion: z.literal(1).optional(),
    verification: verificationAdmissionSchema.optional(),
    conversation: conversationSubmissionSchema.optional(),
    advisorShortcut: z.literal(true).optional(),
    files: fileSelections.optional(),
    fileContextAcknowledged: z.literal(true).optional(),
    gitReferences: resolvedGitReferencesSchema.optional(),
    historicalGitReferences: historicalGitReferencesSchema.optional(),
    initiatorId: repositoryId.optional(),
    writing: z.object({ id: writingIdSchema, proposal: writingProposalSchema }).strict().optional(),
    interactionVersion: z.literal(WORKFLOW_INTERACTION_VERSION).optional(),skillVersion:z.literal(SKILL_EXECUTION_VERSION).optional(),codexIntegrationVersion:z.literal(1).optional(),teamVersion:z.literal(1).optional(),conditionVersion:z.literal(EVALUATOR_VERSION).optional(),
    publicationAuthorities: z.record(z.string(), z.string().regex(/^[A-Za-z0-9_-]{43}$/)).optional() }).strict(),
  z.object({ operation: z.literal("conversations.prepare"), repositoryId, scope: repositoryContextSchema,
    submission: conversationSubmissionSchema, advisorShortcut: z.literal(true).optional(), historicalContext: z.literal(true).optional() }).strict(),
  z.object({ operation: z.literal("conversations.list"), repositoryId, scope: repositoryContextSchema,
    query: z.string().max(120), target: conversationTargetSchema.optional(), before: conversationCursorSchema.optional(),
    actorId: repositoryId.optional(), filters: conversationFiltersSchema.optional() }).strict(),
  z.object({ operation: z.literal("conversations.detail"), repositoryId, scope: repositoryContextSchema,
    id: conversationIdSchema, before: z.number().int().positive().max(2_147_483_647).optional(),
    actorId: repositoryId.optional(), focus: conversationIdSchema.optional(), section: z.string().max(256).optional() }).strict(),
  z.object({ operation: z.literal("conversations.rename"), repositoryId, scope: repositoryContextSchema,
    id: conversationIdSchema, title: conversationTitleSchema, actorId: repositoryId.optional() }).strict(),
  z.object({ operation: z.literal("conversations.organise"), repositoryId, scope: repositoryContextSchema, actorId: repositoryId,
    id: conversationIdSchema, preferences: conversationPreferencesSchema.partial() }).strict(),
  z.object({ operation: z.literal("conversations.delete"), repositoryId, scope: repositoryContextSchema, actorId: repositoryId,
    id: conversationIdSchema }).strict(),
  z.object({ operation: z.literal("conversations.branch"), repositoryId, scope: repositoryContextSchema, actorId: repositoryId,
    id: conversationIdSchema, fork: conversationForkSchema.extend({ mode: z.literal("branch") }) }).strict(),
  z.object({ operation: z.literal("conversations.references"), repositoryId, scope: repositoryContextSchema, actorId: repositoryId,
    kind: z.enum(["conversation", "turn", "section", "writing"]), query: z.string().max(120) }).strict(),
  z.object({ operation: z.literal("writing.detail"), repositoryId, scope: repositoryContextSchema, actorId: repositoryId,
    id: writingIdSchema, revision: writingRevisionSchema.optional(), before: writingRevisionSchema.optional() }).strict(),
  z.object({ operation: z.literal("writing.change"), repositoryId, scope: repositoryContextSchema, actorId: repositoryId,
    id: writingIdSchema, change: writingChangeSchema }).strict(),
  z.object({ operation: z.literal("writing.prepare"), repositoryId, scope: repositoryContextSchema, actorId: repositoryId,
    id: writingIdSchema, proposal: writingProposalSchema }).strict(),
  z.object({ operation: z.literal("notifications"), repositoryId, scope: repositoryContextSchema,
    actor: z.object({ githubId: repositoryId, login: actor }).strict(),
    before: notificationCursorSchema.optional(), update: notificationUpdateSchema.optional() }).strict(),
  z.object({ operation: z.literal("runs.action"), repositoryId, scope: repositoryContextSchema,
    runId, actionId: workflowActionIdSchema }).strict(),
  z.object({ operation: z.literal("knowledge.from-action"), repositoryId, scope: repositoryContextSchema,
    runId, actionId: workflowActionIdSchema,
    actor: z.object({ githubId: repositoryId, login: actor, sessionId: z.string().regex(/^[0-9a-f]{64}$/) }).strict() }).strict(),
  z.object({ operation: z.literal("runs.cancel"), repositoryId, runId }).strict(),
  z.object({ operation: z.literal("runs.retry"), repositoryId, runId, browserOllama: browserOllamaBinding.optional() }).strict(),
  z.object({ operation: z.literal("runs.approval"), repositoryId, runId, approvalRequestId: runId }).strict(),
  z.object({ operation: z.literal("runs.interaction"), repositoryId, scope: repositoryContextSchema, runId, requestId: interactionIdSchema,
    submission: z.object({ response: interactionResponseSchema, actor: z.object({ githubId: repositoryId, login: actor }).strict() }).strict().optional(),
  }).strict(),
  z.object({ operation: z.literal("runs.content"), repositoryId, scope: repositoryContextSchema, runId,
    before: runContentCursorSchema.optional() }).strict(),
  z.object({ operation: z.literal("runs.stream"), repositoryId, scope: repositoryContextSchema, runId,
    after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) }).strict(),
  z.object({ operation: z.literal("runs.outputs"), repositoryId, scope: repositoryContextSchema, runId }).strict(),
  z.object({ operation: z.literal("runs.activity"), repositoryId, scope: repositoryContextSchema, runId,
    before: runActivityCursorSchema.optional() }).strict(),
  z.object({ operation: z.literal("runs.display"), repositoryId, scope: repositoryContextSchema, runId,
    activationId: z.string().min(1).max(256) }).strict(),
  z.object({ operation: z.literal("runs.inspection"), repositoryId, runId, actor, actorId: githubUserIdSchema.optional() }).strict(),
  z.object({ operation: z.literal("runs.codex-delivery"), repositoryId, runId,
    actorId: githubUserIdSchema, target:codexDeliveryRecoverySchema }).strict(),
  z.object({ operation: z.literal("runs.tools"), repositoryId, runId, actor, actorId: githubUserIdSchema.optional(), decision: toolDecisionSchema.optional() }).strict(),
  publicationInput.extend({ operation: z.literal("runs.publish"), repositoryId }).strict(),
  z.object({ operation: z.literal("broker.claim"), nonce: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
    timestamp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }).strict(),
  z.object({ operation: z.literal("runner.release") }).strict(),
  z.object({ operation: z.literal("runner"), repositoryId, method: z.enum(runnerOperations),
    arguments: z.array(z.union([z.string().max(120),z.number().int()])).max(1) }).strict(),
  z.object({ operation: z.literal("provider"), repositoryId, request: providerManagementSchema }).strict(),
  z.object({ operation: z.literal("mcp.discover"), repositoryId, definition: z.unknown() }).strict(),
  z.object({ operation: z.literal("security.test"), repositoryId, definition: z.unknown() }).strict(),
  z.object({ operation: z.literal("policy"), repositoryId, method: z.enum(policyOperations), actorId: githubUserIdSchema.optional(), requiresPolicy: z.boolean().optional(),
    arguments: z.array(z.unknown()).max(4) }).strict(),
  z.object({ operation: z.literal("work-iq"), repositoryId, method: z.enum(workIqOperations),
    arguments: z.array(z.unknown()).max(2) }).strict(),
  z.object({ operation: z.literal("proposals"), repositoryId, scope: repositoryContextSchema,
    actorId: repositoryId, request: proposalOperationSchema }).strict(),
  z.object({ operation: z.literal("knowledge.search"), repositoryId, scope: repositoryContextSchema,
    query: knowledgeQuerySchema }).strict(),
  z.object({ operation: z.literal("knowledge.index"), repositoryId, scope: repositoryContextSchema,
    action: z.enum(["status","refresh","rebuild"]), actor, actorId: githubUserIdSchema.optional() }).strict(),
  z.object({ operation: z.literal("knowledge.settings"), repositoryId, scope: repositoryContextSchema,
    actorId: githubUserIdSchema, change: z.object({
      revision: z.number().int().positive().max(2_147_483_646), input: knowledgeSettingsInputSchema,
    }).strict().optional() }).strict(),
  z.object({ operation: z.literal("permissions.check"), repositoryId, actorId: githubUserIdSchema, role: toolPermission }).strict(),
  z.object({ operation: z.literal("permissions"), repositoryId, actorId: githubUserIdSchema,
    change: toolPermissionEditSchema.optional() }).strict(),
  z.object({ operation: z.literal("knowledge"), repositoryId, scope: repositoryContextSchema,
    actor: z.object({ githubId: repositoryId, login: actor, sessionId: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
    method: z.enum(knowledgeOperations), arguments: z.array(z.unknown()).max(4) }).strict(),
  z.object({ operation: z.literal("vault"), repositoryId, method: z.enum(vaultOperations),
    arguments: z.array(z.unknown()).max(8) }).strict(),
]);
export type RuntimeControlCommand = z.infer<typeof runtimeControlSchema>;
export type RepositoryBrokerRequest = z.infer<typeof repositoryBrokerRequestSchema>;
