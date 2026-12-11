import { nodeSkillSelectionsSchema } from "../../../adt-runtime/src/skill-contract.ts";
import { fileSelections } from "../../../adt-runtime/src/file-contract.ts";
import {NextResponse} from "next/server";
import {z} from "zod";
import {requireApiRepositoryAccess} from "@/lib/auth";
import {noStoreHeaders} from "@/lib/auth-core";
import {getWorkflowRunStorage} from "@/lib/workflow-services";
import {readBoundedJson,workflowError} from "@/lib/workflow-http";
import {launchWorkflowRun} from "@/lib/workflow-run-admission";
const listLimit=z.coerce.number().int().min(1).max(100);
const start=z.object({workflowId:z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),initialInput:z.string().max(65536),files:fileSelections.optional(),skillSelections:nodeSkillSelectionsSchema.optional(),fileContextAcknowledged:z.literal(true).optional(),idempotencyKey:z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/)}).strict();
export async function GET(request:Request){const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;try{const limit=listLimit.parse(new URL(request.url).searchParams.get("limit")??25);return NextResponse.json({runs:await (await getWorkflowRunStorage(auth.access.repositoryId)).listRuns(limit)},{headers:noStoreHeaders});}catch(error){return workflowError(error);}}
export async function POST(request:Request){const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;try{return await launchWorkflowRun(auth.access,start.parse(await readBoundedJson(request,128 * 1024)),undefined,{...auth,request})}catch(error){return workflowError(error)}}
