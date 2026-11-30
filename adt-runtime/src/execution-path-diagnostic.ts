import {z} from "zod";
import {PROTOCOL_VERSION} from "./protocol.js";
import {postgresFailureCauseSchema,RuntimeFailure,type ExecutionFailureCause} from "./provider-execution.js";
import {readProviderJson} from "./provider-http.js";
import {classifyTransportException} from "./transport-diagnostics.js";

export const EXECUTION_PATH_DIAGNOSTIC_PATH="/v1/diagnostics/execution-path",EXECUTION_PATH_DIAGNOSTIC_CAPABILITY="diagnostic:execution-path";
export const EXECUTION_PATH_EVIDENCE_CAPABILITY="diagnostic:execution-path:evidence";
const targetSchema=z.object({url:z.string().min(1).max(2048),authority:z.string().min(1).max(4096)}).strict();
export const executionPathDiagnosticSchema=z.object({protocolVersion:z.literal(PROTOCOL_VERSION),capability:z.enum([EXECUTION_PATH_DIAGNOSTIC_CAPABILITY,EXECUTION_PATH_EVIDENCE_CAPABILITY]),requestId:z.string().regex(/^[A-Za-z0-9:_-]{1,256}$/),targets:z.object({checkpoint:targetSchema.optional(),"graph-node":targetSchema.optional(),"artifact-search":targetSchema.optional()}).strict()}).strict();
export type ExecutionPathTarget="checkpoint"|"graph-node"|"artifact-search";
export type ExecutionPathResult={target:ExecutionPathTarget;configured:boolean;endpoint?:string;responseReceived:boolean;authorityAccepted:boolean|null;backendAvailable:boolean|null;httpStatus?:number;elapsedMs:number;cause?:ExecutionFailureCause;failureCode?:"timeout"|"network_error"|"http_401"|"http_403"|"http_409"|"http_503"|"malformed_response"|"authority_rejected"|"backend_unavailable"};
function endpoint(value:string){const url=new URL(value);if(url.username||url.password||url.search||url.hash||value.length>2048||url.protocol!=="https:"&&!['localhost','127.0.0.1','::1'].includes(url.hostname))throw new Error("invalid_url");return `${url.host}${url.pathname}`}
const gatewayResponseSchema=z.object({
 ok:z.boolean(),authorityAccepted:z.boolean().optional(),backendAvailable:z.boolean().optional(),
 code:z.string().max(64).optional(),cause:postgresFailureCauseSchema.optional(),
});

export async function diagnoseExecutionPathTarget(
 target:ExecutionPathTarget,value:{url:string;authority:string},fetcher:typeof fetch=fetch,
):Promise<ExecutionPathResult>{
 const started=Date.now();
 let display:string|undefined,response:Response|undefined;
 const result=(fields:Partial<ExecutionPathResult>):ExecutionPathResult=>({
  target,configured:true,responseReceived:response!==undefined,authorityAccepted:null,backendAvailable:null,
  elapsedMs:Date.now()-started,...(display?{endpoint:display}:{}),...(response?{httpStatus:response.status}:{}),...fields,
 });
 try{display=endpoint(value.url)}
 catch{return result({failureCode:"network_error",cause:"runtime_url_invalid"})}
 const signal=AbortSignal.timeout(5_000);
 try{
  response=await fetcher(value.url,{method:"POST",redirect:"manual",signal,
   headers:{"content-type":"application/json",authorization:`Bearer ${value.authority}`},
   body:JSON.stringify({operation:"execution-path-diagnostic",target})});
 }catch(error){
  const cause=signal.aborted?"timeout":classifyTransportException(error).reason;
  return result({failureCode:cause==="timeout"||cause==="aborted"?"timeout":"network_error",cause});
 }
 const status=response.status;
 if(status>=300&&status<400){
  void response.body?.cancel().catch(()=>undefined);
  return result({failureCode:"malformed_response",cause:"unexpected_redirect"});
 }
 const httpFailure=status===401?"authority_rejected":status===403?"http_403":status===409?"http_409":status===503?"http_503":undefined;
 let body:unknown;
 try{body=await readProviderJson(response,2048,false)}
 catch(error){
  const cause=signal.aborted?"timeout":error instanceof RuntimeFailure?error.evidence?.cause:"response_body_unreadable";
  return result({failureCode:httpFailure??"malformed_response",cause});
 }
 const parsed=gatewayResponseSchema.safeParse(body);
 if(!parsed.success)return result({failureCode:httpFailure??"malformed_response",cause:"response_schema_invalid"});
 const wire=parsed.data;
 if(wire.ok!==response.ok||response.ok&&(wire.authorityAccepted===false||wire.backendAvailable===false))
  return result({failureCode:httpFailure??"malformed_response",cause:"response_fields_inconsistent"});
 const denied=status===401;
 const backendFailed=status===503&&wire.code==="backend_unavailable";
 const failureCode=backendFailed?"backend_unavailable":httpFailure??(response.ok?undefined:"malformed_response");
 return result({
  authorityAccepted:denied?false:wire.authorityAccepted??(response.ok?true:null),
  backendAvailable:wire.backendAvailable??null,
  ...(failureCode?{failureCode,cause:(backendFailed&&wire.authorityAccepted===true&&wire.backendAvailable===false?wire.cause:undefined)??"http_rejected"}:{}),
 });
}
export async function diagnoseExecutionPath(request:z.infer<typeof executionPathDiagnosticSchema>,fetcher:typeof fetch=fetch){const entries=Object.entries(request.targets) as Array<[ExecutionPathTarget,{url:string;authority:string}]>;return Promise.all(entries.map(([target,value])=>diagnoseExecutionPathTarget(target,value,fetcher)))}
