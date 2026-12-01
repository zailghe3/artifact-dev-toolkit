import { buttonStyles } from "./Ui";
import { failureCauseLabel } from "@/lib/failure-cause-label";
import type { ManagementObservation } from "../adt-runtime/src/runtime-control-contract.ts";

export function WorkflowServiceUnavailable({ retryPath, observation }: {
  retryPath: "/workflows" | "/workflows/runs"; observation?: ManagementObservation;
}) {
  const cause = observation?.execution?.cause ?? observation?.cause ?? observation?.result;
  return <section className="adt-panel mt-8" aria-labelledby="workflow-service-unavailable">
    <h2 id="workflow-service-unavailable" className="text-xl font-bold">Workflow service unavailable</h2>
    <p role="status" className="mt-2">Workflow history could not be loaded. Try again to refresh the history.</p>
    {cause && observation && <p className="mt-1 text-sm">{failureCauseLabel(cause)}. Reference {observation.requestId}.</p>}
    <form action={retryPath} method="get" className="mt-4">
      <button type="submit" className={buttonStyles.secondary}>Retry loading history</button>
    </form>
  </section>;
}
