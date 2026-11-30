import { LocalizedTime } from "./LocalizedTime";
import { failureCauseLabel } from "../lib/failure-cause-label";
import {
  workflowOrchestrationDiagnosticPresentation, workflowOrchestrationDiagnosticTitle, workflowOrchestrationGatewayLabel,
  workflowOrchestrationTransportLabel, workflowOrchestrationTransportReasonLabel, workflowOrchestrationRuntimeErrorNameLabel,
} from "../lib/workflow-run-presentation";
import type { WorkflowExecutionEvidence, WorkflowOrchestrationDiagnostic } from "../lib/workflow-orchestration-diagnostics";
import type { RunStatus } from "../lib/workflow-storage";

function ExecutionEvidence({ label, evidence }: { label: string; evidence: WorkflowExecutionEvidence }) {
  const { cause, gateway, operation, checkpointOperation, upstreamStatus, brokerRequestId, secondaryCause } = evidence;
  const gatewayDetail = gateway && [gateway.code !== cause && failureCauseLabel(gateway.code),
    gateway.transportOutcome && workflowOrchestrationTransportLabel(gateway.transportOutcome)].filter(Boolean).join(" · ");
  return <>
    <dt>{label}</dt>
    <dd>
      <p>{failureCauseLabel(cause)}{upstreamStatus !== undefined && ` (HTTP ${upstreamStatus})`}</p>
      {operation && <p>{failureCauseLabel(operation)}{checkpointOperation && <> · <code>{checkpointOperation}</code></>}</p>}
      {gatewayDetail && <p>{gatewayDetail}</p>}
      {secondaryCause && <p>Secondary failure · {failureCauseLabel(secondaryCause)}</p>}
      {brokerRequestId && <p>Repository broker request ID <code>{brokerRequestId}</code></p>}
    </dd>
  </>;
}

export function WorkflowOrchestrationDiagnostics({ diagnostic, status }: { diagnostic: WorkflowOrchestrationDiagnostic; status: RunStatus }) {
  const copy = workflowOrchestrationDiagnosticPresentation(diagnostic.stage);
  const { runtimeTransport, gatewayTransport, execution, originalExecution } = diagnostic;
  return (
    <section className="mt-4 rounded border-2 border-amber-600 bg-amber-50 p-4 text-amber-950 dark:bg-amber-950 dark:text-amber-100">
      <h2 className="text-xl font-bold">{workflowOrchestrationDiagnosticTitle(status)}</h2>
      <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt>Stage</dt><dd>{copy.label}</dd>
        <dt>Failure</dt><dd>{diagnostic.category} / {diagnostic.orchestrationCode}</dd>
        {diagnostic.schedulerCause && <><dt>Scheduler cause</dt><dd>{failureCauseLabel(diagnostic.schedulerCause)}</dd></>}
        {diagnostic.originalSchedulerCause && <><dt>First scheduler cause</dt><dd>{failureCauseLabel(diagnostic.originalSchedulerCause)}</dd></>}
        {execution && <ExecutionEvidence label={diagnostic.stage === "runtime_scheduler" ? "Latest specific cause" : "Execution cause"} evidence={execution}/>}
        {originalExecution && JSON.stringify(originalExecution) !== JSON.stringify(execution) &&
          <ExecutionEvidence label="First specific cause" evidence={originalExecution}/>}
        {runtimeTransport && <>
          <dt>Runtime request</dt><dd>{workflowOrchestrationTransportLabel(runtimeTransport.outcome)}
            {runtimeTransport.httpStatus !== undefined && <> · HTTP {runtimeTransport.httpStatus}</>} · {runtimeTransport.elapsedMs} ms</dd>
          <dt>Runtime request ID</dt><dd><code>{runtimeTransport.clientRequestId}</code></dd>
          {runtimeTransport.reason && <><dt>Transport reason</dt><dd>{workflowOrchestrationTransportReasonLabel(runtimeTransport.reason)}</dd></>}
          {runtimeTransport.runtimeErrorName && <><dt>Runtime error type</dt><dd>{workflowOrchestrationRuntimeErrorNameLabel(runtimeTransport.runtimeErrorName)}</dd></>}
        </>}
        {gatewayTransport && <>
          <dt>{workflowOrchestrationGatewayLabel(diagnostic.stage)}</dt><dd>{workflowOrchestrationTransportLabel(gatewayTransport.outcome)}
            {gatewayTransport.httpStatus !== undefined && <> · HTTP {gatewayTransport.httpStatus}</>}</dd>
        </>}
        <dt>Consecutive failures</dt><dd>{diagnostic.consecutiveFailures}</dd>
        <dt>Recovery retries allowed</dt><dd>{diagnostic.recoveryRetriesAllowed}</dd>
        {diagnostic.transportTurnCount !== undefined && <><dt>Runtime transport turns</dt><dd>{diagnostic.transportTurnCount}</dd></>}
        {diagnostic.runtimeReadinessAttemptCount !== undefined && <><dt>Runtime readiness requests</dt><dd>{diagnostic.runtimeReadinessAttemptCount}</dd></>}
        {diagnostic.runtimeExecutionRequestCount !== undefined && <><dt>Runtime execution requests</dt><dd>{diagnostic.runtimeExecutionRequestCount}</dd></>}
        {diagnostic.externalSubrequestCount !== undefined && <><dt>External subrequests attempted</dt><dd>{diagnostic.externalSubrequestCount}</dd></>}
        <dt>Last observed</dt><dd><LocalizedTime value={diagnostic.observedAt}/></dd>
      </dl>
      <p className="mt-3">{copy.guidance} <a className="font-semibold underline" href="/diagnostics#adt-runtime">Open Diagnostics</a>.</p>
    </section>
  );
}
