import { inspectOllamaBrowser } from "@/lib/ollama-browser-admission";
import {NextResponse} from "next/server";
import {z} from "zod";
import {requireApiRepositoryAccess} from "@/lib/auth";
import {noStoreHeaders} from "@/lib/auth-core";
import {readBoundedJson,workflowError} from "@/lib/workflow-http";
import {getProviderModelService} from "@/lib/workflow-services";
import {providerModelDiscoveryFailure,providerModelDiscoverySuccess} from "@/lib/provider-model-diagnostics";
import {createWorkflowConnectionDefinitionRepository} from "@/lib/workflow-services";
import {PROVIDER_CONNECTION_TYPE_IDS} from "@/lib/provider-connection-types";
import {savedProviderModelRequest} from "@/lib/provider-saved-model-discovery";
const input=z.object({connectionType:z.enum(PROVIDER_CONNECTION_TYPE_IDS),configuration:z.unknown().optional()}).strict();
export async function POST(request:Request,{params}:{params:Promise<{connectionKey:string}>}){const started=Date.now(),auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;try{const providerModelService=await getProviderModelService(auth.access.repositoryId);const {connectionType,configuration}=input.parse(await readBoundedJson(request,4096)),key=(await params).connectionKey,repository=createWorkflowConnectionDefinitionRepository(auth.access),{connection,safeConfiguration}=await savedProviderModelRequest(key,connectionType,configuration,repository);if(connectionType==="ollama-browser"){const local=await inspectOllamaBrowser({...auth,request});if(!local?.connected)throw new Error("ollama_browser_required");return providerModelDiscoverySuccess(connectionType,local.models,started)}const models=await providerModelService.listSaved(connection,connectionType,safeConfiguration);return providerModelDiscoverySuccess(connectionType,models,started)}catch(error){return providerModelDiscoveryFailure(error,started)??workflowError(error)}}
