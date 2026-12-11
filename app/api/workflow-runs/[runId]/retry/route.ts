import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { browserModels, requireOllamaBrowser } from "@/lib/ollama-browser-admission";
import { getWorkflowRunStorage, workflowRuntimeCommand } from "@/lib/workflow-services";
import { workflowError } from "@/lib/workflow-http";

export async function POST(request:Request,{params}:{params:Promise<{runId:string}>}) {
  const auth=await requireApiRepositoryAccess(request);
  if(auth instanceof Response)return auth;
  try{
    const {runId}=await params;
    const detail = await (await getWorkflowRunStorage(auth.access.repositoryId)).getRun(runId);
    const browserOllama = detail?.run.browserOllama
      ? await requireOllamaBrowser({ ...auth, request }, browserModels(Object.values(detail.run.connectionSnapshots)))
      : undefined;
    await workflowRuntimeCommand({operation:"runs.retry",runId,repositoryId:auth.access.repositoryId,
      ...(browserOllama ? { browserOllama } : {})});
    return Response.json({runId,status:"queued",url:`/workflows/runs/${runId}`},{headers:noStoreHeaders});
  }catch(error){return workflowError(error)}
}
