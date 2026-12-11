import { ollamaTextStream } from "./provider-stream-frames.ts";
import { withDirectOllama } from "./ollama-direct.ts";
import type {OllamaExecutionRequest} from "./protocol.ts";
import {type OllamaConfiguration} from "./ollama-configuration.ts";
import {boundedProviderOutput,RuntimeFailure} from "./provider-execution.ts";
import {providerHttpFailure,providerPost,providerTransportFailure,readProviderJson,record,type ProviderHttpDependencies} from "./provider-http.ts";

const fail=(category:string)=>category==="malformed_response"
 ?new RuntimeFailure(category,"Ollama returned a response in an unexpected format.",{cause:"response_schema_invalid"})
 :new RuntimeFailure(category,"Ollama rejected the connection configuration.");
function auth(configuration:OllamaConfiguration,credential:string):Record<string,string>{
 if(configuration.authMode==="none"){if(credential)throw fail("configuration_invalid");return{}}
 if(!credential||credential.length>8192)throw fail("configuration_invalid");
 return{authorization:`Bearer ${credential}`};
}
export async function executeOllama(request:OllamaExecutionRequest,credential:string,dependencies:ProviderHttpDependencies={}){
 return withDirectOllama(request.configuration, request.options.executionTimeoutSeconds * 1000, dependencies, async (configuration, dependencies) => {
 const value=await providerPost(configuration.baseUrl+"/api/chat",{"content-type":"application/json",...auth(configuration,credential)},{model:request.model,messages:[{role:"system",content:request.instructions},{role:"user",content:request.input}],stream:Boolean(dependencies.responseSink),...(request.outputSchema?{format:request.outputSchema}:{}),options:{num_predict:request.options.maxOutputTokens}},request.options.executionTimeoutSeconds*1000,200,{...dependencies,uncertainBodyFailure:true,classifyRejection:ollamaChatRejection},dependencies.responseSink ? ollamaTextStream(dependencies.responseSink) : undefined);
 if(!record(value)||!record(value.message)||typeof value.message.content!=="string")throw fail("malformed_response");
 return boundedProviderOutput(value.message.content);
 });
}
export function parseOllamaModels(value:unknown):string[]{
 if(!record(value)||!Array.isArray(value.models)||value.models.length>256)throw fail("malformed_response");
 const names=value.models.map(item=>{if(!record(item)||typeof item.model!=="string"||!item.model.length||item.model.length>120||item.model!==item.model.trim()||/[\s\x00-\x1f\x7f]/.test(item.model))throw fail("malformed_response");return item.model});
 return [...new Set(names)].sort();
}
/** Read-only commissioning: uncertainty never implies an admitted chat execution. */
export async function discoverOllamaModels(configuration:OllamaConfiguration,credential:string,dependencies:ProviderHttpDependencies={}){
 const timeoutMs=dependencies.timeoutMs??15_000,controller=new AbortController();
 return withDirectOllama(configuration, timeoutMs, dependencies, async (safe, { fetcher }) => {
 const headers=auth(safe,credential);let timer:ReturnType<typeof setTimeout>|undefined;
 try{return await Promise.race([(async()=>{
  let response:Response;
  try{const init={method:"GET",headers,redirect:"error" as const,signal:controller.signal};response=await fetcher!(safe.baseUrl+"/api/tags",init)}
  catch(error){throw providerTransportFailure(error,controller.signal,true)}
  if(response.status>=300&&response.status<400){
   void response.body?.cancel().catch(()=>undefined);
   throw new RuntimeFailure("provider_unavailable","The Ollama endpoint returned an unexpected redirect.",{cause:"unexpected_redirect"});
  }
  if(!response.ok){
   void response.body?.cancel().catch(()=>undefined);
   const rejected=providerHttpFailure(response.status);
   if(response.status>=500)throw new RuntimeFailure("provider_unavailable","Ollama returned a server error.",rejected.evidence);
   if(rejected.category==="provider_start_ambiguous")throw new RuntimeFailure("provider_rejected","Ollama rejected model discovery.",rejected.evidence);
   throw rejected;
  }
  return parseOllamaModels(await readProviderJson(response,1_100_000,false,"provider_unavailable"));
 })(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(providerTransportFailure(undefined,controller.signal,true))},timeoutMs)})])}finally{clearTimeout(timer);}
 });
}

export function ollamaChatRejection(status:number,body:unknown){
 if(!record(body)||typeof body.error!=="string")return;
 if(status===404&&/^model ['"].+['"] not found(?:$|[,])/i.test(body.error))
  return new RuntimeFailure("model_unavailable","The selected model is unavailable on the Ollama endpoint. Load the available models for this connection.");
 if(status===400&&/^(?:model ['"].+['"]|[^ ]+) does not support tools[.!]?$/i.test(body.error))
  return new RuntimeFailure("tool_proposals_unsupported","Ollama reported that the selected model does not support tools. Select another model or remove tool grants for this block.");
}

export async function ollamaModelCapability(baseUrl:string,headers:Record<string,string>,model:string,timeoutMs:number,dependencies:ProviderHttpDependencies,capability:"tools"|"vision"|"local"):Promise<"supported"|"unsupported"|"unknown">{
 const unavailable=new RuntimeFailure("metadata_unavailable","The Ollama endpoint did not provide capability metadata.");
 const info=await providerPost(baseUrl+"/api/show",headers,{model},timeoutMs,200,{
  ...dependencies,onProviderEntry:undefined,
  classifyRejection:(status,body)=>ollamaChatRejection(status,body)??(status===404?unavailable:undefined),
 }).catch((error:unknown)=>{if(error!==unavailable||capability==="local")throw error});
 if (capability === "local") {
  if (!record(info)) return "unknown";
  return info.remote_host || info.remote_model ? "unsupported" : "supported";
 }
 const capabilities=record(info)?info.capabilities:undefined;
 if(!Array.isArray(capabilities)||capabilities.some(value=>typeof value!=="string"))return "unknown";
 return capabilities.includes(capability)?"supported":"unsupported";
}


export const ollamaToolCapability = (baseUrl: string, headers: Record<string, string>, model: string, timeoutMs: number,
 dependencies: ProviderHttpDependencies) => ollamaModelCapability(baseUrl, headers, model, timeoutMs, dependencies, "tools");

export async function ollamaVisionAvailable(configuration: unknown, credential: string | undefined, model: string,
 dependencies: ProviderHttpDependencies = {}) {
 return withDirectOllama(configuration, 5_000, dependencies, async (config, dependencies) => (await ollamaModelCapability(config.baseUrl, {
  "content-type": "application/json",
  ...(config.authMode === "bearer" ? { authorization: `Bearer ${credential}` } : {}),
 }, model, 5_000, dependencies, "vision")) === "supported");
}
