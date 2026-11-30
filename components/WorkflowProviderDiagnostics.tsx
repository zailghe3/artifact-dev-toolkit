import type {StepAttempt,WorkflowRun} from "../lib/workflow-storage";
import type {AgentOperationDiagnostics} from "../lib/workflow-agent-diagnostics";
import {workflowOrchestrationTransportLabel,workflowOrchestrationTransportReasonLabel} from "../lib/workflow-run-presentation";
import {codexRunnerStatusHref} from "../lib/codex-runner-correlation";
import {getProviderConnectionType} from "../lib/provider-connection-types";
import {failureCauseLabel} from "../lib/failure-cause-label";
import type {WorkflowOperationDiagnostic} from "../lib/workflow-operation-diagnostics";

const operationLabels:Record<AgentOperationDiagnostics["operation"],string>={
  model_progression:"Model progression",tool_execution:"Tool execution",security_decision:"Security decision",
};
const stageLabels:Record<AgentOperationDiagnostics["stage"],string>={
  preparation:"Request preparation",readiness:"Runtime readiness",dispatch:"Request dispatch",response:"Runtime response",
};

export function WorkflowAttemptTroubleshooting({run,attempt}:{run:Pick<WorkflowRun,"connectionSnapshots">;attempt:StepAttempt}){
  const uncertain=attempt.failureCategory==="provider_start_ambiguous";
  if(!uncertain&&!attempt.agentOperationDiagnostics)return null;
  const adapter=run.connectionSnapshots[attempt.connectionKey]?.adapter;
  if(uncertain&&adapter==="codex-runner")return <p className="mt-2">
    <a className="font-semibold underline" href={codexRunnerStatusHref(attempt)}>Check Codex Runner status</a>. External work may exist. Check its status before manually retrying.
  </p>;
  if(adapter&&getProviderConnectionType(adapter)?.execution==="adt-runtime")return <p className="mt-2">
    <a className="font-semibold underline" href="/diagnostics#adt-runtime">Check ADT Runtime diagnostics</a>. {uncertain?
      "Correlate the client request ID, when available, with Runtime logs and check provider activity before manually retrying.":
      "Use the client request ID to correlate the failure with Runtime logs."}
  </p>;
  return uncertain?<p className="mt-2">Check the configured provider for existing work before manually retrying.</p>:null;
}

export function WorkflowProviderDiagnostics({attempt}:{attempt:Pick<StepAttempt,"agentFailure"|"agentOperationDiagnostics"|"providerTransportDiagnostics"|"failureDiagnostic">}){
  const failure=attempt.agentFailure,agent=failure?.diagnostics??attempt.agentOperationDiagnostics,provider=attempt.providerTransportDiagnostics;
  const diagnostic=agent??provider;
  const execution=failure?.execution??agent?.execution;
  if(!diagnostic&&!failure)return attempt.failureDiagnostic?<WorkflowOperationDetails diagnostic={attempt.failureDiagnostic}/>:null;
  return <><details className="mt-3 rounded border p-3">
    <summary className="cursor-pointer font-bold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-700">Provider diagnostics</summary>
    <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
      {failure?.origin&&<><dt>Origin</dt><dd>{failure.origin==="adt_runtime"?"ADT Runtime":"Workflow Agent"}</dd></>}
      {failure?.cause&&<><dt>Cause</dt><dd>{failureCauseLabel(failure.cause)}</dd></>}
      {execution&&<><dt>Execution cause</dt><dd>{failureCauseLabel(execution.cause)}</dd></>}
      {execution?.upstreamStatus!==undefined&&<><dt>Upstream HTTP status</dt><dd>{execution.upstreamStatus}</dd></>}
      {failure?.outcome&&<><dt>Execution outcome</dt><dd>{failure.outcome==="unknown"?"Unconfirmed":failureCauseLabel(failure.outcome)}</dd></>}
      {agent&&<><dt>Operation</dt><dd>{operationLabels[agent.operation]}</dd><dt>Stage</dt><dd>{stageLabels[agent.stage]}</dd></>}
      {diagnostic&&<>
        <dt>Client request ID</dt><dd><code>{diagnostic.clientRequestId}</code></dd>
        <dt>Transport outcome</dt><dd>{diagnostic.outcome==="not_dispatched"?"Request not dispatched":workflowOrchestrationTransportLabel(diagnostic.outcome)}</dd>
        {diagnostic.reason&&<><dt>Transport reason</dt><dd>{workflowOrchestrationTransportReasonLabel(diagnostic.reason)}</dd></>}
        {diagnostic.runtimeErrorName&&<><dt>Runtime exception</dt><dd><code>{diagnostic.runtimeErrorName}</code></dd></>}
        <dt>Request duration</dt><dd>{diagnostic.elapsedMs>=1000?`${(diagnostic.elapsedMs/1000).toFixed(1)} s`:`${diagnostic.elapsedMs} ms`}</dd>
        {diagnostic.httpStatus!==undefined&&<><dt>HTTP status</dt><dd>{diagnostic.httpStatus}</dd></>}
      </>}
      {agent?.runtimeCode&&<><dt>Runtime error code</dt><dd><code>{agent.runtimeCode}</code></dd></>}
      {agent?.operation==="model_progression"&&<><dt>Provider execution entry</dt><dd>{agent.providerExecutionEntered===undefined?"Unconfirmed":agent.providerExecutionEntered?"Confirmed by Runtime":"Runtime reported no entry"}</dd></>}
      {provider&&<><dt>Provider request ID</dt><dd>{provider.requestId?<code>{provider.requestId}</code>:"Not received"}</dd></>}
      {provider?.processingMs!==undefined&&<><dt>Provider processing</dt><dd>{provider.processingMs} ms</dd></>}
    </dl>
  </details>{attempt.failureDiagnostic&&<WorkflowOperationDetails diagnostic={attempt.failureDiagnostic}/>}</>;
}

export function WorkflowOperationDetails({diagnostic,heading="Operation diagnostics"}:{diagnostic:WorkflowOperationDiagnostic;heading?:string}) {
 const {component,operation,stage,cause,outcome,transport,execution,runner,runnerRequest}=diagnostic;
 const reference=runner?.incidentId??runnerRequest?.incidentId??transport?.clientRequestId;
 const upstreamStatus=execution?.upstreamStatus??runner?.upstreamHttpStatus??runnerRequest?.upstreamHttpStatus;
 const primary=execution?.cause??runner?.cause??runnerRequest?.failureCause??cause;
 const secondary=runner?.secondaryCause??runnerRequest?.secondaryCause;
 return <details className="mt-3 rounded border p-3">
  <summary className="cursor-pointer font-bold">{heading}</summary>
  <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
   <dt>Origin</dt><dd>{failureCauseLabel(runner?.origin??runnerRequest?.origin??component)}</dd>
   <dt>Operation</dt><dd>{failureCauseLabel(operation)}</dd>
   {stage&&<><dt>Stage</dt><dd>{failureCauseLabel(stage)}</dd></>}
   {primary&&<><dt>Cause</dt><dd>{failureCauseLabel(primary)}</dd></>}
   {runner?.primaryCause&&<><dt>Original cause</dt><dd>{failureCauseLabel(runner.primaryCause)}</dd></>}
   {secondary&&<><dt>Secondary failure</dt><dd>{failureCauseLabel(secondary)}</dd></>}
   {(outcome??runner?.executionOutcome)&&<><dt>Execution outcome</dt><dd>{failureCauseLabel((outcome??runner?.executionOutcome)!)}</dd></>}
   {runner?.persistence&&<><dt>Result storage</dt><dd>Unavailable</dd></>}
   {upstreamStatus!==undefined&&<><dt>Upstream HTTP status</dt><dd>{upstreamStatus}</dd></>}
   {transport&&<><dt>Transport outcome</dt><dd>{workflowOrchestrationTransportLabel(transport.outcome)}</dd>
    <dt>Request duration</dt><dd>{transport.elapsedMs} ms</dd></>}
   {transport?.reason&&<><dt>Transport reason</dt><dd>{workflowOrchestrationTransportReasonLabel(transport.reason)}</dd></>}
   {reference&&<><dt>Reference</dt><dd><code>{reference}</code></dd></>}
  </dl>
 </details>;
}
