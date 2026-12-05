import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { withApiMutationOutcome } from "@/lib/api-request";
import { workflowRuntimeCommand } from "@/lib/workflow-services";
import { readBoundedJson, workflowError } from "@/lib/workflow-http";
import { toolDecisionSchema } from "@/adt-runtime/src/runtime-control-contract";

export async function GET(request:Request,{params}:{params:Promise<{runId:string}>}) {
  const auth=await requireApiRepositoryAccess(request);
  if(auth instanceof Response)return auth;
  try{
    const {runId}=await params;
    const result=await workflowRuntimeCommand({operation:"runs.tools",runId,repositoryId:auth.access.repositoryId,actor:auth.session.login,actorId:auth.session.githubId});
    return Response.json(result,{headers:noStoreHeaders});
  }catch(error){return workflowError(error)}
}
export async function POST(request:Request,{params}:{params:Promise<{runId:string}>}) {
  const auth=await requireApiRepositoryAccess(request,{fresh:true});
  if(auth instanceof Response)return auth;
  let decision;
  try{decision=toolDecisionSchema.parse(await readBoundedJson(request,140000));}
  catch(error){
    const failure=workflowError(error);
    return withApiMutationOutcome(new Response(failure.body,{status:409,headers:failure.headers}),"rejected");
  }
  try{
    const {runId}=await params;
    const result=await workflowRuntimeCommand({operation:"runs.tools",runId,repositoryId:auth.access.repositoryId,actor:auth.session.login,actorId:auth.session.githubId,decision});
    return Response.json(result,{headers:noStoreHeaders});
  }catch(error){return workflowError(error)}
}
