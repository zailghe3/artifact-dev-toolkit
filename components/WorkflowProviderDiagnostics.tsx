import type {StepAttempt,WorkflowRun} from "../lib/workflow-storage";
import {codexRunnerStatusHref} from "../lib/codex-runner-correlation";
import {getProviderConnectionType} from "../lib/provider-connection-types";
export {WorkflowProviderDiagnostics,WorkflowOperationDetails} from "./WorkflowProviderDiagnosticsView";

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
