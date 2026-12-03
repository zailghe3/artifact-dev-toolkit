import type { ADTRuntimeDiagnostic } from "./adt-runtime-client.ts";
import type { SafeRunnerDiagnostics } from "./codex-runner-diagnostics.ts";
import type { RepositoryDiagnostics } from "./repository-diagnostics.ts";
import { executionFailureEvidenceSchema, recordedPostgresFailureCause, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { managementObservationSchema, type RuntimeManagementDiagnostic } from "../adt-runtime/src/runtime-control-contract.ts";
import type { RunnerFailureEvidence } from "../codex-runner/src/runner-failure-contract.ts";
import type { RunnerErrorCategory, RunnerOperationError, RunnerTransportReason } from "./codex-runner-client.ts";
import { RuntimeManagementError } from "./runtime-service-client.ts";

export type RuntimeExecutionPathObservation =
  | { state: "observed"; diagnostic: RuntimeManagementDiagnostic; observedAt: string }
  | { state: "authorization_required" | "unavailable"; diagnostic?: undefined; observedAt: string };

export type RuntimeReadinessObservation = ADTRuntimeDiagnostic & { infrastructureObservedAt?: string; executionPath?: RuntimeExecutionPathObservation };

export type DiagnosticValues = {
  repository: RepositoryDiagnostics;
  runtime: RuntimeReadinessObservation;
  runner: SafeRunnerDiagnostics;
};
export type ObservationScope = keyof DiagnosticValues;
export type ObservationFailure = { execution?: ExecutionFailureEvidence; runner?: RunnerFailureEvidence;
  runnerCode?: RunnerOperationError | RunnerErrorCategory; transport?: RunnerTransportReason; requestId?: string };
export type Observation<T> = { value: T; observedAt: string; diagnostic?: never } | { value: null; observedAt: string; diagnostic?: ObservationFailure };
export type DiagnosticObservations = { [K in ObservationScope]: Promise<Observation<DiagnosticValues[K]>> };

export function diagnosticObservationFailure(error: unknown): ObservationFailure {
  if (error instanceof RuntimeManagementError) {
    const observation = managementObservationSchema.safeParse(error.observation).data;
    const execution = observation?.execution ?? executionFailureEvidenceSchema.safeParse({cause: observation?.cause}).data;
    if (execution || observation?.requestId) return {execution, requestId: observation?.requestId};
  }
  const execution = error instanceof Error && "executionEvidence" in error
    ? executionFailureEvidenceSchema.safeParse(error.executionEvidence).data : undefined;
  const postgres = recordedPostgresFailureCause(error);
  if (execution || postgres) return {execution: execution ?? {component: "adt_runtime", cause: postgres!}};
  const requestId = crypto.randomUUID();
  console.info(JSON.stringify({event: "diagnostic_observation_failed", requestId}));
  return {requestId};
}

export async function observe<T>(read: () => Promise<T>): Promise<Observation<T>> {
  try {
    return { value: await read(), observedAt: new Date().toISOString() };
  } catch (error) {
    return { value: null, observedAt: new Date().toISOString(), diagnostic: diagnosticObservationFailure(error) };
  }
}
