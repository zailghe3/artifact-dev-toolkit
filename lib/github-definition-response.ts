import {z} from "zod";
import type {ExecutionFailureCause,ExecutionFailureEvidence} from "../adt-runtime/src/provider-execution.ts";
import {readResponseJson,ResponseJsonError} from "./bounded-json.ts";
import {GitHubRequestTimeoutError,withGitHubDeadline} from "./github-request.ts";
import {classifyTransportException} from "./safe-transport-exception.ts";

type RequestDefinition=(path:string,init?:RequestInit)=>Promise<Response>;
type DefinitionCode="definition_repository_unavailable"|"connection_repository_unavailable"|
 "connection_repository_mutation_uncertain"|"malformed_connection_definition"|"malformed_connection_repository"|
 "mcp_endpoint_invalid"|"mcp_definition_invalid"|"knowledge_unavailable"|"knowledge_publish_uncertain"|
 "proposal_evidence_unavailable"|"conversation_historical_reference_unavailable";

export class GitHubDefinitionFailure extends Error {
 readonly code:DefinitionCode;
 readonly executionEvidence:ExecutionFailureEvidence;
 constructor(code:DefinitionCode,cause:ExecutionFailureCause,mutation:boolean,status?:number){
  super(code);
  this.code=code;
  this.executionEvidence={component:"github",operation:mutation?"repository_definition_write":"repository_definition_read",
   cause,...(status!==undefined?{upstreamStatus:status}:{}),...(mutation?{outcome:"unconfirmed"}:{})};
 }
}

export function observeGitHubDefinitionRequests(request:RequestDefinition,
 readCode:DefinitionCode="definition_repository_unavailable",writeCode:DefinitionCode=readCode):RequestDefinition{
 return async(path,init)=>{
  const mutation=init?.method!==undefined&&init.method!=="GET";
  const code=mutation?writeCode:readCode;
  let response:Response;
  try{
   response=await withGitHubDeadline(signal=>request(path,{...init,signal,redirect:"manual"}),undefined,init?.signal??undefined);
  }catch(error){
   throw new GitHubDefinitionFailure(code,error instanceof GitHubRequestTimeoutError?"timeout":classifyTransportException(error).reason,mutation);
  }
  if(response.ok||response.status===404||mutation&&[409,422].includes(response.status))return response;
  void response.body?.cancel().catch(()=>undefined);
  throw new GitHubDefinitionFailure(code,"http_rejected",mutation,response.status);
 };
}

const fileReceipt=z.object({content:z.string(),sha:z.string().min(1).max(128)});
const entriesReceipt=z.array(z.object({name:z.string().min(1).max(300),path:z.string().min(1).max(1024)}));
const writeReceipt=z.object({content:z.object({sha:z.string().min(1).max(128)})});

export async function githubDefinitionJson<T>(response:Response,schema:{safeParse(value:unknown):{success:true;data:T}|{success:false}},
 code:DefinitionCode="definition_repository_unavailable",mutation=false,maxBytes=2_100_000):Promise<T>{
 let value:unknown;
 try{value=await readResponseJson(response,maxBytes)}
 catch(error){
  throw new GitHubDefinitionFailure(code,error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable",mutation,response.status);
 }
 const parsed=schema.safeParse(value);
 if(!parsed.success)throw new GitHubDefinitionFailure(code,"response_schema_invalid",mutation,response.status);
 return parsed.data;
}
export const githubDefinitionFile=(response:Response,code?:DefinitionCode)=>githubDefinitionJson(response,fileReceipt,code);
export const githubDefinitionEntries=(response:Response,code?:DefinitionCode)=>githubDefinitionJson(response,entriesReceipt,code);
export const githubDefinitionWrite=(response:Response)=>githubDefinitionJson(response,writeReceipt,undefined,true);

export function parseStoredGitHubDefinition<T>(input:string,parse:(value:string)=>T,code:DefinitionCode="definition_repository_unavailable"):T{
 try{return parse(Buffer.from(input.replace(/\s/g,""),"base64").toString("utf8"))}
 catch(error){
  if(error instanceof Error&&error.message==="mcp_endpoint_invalid")throw new GitHubDefinitionFailure(error.message,"mcp_endpoint_invalid",false);
  if(error instanceof Error&&error.message==="mcp_definition_invalid")throw new GitHubDefinitionFailure(error.message,"response_schema_invalid",false);
  throw new GitHubDefinitionFailure(code,error instanceof SyntaxError?"response_json_invalid":"response_schema_invalid",false);
 }
}
