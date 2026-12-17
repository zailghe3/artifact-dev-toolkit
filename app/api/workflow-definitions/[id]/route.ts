import {writeReviewedDefinition} from "@/lib/workflow-definition-updates";
import {NextResponse} from "next/server";import {z} from "zod";import {requireApiRepositoryAccess} from "@/lib/auth";import {noStoreHeaders} from "@/lib/auth-core";import {workflowDefinitionSchema} from "@/lib/workflow-definitions";import {createWorkflowDefinitionRepository} from "@/lib/workflow-services";import {readBoundedJson,workflowError} from "@/lib/workflow-http";
const update=z.object({definition:workflowDefinitionSchema,fileSha:z.string().min(1).max(100)}).strict();
export async function GET(request:Request,{params}:{params:Promise<{id:string}>}){const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;try{const value=await createWorkflowDefinitionRepository(auth.access).getWorkflow((await params).id);return value?NextResponse.json(value,{headers:noStoreHeaders}):NextResponse.json({error:"Workflow not found",code:"not_found"},{status:404,headers:noStoreHeaders});}catch(error){return workflowError(error);}}
export async function PUT(request:Request,{params}:{params:Promise<{id:string}>}){
 const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;
 try{
  const body=update.parse(await readBoundedJson(request));
  if(body.definition.id!==(await params).id)throw new Error("invalid_json");
  return NextResponse.json(await writeReviewedDefinition(auth.access,"workflow",body.definition,body.fileSha),{headers:noStoreHeaders});
 }catch(error){return workflowError(error,"workflow");}
}
export async function DELETE(request:Request,{params}:{params:Promise<{id:string}>}){const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;try{const body=z.object({fileSha:z.string().min(1).max(100)}).strict().parse(await readBoundedJson(request));await createWorkflowDefinitionRepository(auth.access).deleteWorkflow((await params).id,body.fileSha);return new Response(null,{status:204,headers:noStoreHeaders});}catch(error){return workflowError(error);}}
