import {workflowAgentReferences} from "@/lib/workflow-definitions";import {NextResponse} from "next/server";import {z} from "zod";import {requireApiRepositoryAccess} from "@/lib/auth";import {noStoreHeaders} from "@/lib/auth-core";import {persistedAgentDefinitionSchema} from "@/lib/workflow-definitions";import {createWorkflowDefinitionRepository} from "@/lib/workflow-services";import {writeReviewedDefinition} from "@/lib/workflow-definition-updates";import {readBoundedJson,workflowError} from "@/lib/workflow-http";
const update=z.object({definition:persistedAgentDefinitionSchema,fileSha:z.string().min(1).max(100)}).strict();
export async function GET(request:Request,{params}:{params:Promise<{id:string}>}){const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;try{const value=await createWorkflowDefinitionRepository(auth.access).getAgent((await params).id);return value?NextResponse.json(value,{headers:noStoreHeaders}):NextResponse.json({error:"Agent not found",code:"not_found"},{status:404,headers:noStoreHeaders});}catch(error){return workflowError(error);}}
export async function PUT(request:Request,{params}:{params:Promise<{id:string}>}){
 const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;
 try{
  const body=update.parse(await readBoundedJson(request));
  if(body.definition.id!==(await params).id)throw new Error("invalid_json");
  return NextResponse.json(await writeReviewedDefinition(auth.access,"agent",body.definition,body.fileSha),{headers:noStoreHeaders});
 }catch(error){return workflowError(error);}
}
export async function DELETE(request:Request,{params}:{params:Promise<{id:string}>}){const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;try{const body=z.object({fileSha:z.string().min(1).max(100)}).strict().parse(await readBoundedJson(request)),id=(await params).id,repo=createWorkflowDefinitionRepository(auth.access),workflows=await repo.listWorkflows();if(workflows.some(({definition})=>workflowAgentReferences(definition).includes(id)))throw new Error("agent_in_use");await repo.deleteAgent(id,body.fileSha);return new Response(null,{status:204,headers:noStoreHeaders});}catch(error){return workflowError(error);}}
