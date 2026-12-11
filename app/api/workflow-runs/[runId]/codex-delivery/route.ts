import { codexDeliveryRecoverySchema } from "@/adt-runtime/src/runtime-control-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { workflowRuntimeCommand } from "@/lib/workflow-services";

export async function POST(request:Request,{params}:{params:Promise<{runId:string}>}) {
  const auth=await requireApiRepositoryAccess(request,{fresh:true});
  if(auth instanceof Response)return auth;
  try {
    const {runId}=await params;
    const target=codexDeliveryRecoverySchema.parse(await readBoundedJson(request,1024));
    const result=await workflowRuntimeCommand({operation:"runs.codex-delivery",runId,target,
      repositoryId:auth.access.repositoryId,actorId:auth.session.githubId});
    return Response.json(result,{headers:noStoreHeaders});
  } catch(error) { return workflowError(error); }
}
