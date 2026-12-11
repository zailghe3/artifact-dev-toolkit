import { ResourceContractError } from "./agent-resources-contract.js";
import { randomUUID } from "node:crypto";
import { AppServerProtocolFailure, type DeviceAuthFailureReason } from "./app-server-client.js";

import {readRunnerFailureEvidence,type RunnerFailureCause,type RunnerFailureEvidence} from "./runner-failure-contract.js";
export {runnerFailureCauses,type RunnerFailureCause} from "./runner-failure-contract.js";

export interface SafeErrorDetails extends RunnerFailureEvidence {
 deviceAuthReason?: DeviceAuthFailureReason;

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
 if(error instanceof ResourceContractError)return new SafeError("invalid_request",400);
 if(error instanceof AppServerProtocolFailure)return new SafeError("app_server_unavailable",503,{
  failureCause:error.causeCode,origin:"app_server",jsonRpcCode:error.jsonRpcCode,exitCode:error.exitCode,incidentId:randomUUID(),
 });
 return new SafeError("runner_internal_error",500,{failureCause:filesystemFailure(error)??"unexpected_runner_failure",incidentId:randomUUID()});
}

export const readSafeRunnerErrorDetails=readRunnerFailureEvidence;
