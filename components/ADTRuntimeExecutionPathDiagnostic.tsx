"use client";

import type { RuntimeManagementDiagnostic } from "@/adt-runtime/src/runtime-control-contract";
import type { RuntimeExecutionPathObservation } from "@/lib/diagnostic-observations";
import { diagnosticEvidence } from "@/lib/diagnostic-reports";
import { runtimeManagementChecks } from "@/lib/operational-diagnostics";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { DiagnosticDetails, DiagnosticResult } from "./DiagnosticSection";
import { DiagnosticStatusBadge } from "./DiagnosticStatusBadge";

const results: Record<RuntimeManagementDiagnostic["management"]["result"], string> = {
  ok: "Management request completed",
  not_configured: "Runtime management transport not configured",
  unreachable: "Management transport unreachable",
  malformed_response: "Management response malformed",
  authentication_failed: "Management authentication rejected",
  protocol_incompatible: "Management protocol incompatible",
  request_rejected: "Management request rejected",
  management_unavailable: "Runtime management unavailable",
  nonce_persistence_unavailable: "PostgreSQL replay-nonce persistence unavailable",
  storage_query_unavailable: "Workflow storage query unavailable",
  storage_data_invalid: "Workflow storage data could not be read",
  operation_rejected: "Management operation rejected",
};
const labels = {
  postgres: "PostgreSQL operational query",
  checkpoints: "PostgreSQL checkpoint read",
  workflow: "Repository-scoped Workflow history read",
  broker: "GitHub credential broker (optional)",
};
const dependencyLabels = { available: "Available", unavailable: "Unavailable", not_verified: "Not verified" };
const outcome = (value: boolean | null) => value === null ? "Not verified" : value ? "Yes" : "No";

export function ADTRuntimeExecutionPathDiagnostic({ observation, refreshing, failedAt }: {
  observation?: RuntimeExecutionPathObservation;
  failedAt?: string;
  refreshing?: boolean;
}) {
  const diagnostic = observation?.diagnostic;
  const management = diagnostic?.management;
  const history = diagnostic?.workflowHistory;
  const checks = runtimeManagementChecks(diagnostic, observation?.state);
  const readiness = (index: number) => checks[index].status.tone === "positive" ? "available"
    : checks[index].status.tone === "negative" ? "unavailable" : "not_verified";
  useDiagnosticEvidence("executionPath", diagnosticEvidence(observation && {
    state: observation.state, managementReadiness: readiness(0), workflowStorageReadiness: readiness(1), diagnostic,
  }, observation?.observedAt, { pending: refreshing, attemptedAt: failedAt }));
  return <div className="grid gap-2">
    <h3 className="font-semibold">Execution path</h3>
    <DiagnosticResult pending={refreshing} observedAt={observation?.observedAt}
      error={failedAt ? "The current execution path could not be verified." : undefined}
      empty="The execution path has not been observed." />
    <div className="grid gap-2 text-sm">
      {checks.map(check => <div id={check.id} key={check.id} tabIndex={-1} className="flex flex-wrap items-center gap-2">
        <b>{check.label}</b><DiagnosticStatusBadge presentation={check.status} />
      </div>)}
    </div>
    {observation?.state === "authorization_required" && <p className="mt-3 text-sm">Sign in with current repository access, then retry the Runtime observation.</p>}
    {observation?.state === "unavailable" && <p className="mt-3 text-sm">The execution path could not be verified. Retry the Runtime observation.</p>}
    {diagnostic && management && <div className="mt-4 text-sm" aria-live="polite">
      <p className="font-bold">{results[management.result]} · {management.elapsedMs} ms</p>
      {diagnostic.dependencies.broker.status === "unavailable" && <p>GitHub credential broker unavailable.</p>}
      <DiagnosticDetails title="Management request details">
        <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          <dt>Correlation ID</dt><dd className="break-all font-mono">{management.requestId}</dd>
          <dt>Stage</dt><dd>{management.stage}</dd>
          {management.cause && <><dt>Cause</dt><dd>{management.cause.replaceAll("_", " ")}</dd></>}
          <dt>HTTP response</dt><dd>{management.httpStatus ?? "Not verified"}</dd>
          <dt>Management endpoint</dt><dd>{management.accepted !== null ? "Reached" :
            management.result === "unreachable" ? "Unreachable" : "Not verified"}</dd>
          <dt>Authenticated</dt><dd>{outcome(management.authenticated)}</dd>
          <dt>Protocol compatible</dt><dd>{outcome(management.protocolCompatible)}</dd>
          <dt>Replay nonce persisted</dt><dd>{outcome(management.noncePersisted)}</dd>
          <dt>Command accepted</dt><dd>{outcome(management.accepted)}</dd>
          <dt>Command dispatched</dt><dd>{outcome(management.dispatched)}</dd>
          {(Object.keys(labels) as Array<keyof typeof labels>).map(key => {
            const check = diagnostic.dependencies[key];
            return <div key={key} className="contents"><dt>{labels[key]}</dt><dd>{dependencyLabels[check.status]}
              {check.elapsedMs !== undefined ? ` · ${check.elapsedMs} ms` : ""}
              {key === "workflow" && history && history.result !== "ok" ? ` · ${results[history.result]}`
                : check.result === "storage_data_invalid" ? " · Stored data could not be read" : check.result ? " · Query unavailable" : ""}</dd></div>;
          })}
          {history && <><dt>History request correlation ID</dt><dd className="break-all font-mono">{history.requestId}</dd>
            <dt>History HTTP response</dt><dd>{history.httpStatus ?? "Not verified"}</dd>
            {history.cause && <><dt>History cause</dt><dd>{history.cause.replaceAll("_", " ")}</dd></>}</>}
        </dl>
      </DiagnosticDetails>
    </div>}
  </div>;
}
