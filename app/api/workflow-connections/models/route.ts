import { inspectOllamaBrowser } from "@/lib/ollama-browser-admission";
import {NextResponse} from "next/server";
import {z} from "zod";
import {requireApiRepositoryAccess} from "@/lib/auth";
import {noStoreHeaders} from "@/lib/auth-core";
import {readBoundedJson,workflowError} from "@/lib/workflow-http";
import {getProviderModelService} from "@/lib/workflow-services";
import {providerModelDiscoveryFailure,providerModelDiscoverySuccess} from "@/lib/provider-model-diagnostics";
import {PROVIDER_CONNECTION_TYPE_IDS} from "@/lib/provider-connection-types";
const input=z.object({connectionType:z.enum(PROVIDER_CONNECTION_TYPE_IDS),credential:z.string().min(1).max(8192).optional(),configuration:z.unknown().optional()}).strict();
export async function POST(request:Request){const started=Date.now(),auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;try{const providerModelService=await getProviderModelService(auth.access.repositoryId);const {connectionType,credential,configuration}=input.parse(await readBoundedJson(request,12288));if(connectionType==="ollama-browser"){if(credential||configuration!==undefined)throw new Error("configuration_invalid");const local=await inspectOllamaBrowser({...auth,request});if(!local?.connected)throw new Error("ollama_browser_required");return providerModelDiscoverySuccess(connectionType,local.models,started)}const models=await providerModelService.list(connectionType,credential,configuration);return providerModelDiscoverySuccess(connectionType,models,started)}catch(error){return providerModelDiscoveryFailure(error,started)??workflowError(error)}}
