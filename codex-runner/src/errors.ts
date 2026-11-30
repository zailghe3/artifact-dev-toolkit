import { randomUUID } from "node:crypto";
import { AppServerProtocolFailure, type DeviceAuthFailureReason } from "./app-server-client.js";

export const runnerFailureCauses = [
 "filesystem_permission_denied", "filesystem_missing", "filesystem_not_directory", "filesystem_full", "filesystem_read_only",
 "app_server_executable_missing", "app_server_spawn_failed", "app_server_process_exited", "app_server_stdout_closed",
 "app_server_stdin_failed", "app_server_initialize_timeout", "app_server_initialize_rejected",
 "app_server_rpc_timeout", "app_server_rpc_rejected", "app_server_rpc_response_invalid",
 "executor_transport_failed", "executor_request_timeout", "executor_response_invalid", "repository_manager_transport_failed",
 "job_state_read_failed", "job_state_invalid", "job_state_write_failed", "job_reconciliation_failed", "job_execution_failed",
 "job_terminal_persistence_failed", "backup_inventory_unavailable", "unexpected_runner_failure",
 "environment_configuration_unreadable", "environment_configuration_json_invalid", "environment_configuration_schema_invalid", "workspace_validation_failed",
] as const;
export type RunnerFailureCause = typeof runnerFailureCauses[number];
export interface SafeErrorDetails {
 deviceAuthReason?: DeviceAuthFailureReason;
 upstreamHttpStatus?: number;
 jsonRpcCode?: number;
 failureCause?: RunnerFailureCause;
 exitCode?: number;
 incidentId?: string;
}
export class SafeError extends Error {
 constructor(public readonly code: string,public readonly status: number,public readonly details: SafeErrorDetails={}) { super(code); }
}

const filesystemCauses: Record<string,RunnerFailureCause> = {
 EACCES:"filesystem_permission_denied", EPERM:"filesystem_permission_denied", ENOENT:"filesystem_missing",
 ENOTDIR:"filesystem_not_directory", ENOSPC:"filesystem_full", EROFS:"filesystem_read_only",
};
export function filesystemFailure(error:unknown) {
 const code=error instanceof Error&&(error as NodeJS.ErrnoException).code;
 return typeof code==="string"&&Object.hasOwn(filesystemCauses,code)?filesystemCauses[code]:undefined;
}
export function safeError(error:unknown): SafeError {
 if(error instanceof SafeError)return error;
 if(error instanceof AppServerProtocolFailure)return new SafeError("app_server_unavailable",503,{
  failureCause:error.causeCode,jsonRpcCode:error.jsonRpcCode,exitCode:error.exitCode,incidentId:randomUUID(),
 });
 return new SafeError("runner_internal_error",500,{failureCause:filesystemFailure(error)??"unexpected_runner_failure",incidentId:randomUUID()});
}

const causes = new Set<string>(runnerFailureCauses);
export function readSafeRunnerErrorDetails(value:Record<string,unknown>):SafeErrorDetails {
 const cause=value.failureCause,incidentId=value.incidentId,rpc=value.jsonRpcCode,exitCode=value.exitCode,status=value.upstreamHttpStatus;
 return {
  ...(typeof cause==="string"&&causes.has(cause)?{failureCause:cause as RunnerFailureCause}:{}),
  ...(typeof incidentId==="string"&&/^[a-f0-9-]{36}$/.test(incidentId)?{incidentId}:{}),
  ...(typeof rpc==="number"&&Number.isInteger(rpc)&&rpc>=-2147483648&&rpc<=2147483647?{jsonRpcCode:rpc}:{}),
  ...(typeof exitCode==="number"&&Number.isInteger(exitCode)&&exitCode>=0&&exitCode<=255?{exitCode}:{}),
  ...(typeof status==="number"&&Number.isInteger(status)&&status>=100&&status<=599?{upstreamHttpStatus:status}:{}),
 };
}
