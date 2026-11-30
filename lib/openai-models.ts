import type {ExecutionFailureEvidence} from "../adt-runtime/src/provider-execution.ts";
import {readResponseJson,ResponseJsonError} from "./bounded-json.ts";
import {classifyTransportException} from "./safe-transport-exception.ts";

export const OPENAI_MODELS_URL="https://api.openai.com/v1/models";
export type OpenAIModelFailure="authentication_failed"|"permission_denied"|"rate_limited"|"provider_unavailable"|"provider_timeout"|"provider_request_rejected"|"malformed_response";

export class OpenAIModelError extends Error{
 readonly code:OpenAIModelFailure;
 readonly httpStatus?:number;
 readonly executionEvidence?:ExecutionFailureEvidence;
 constructor(code:OpenAIModelFailure,httpStatus?:number,executionEvidence?:ExecutionFailureEvidence){
  super(code);
  this.code=code;
  this.httpStatus=httpStatus;
  this.executionEvidence=executionEvidence;
 }
}

export async function listOpenAIModels(credential:string,fetcher:typeof fetch=fetch,timeoutMs=10_000){
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeoutMs);
 const failure=(code:OpenAIModelFailure,cause:ExecutionFailureEvidence["cause"],status?:number)=>
  new OpenAIModelError(code,code==="provider_request_rejected"?status:undefined,
   {cause,operation:"provider_discovery",...(status!==undefined?{upstreamStatus:status}:{})});
 try{
  let response:Response;
  try{
   response=await fetcher(OPENAI_MODELS_URL,{method:"GET",headers:{authorization:`Bearer ${credential}`,accept:"application/json"},
    signal:controller.signal,redirect:"manual"});
  }catch(error){
   const {reason}=classifyTransportException(error);
   const timedOut=controller.signal.aborted||reason==="timeout"||error instanceof DOMException&&error.name==="AbortError";
   throw failure(timedOut?"provider_timeout":"provider_unavailable",timedOut?"timeout":reason);
  }
  const {status}=response;
  if(!response.ok){
   void response.body?.cancel().catch(()=>undefined);
   const code=status===401?"authentication_failed":status===403?"permission_denied":status===429?"rate_limited":
    status>=500?"provider_unavailable":"provider_request_rejected";
   throw failure(code,"http_rejected",status);
  }
  let body:unknown;
  try{body=await readResponseJson(response,1_048_576)}
  catch(error){
   if(controller.signal.aborted)throw failure("provider_timeout","timeout",status);
   throw failure("malformed_response",error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable",status);
  }
  if(!body||typeof body!=="object"||!("data" in body)||!Array.isArray(body.data))throw failure("malformed_response","response_schema_invalid",status);
  const ids=body.data.map(item=>item&&typeof item==="object"&&"id" in item&&typeof item.id==="string"?item.id.trim():"")
   .filter(id=>id.length>0&&id.length<=120&&!/[\u0000-\u001f\u007f]/.test(id));
  return [...new Set(ids)].sort((a,b)=>a.localeCompare(b));
 }finally{
  clearTimeout(timer);
 }
}

export async function validateOpenAIModel(credential:string,model:string,fetcher:typeof fetch=fetch){
 if(!(await listOpenAIModels(credential,fetcher)).includes(model))throw new Error("model_unavailable");
}
