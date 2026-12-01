export const runnerFailureCauses = [
 "filesystem_permission_denied", "filesystem_missing", "filesystem_not_directory", "filesystem_full", "filesystem_read_only",
 "app_server_executable_missing", "app_server_spawn_failed", "app_server_process_exited", "app_server_stdout_closed",
 "app_server_stdin_failed", "app_server_initialize_timeout", "app_server_initialize_rejected",
 "app_server_rpc_timeout", "app_server_rpc_rejected", "app_server_rpc_response_invalid", "app_server_authentication_required",
 "executor_transport_failed", "executor_request_timeout", "executor_response_invalid", "executor_authentication_rejected",
 "runner_response_json_invalid", "runner_response_too_large", "runner_response_body_unreadable", "runner_response_schema_invalid",
 "runner_response_redirected", "runner_response_media_type_invalid", "executor_http_rejected",
 "repository_manager_transport_failed", "repository_manager_timeout", "repository_manager_response_invalid",
 "repository_manager_authentication_rejected", "repository_preparation_failed", "repository_revision_changed",
 "repository_inspection_failed", "repository_publication_failed", "repository_cleanup_failed", "repository_readiness_unavailable",
 "repository_state_read_failed", "repository_state_invalid",
 "repository_git_timeout", "repository_git_authorization_failed", "repository_git_network_failed", "repository_git_remote_rejected",
 "job_state_read_failed", "job_state_invalid", "job_state_write_failed", "job_reconciliation_failed", "job_execution_failed",
 "job_terminal_persistence_failed", "job_cancellation_failed", "job_execution_timeout", "job_model_unavailable",
 "job_reasoning_effort_unsupported", "workspace_probe_unavailable", "sqlite_restore_failed", "sqlite_restore_readiness_failed",
 "sqlite_rollback_failed", "sqlite_rollback_readiness_failed", "sqlite_rollback_shutdown_failed", "runner_restart_webhook_timeout",
 "runner_restart_webhook_transport_failed", "runner_restart_webhook_rejected", "backup_inventory_unavailable", "unexpected_runner_failure",
 "environment_configuration_unreadable", "environment_configuration_json_invalid", "environment_configuration_schema_invalid", "workspace_validation_failed",
 "control_state_read_failed", "control_state_invalid", "control_state_write_failed", "control_restart_pending",
 "executor_status_unavailable", "executor_generation_unchanged", "executor_not_idle", "sqlite_restore_cleanup_failed",
 "sqlite_bootstrap_failed", "sqlite_bootstrap_marker_invalid", "sqlite_bootstrap_cleanup_failed",
 "sqlite_backup_source_empty", "sqlite_backup_failed", "sqlite_backup_process_failed", "sqlite_backup_executable_missing", "sqlite_backup_verification_failed",
 "sqlite_backup_insufficient_space", "sqlite_backup_cleanup_failed", "sqlite_backup_retention_failed",
] as const;
export type RunnerFailureCause = typeof runnerFailureCauses[number];
export const jobFailureReasons = ["authentication_failed","repository_preparation_failed","repository_revision_changed",
 "runner_restarted","thread_start_failed","turn_start_failed","turn_start_ambiguous","turn_failed","interaction_required",
 "output_too_large","timeout","conversation_unavailable","internal_error"] as const;
export type JobFailureReason = typeof jobFailureReasons[number];

const outcomes = ["completed","failed","cancelled","unconfirmed","not_started"] as const;
const origins = ["runner","app_server","executor","repository_manager"] as const;
export type RunnerFailureOrigin = typeof origins[number];
export type RunnerJobDiagnostic = {
 cause: RunnerFailureCause;
 executionOutcome: typeof outcomes[number];
 primaryReason?: JobFailureReason;
 primaryCause?: RunnerFailureCause;
 secondaryCause?: RunnerFailureCause;
 origin?: RunnerFailureOrigin;
 incidentId?: string;
 upstreamHttpStatus?: number;
 jsonRpcCode?: number;
 exitCode?: number;
 persistence?: "unavailable";
};

const integer = (value: unknown, min: number, max: number) => typeof value === "number" &&
 Number.isInteger(value) && value >= min && value <= max;
const includes = (values: readonly string[], value: unknown) => typeof value === "string" && values.includes(value);
export function isRunnerFailureCause(value: unknown): value is RunnerFailureCause { return includes(runnerFailureCauses, value); }
export function isRunnerFailureOrigin(value: unknown): value is RunnerFailureOrigin { return includes(origins, value); }
export type RunnerFailureEvidence = { failureCause?: RunnerFailureCause; secondaryCause?: RunnerFailureCause; origin?: RunnerFailureOrigin;
 incidentId?: string; upstreamHttpStatus?: number; jsonRpcCode?: number; exitCode?: number };

export function readRunnerFailureEvidence(v: Record<string, unknown>): RunnerFailureEvidence {
 return {
  ...(isRunnerFailureCause(v.failureCause)?{failureCause:v.failureCause}:{}),
  ...(isRunnerFailureCause(v.secondaryCause)?{secondaryCause:v.secondaryCause}:{}),
  ...(isRunnerFailureOrigin(v.origin)?{origin:v.origin}:{}),
  ...(typeof v.incidentId==="string"&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.incidentId)?{incidentId:v.incidentId}:{}),
  ...(integer(v.upstreamHttpStatus,100,599)?{upstreamHttpStatus:Number(v.upstreamHttpStatus)}:{}),
  ...(integer(v.jsonRpcCode,-2147483648,2147483647)?{jsonRpcCode:Number(v.jsonRpcCode)}:{}),
  ...(integer(v.exitCode,0,255)?{exitCode:Number(v.exitCode)}:{}),
 };
}

export function parseRunnerJobDiagnostic(value: unknown): RunnerJobDiagnostic | undefined {
 if (!value || typeof value !== "object" || Array.isArray(value)) return;
 const v = value as Record<string, unknown>;
 if (Object.keys(v).some(key => !["cause","executionOutcome","primaryReason","primaryCause","secondaryCause","origin",
  "incidentId","upstreamHttpStatus","jsonRpcCode","exitCode","persistence"].includes(key)) ||
  !isRunnerFailureCause(v.cause) || !includes(outcomes, v.executionOutcome) ||
  v.primaryReason !== undefined && !includes(jobFailureReasons, v.primaryReason) ||
  v.primaryCause !== undefined && !isRunnerFailureCause(v.primaryCause) ||
  v.secondaryCause !== undefined && !isRunnerFailureCause(v.secondaryCause) ||
  v.origin !== undefined && !isRunnerFailureOrigin(v.origin) ||
  v.incidentId !== undefined && (typeof v.incidentId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v.incidentId)) ||
  v.jsonRpcCode !== undefined && !integer(v.jsonRpcCode, -2147483648, 2147483647) ||
  v.exitCode !== undefined && !integer(v.exitCode, 0, 255) ||
  v.upstreamHttpStatus !== undefined && !integer(v.upstreamHttpStatus, 100, 599) ||
  v.persistence !== undefined && v.persistence !== "unavailable") return;
 return v as RunnerJobDiagnostic;
}
