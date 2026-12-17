import {validateWorkflowCatalogue} from "@/lib/workflow-authoring-validation";
import {NextResponse} from "next/server";import {requireApiRepositoryAccess} from "@/lib/auth";import {noStoreHeaders} from "@/lib/auth-core";import {workflowDefinitionSchema} from "@/lib/workflow-definitions";import {createWorkflowDefinitionRepository,listWorkflowConnectionIdentityDescriptors} from "@/lib/workflow-services";import {readBoundedJson,workflowError} from "@/lib/workflow-http";
export async function GET(request:Request){const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;try{return NextResponse.json({workflows:await createWorkflowDefinitionRepository(auth.access).listWorkflows()},{headers:noStoreHeaders});}catch(error){return workflowError(error);}}
export async function POST(request:Request){
 const auth=await requireApiRepositoryAccess(request);
 if(auth instanceof Response)return auth;
 try{
  const definition=workflowDefinitionSchema.parse(await readBoundedJson(request));
  const repo=createWorkflowDefinitionRepository(auth.access);
  const [agents,workflows,connections]=await Promise.all([
   repo.listAgents(),repo.listWorkflows(),listWorkflowConnectionIdentityDescriptors(auth.access),
  ]);
  await validateWorkflowCatalogue(definition,{agents,workflows,connections});
  return NextResponse.json(await repo.createWorkflow(definition),{status:201,headers:noStoreHeaders});
 }catch(error){return workflowError(error,"workflow")}
}
