import Link from "next/link";
import { Suspense } from "react";
import { AsyncContent } from "@/components/AsyncContent";
import { ContentLoading } from "@/components/ContentLoading";
import { EmptyState, PageHeader } from "@/components/Ui";
import { WorkflowRunsTable } from "@/components/WorkflowRunsTable";
import { requireRepositoryAccess } from "@/lib/auth";
import { workflowRunName } from "@/lib/workflow-run-presentation";
import { WorkflowServiceUnavailable } from "@/components/WorkflowServiceUnavailable";
import { WORKFLOW_HISTORY_LIMIT } from "@/lib/runtime-service-client";
import { readWorkflowRunHistory, workflowRuntimeCommand } from "@/lib/workflow-services";

export default async function Page({searchParams}:{searchParams:Promise<{runnerCleanup?:string}>}) {
  const { access, session } = await requireRepositoryAccess("/workflows/runs");
  const operator=workflowRuntimeCommand<boolean>({operation:"permissions.check",repositoryId:access.repositoryId,
    actorId:session.githubId,role:"operator"}).catch(()=>false);
  const pendingCleanup=(await searchParams).runnerCleanup==="pending"&&await operator;
  const history = readWorkflowRunHistory(access.repositoryId, pendingCleanup?100:WORKFLOW_HISTORY_LIMIT,
    pendingCleanup?session.githubId:undefined);
  return (
    <>
      <PageHeader title={pendingCleanup?"Runs awaiting Runner cleanup":"Workflow runs"}
        description={pendingCleanup?"Deliverables are registered in Files. Open a Run to retry cleanup.":"Review current and completed Workflow executions."} />
      <Suspense fallback={null}>
        <AsyncContent data={operator} failure="Runner cleanup access could not be loaded.">
          {allowed=>allowed?<Link className="mb-4 inline-block underline" href={pendingCleanup?"/workflows/runs":"/workflows/runs?runnerCleanup=pending"}>
            {pendingCleanup?"View all runs":"View runs awaiting Runner cleanup"}
          </Link>:null}
        </AsyncContent>
      </Suspense>
      <Suspense fallback={<ContentLoading label="Loading Workflow runs" />}>
        <AsyncContent data={history} failure="Workflow runs could not be loaded.">
          {history => history.status === "unavailable" ? <WorkflowServiceUnavailable retryPath="/workflows/runs" observation={history.observation} />
            : history.runs.length ? <WorkflowRunsTable runs={history.runs.map(run => ({
            id: run.id, workflowName: workflowRunName(run), status: run.status, createdAt: run.createdAt,
            startedAt: run.startedAt, completedAt: run.completedAt, currentStepId: run.currentStepId,
          }))} /> : <EmptyState title={pendingCleanup?"No pending Runner cleanup":"No workflow runs yet"}>
            {!pendingCleanup&&"Runs appear here after a Workflow is started."}
          </EmptyState>}
        </AsyncContent>
      </Suspense>
    </>
  );
}
