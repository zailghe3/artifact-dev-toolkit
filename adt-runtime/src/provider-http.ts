import {RuntimeFailure,type ExecutionFailureCause} from "./provider-execution.ts";
import {Agent,fetch as nodeFetch} from "undici";
import {classifyTransportException} from "./transport-diagnostics.ts";

import type { ResponseSink } from "./response-stream-contract.ts";

export type ProviderBody = Response | Awaited<ReturnType<typeof nodeFetch>>;
export type ProviderHttpDependencies={fetcher?:typeof fetch;timeoutMs?:number;onProviderEntry?:()=>void;responseSink?:ResponseSink;uncertainBodyFailure?:boolean;classifyRejection?:(status:number,body:unknown)=>RuntimeFailure|undefined};
export const record=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==="object"&&!Array.isArray(value);
const fail=(category:string,safeMessage:string,cause:ExecutionFailureCause,upstreamStatus?:number)=>
 new RuntimeFailure(category,safeMessage,{cause,upstreamStatus});
export function providerHttpFailure(status:number){
 const category=status===401?"authentication_failed":status===403?"permission_denied":status===429?"rate_limited":
  [400,404,405,413,415,422].includes(status)?"provider_rejected":"provider_start_ambiguous";
 const message=status===401?"The provider rejected the credential. Check the connection credential.":
  status===403?"The provider denied access. Check the credential’s permissions.":
  status===429?"The provider rate limited the request.":
  status>=500?"The provider returned a server error. Execution may be unconfirmed.":"The provider rejected the HTTP request.";
 return fail(category,message,"http_rejected",status);
}

export function providerTransportFailure(error:unknown, signal:AbortSignal, readOnly=false){
 const cause=signal.aborted?"timeout":classifyTransportException(error).reason;
 const messages:Partial<Record<ExecutionFailureCause,string>>={
  timeout:"The provider request exceeded its deadline.",
  dns_failure:"The provider hostname could not be resolved.",
  connection_refused:"The provider endpoint refused the connection.",
  tls_failure:"The TLS connection to the provider failed.",
  network_connection_lost:"The connection to the provider was lost.",
  aborted:"The provider request was interrupted.",
 };
 return fail(readOnly?(cause==="timeout"?"provider_timeout":"provider_unavailable"):"provider_start_ambiguous",
  messages[cause]??"The provider could not be reached.",cause);
}
/** One mutation, with no retries. The deadline covers headers and body consumption. */
export async function providerPost(url:string,headers:Record<string,string>,body:unknown,timeoutMs:number,expectedStatus:number|undefined,dependencies:ProviderHttpDependencies,consume?:(response:ProviderBody)=>Promise<unknown>){
 // Node fetch's default header deadline is shorter than Anthropic execution.
 const dispatcher=dependencies.fetcher?undefined:new Agent({headersTimeout:timeoutMs+1000,bodyTimeout:timeoutMs+1000});
 const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
 let httpFailure:RuntimeFailure|undefined;
 try{
  return await Promise.race([(async()=>{
   dependencies.onProviderEntry?.();
   let response:Response|Awaited<ReturnType<typeof nodeFetch>>;
   const init={method:"POST",headers,body:JSON.stringify(body),signal:controller.signal,redirect:"manual" as const};
   try{response=dependencies.fetcher?await dependencies.fetcher(url,init):await nodeFetch(url,{...init,dispatcher})}
   catch(error){if(error instanceof RuntimeFailure)throw error;throw providerTransportFailure(error,controller.signal)}
   if(!response.ok){
    if(response.status>=300&&response.status<400){
     void response.body?.cancel().catch(()=>undefined);
     throw fail("provider_start_ambiguous","The provider returned an unexpected redirect.","unexpected_redirect",response.status);
    }
    httpFailure=providerHttpFailure(response.status);
    let rejection:RuntimeFailure|undefined;
    if(dependencies.classifyRejection&&(response.status===400||response.status===404)){
     let payload:unknown,secondaryCause:ExecutionFailureCause|undefined;
     try{payload=await readProviderJson(response,8192,false)}
     catch(error){
      if(!(error instanceof RuntimeFailure)||!error.evidence)throw error;
      secondaryCause=error.evidence.cause;
     }
     rejection=dependencies.classifyRejection(response.status,payload)??httpFailure;
     const evidence=rejection.evidence??httpFailure.evidence!;
     Object.assign(rejection,{evidence:{...evidence,...(secondaryCause?{secondaryCause}:{})}});
    }else await response.body?.cancel().catch(()=>undefined);
    throw rejection??httpFailure;
   }
   if(expectedStatus!==undefined&&response.status!==expectedStatus)throw fail("malformed_response","The provider returned an unexpected HTTP status.","unexpected_http_status",response.status);
   return consume && !response.headers.get("content-type")?.includes("application/json") ? consume(response) : readProviderJson(response,1_100_000,dependencies.uncertainBodyFailure===true);
  })(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(httpFailure??providerTransportFailure(undefined,controller.signal))},dependencies.timeoutMs??timeoutMs)})]);
 }finally{clearTimeout(timer);await dispatcher?.destroy().catch(()=>undefined)}
}

export async function readProviderJson(response:ProviderBody,maxBytes:number,uncertainBodyFailure:boolean,bodyFailureCategory="malformed_response"){
 const oversized=()=>fail("output_too_large","The provider response exceeded the permitted size.","response_too_large",response.status);
 const unreadable=()=>fail(uncertainBodyFailure?"provider_start_ambiguous":bodyFailureCategory,"The provider response body could not be read completely.","response_body_unreadable",response.status);
 if(Number(response.headers.get("content-length"))>maxBytes){void response.body?.cancel().catch(()=>undefined);throw oversized()}
 const openReader=()=>{try{return response.body?.getReader()}catch{throw unreadable()}};
 const reader=openReader();
 if(!reader)throw unreadable();
 const chunks:Uint8Array[]=[];let bytes=0;
 try{for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>maxBytes){void reader.cancel().catch(()=>undefined);throw oversized()}chunks.push(value)}}
 catch(error){if(error instanceof RuntimeFailure)throw error;throw unreadable()}
 finally{reader.releaseLock()}
 try{return JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks))) as unknown}
 catch{throw fail("malformed_response","The provider returned invalid JSON.","response_json_invalid",response.status)}
}
