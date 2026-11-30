import { readResponseJson, ResponseJsonError } from "./bounded-json.ts";
import { classifyTransportException, isLocalRuntimeTransportRejection } from "./safe-transport-exception.ts";
import { executionFailureEvidenceSchema, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import {githubHeaders} from "./github-app.ts";

const OWNER=/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO=/^[A-Za-z0-9._-]{1,100}$/;
const BRANCH=/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const NODE_ID=/^[A-Za-z0-9_=-]{8,200}$/;
export type ManagedPullRequest={number:number;url:string;branch:string;baseBranch:string;draft:boolean;state:"open"|"closed"};
type InternalPullRequest=ManagedPullRequest&{nodeId:string};
type Failure="permission_denied"|"not_found"|"conflict"|"rate_limited"|"temporarily_unavailable"|"malformed_response";
export class GitHubPullRequestError extends Error{
 readonly category:Failure;
 readonly executionEvidence?:ExecutionFailureEvidence;
 constructor(category:Failure,evidence?:ExecutionFailureEvidence){
  super(`github_pull_request_${category}`);this.category=category;this.executionEvidence=evidence;
 }
}
function target(owner:string,repo:string,branch:string){if(!OWNER.test(owner)||!REPO.test(repo)||repo==="."||repo===".."||!BRANCH.test(branch))throw new GitHubPullRequestError("not_found");return{owner,repo,branch}}
type PullRequestResponse={value:unknown;status:number;mutation:boolean};
function invalidResponse(observation:PullRequestResponse){
 return new GitHubPullRequestError("malformed_response",{
  cause:"response_schema_invalid",component:"github",upstreamStatus:observation.status,
  outcome:observation.mutation?"unconfirmed":"not_started",
 });
}
function parse(observation:PullRequestResponse,expected:{owner:string;repo:string;branch:string;baseBranch:string;number?:number}):InternalPullRequest{
 const v=observation.value as Record<string,unknown>;
 const head=v?.head as Record<string,unknown>,base=v?.base as Record<string,unknown>;
 if(!Number.isSafeInteger(v?.number)||Number(v.number)<1||expected.number!==undefined&&v.number!==expected.number||
    typeof v.html_url!=="string"||typeof v.draft!=="boolean"||(v.state!=="open"&&v.state!=="closed")||
    head?.ref!==expected.branch||base?.ref!==expected.baseBranch||typeof v.node_id!=="string"||!NODE_ID.test(v.node_id))
  throw invalidResponse(observation);
 let url:URL;
 try{url=new URL(v.html_url)}catch{throw invalidResponse(observation)}
 const expectedPath=`/${expected.owner}/${expected.repo}/pull/${v.number}`.toLowerCase();
 if(url.protocol!=="https:"||url.host!=="github.com"||url.username||url.password||url.search||url.hash||
    url.pathname.toLowerCase()!==expectedPath)throw invalidResponse(observation);
 return{number:Number(v.number),url:url.toString(),branch:expected.branch,baseBranch:expected.baseBranch,draft:v.draft,state:v.state,nodeId:v.node_id};
}
function category(status:number):Failure{return status===401||status===403?"permission_denied":status===404?"not_found":status===409||status===422?"conflict":status===429?"rate_limited":status>=500?"temporarily_unavailable":"malformed_response"}
async function request(fetcher:typeof fetch,url:string,token:string,init:RequestInit={}){
 const mutation=Boolean(init.method&&init.method!=="GET");
 let response:Response;
 try{response=await fetcher(url,{...init,redirect:"manual",headers:{...githubHeaders(token),"content-type":"application/json",...init.headers}})}
 catch(error){
  const transport=classifyTransportException(error);
  const evidence=executionFailureEvidenceSchema.safeParse({
   cause:transport.reason,component:"github",outcome:mutation&&!isLocalRuntimeTransportRejection(transport.reason)?"unconfirmed":"not_started",
  }).data;
  throw new GitHubPullRequestError("temporarily_unavailable",evidence);
 }
 if(!response.ok){
  void response.body?.cancel().catch(()=>undefined);
  throw new GitHubPullRequestError(category(response.status),{
   cause:`github_pull_request_${category(response.status)}`,component:"github",upstreamStatus:response.status,
   outcome:mutation?(response.status<400||response.status===408||response.status>=500?"unconfirmed":"failed"):"not_started",
  });
 }
 try{return {value:await readResponseJson(response,2_097_152),status:response.status,mutation}}
 catch(error){throw new GitHubPullRequestError("malformed_response",{
  cause:error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable",
  component:"github",upstreamStatus:response.status,outcome:mutation?"unconfirmed":"not_started",
 })}
}
function safe(value:InternalPullRequest):ManagedPullRequest{return{number:value.number,url:value.url,branch:value.branch,baseBranch:value.baseBranch,draft:value.draft,state:value.state}}
export class GitHubPullRequestClient{
 private fetcher:typeof fetch;
 constructor(fetcher:typeof fetch=fetch){this.fetcher=fetcher}
 private async transition(current:InternalPullRequest,draft:boolean,token:string){
  if(current.draft===draft)return current;
  const field=draft?"convertPullRequestToDraft":"markPullRequestReadyForReview";
  const query=`mutation($id:ID!){${field}(input:{pullRequestId:$id}){pullRequest{id isDraft}}}`;
  const observation=await request(this.fetcher,"https://api.github.com/graphql",token,{
   method:"POST",body:JSON.stringify({query,variables:{id:current.nodeId}}),
  });
  const raw=observation.value as Record<string,unknown>,data=raw?.data as Record<string,unknown>;
  const payload=data?.[field] as Record<string,unknown>,pullRequest=payload?.pullRequest as Record<string,unknown>;
  if(pullRequest?.id===current.nodeId&&pullRequest.isDraft===draft)return{...current,draft};
  const errors=raw?.errors;
  if(Array.isArray(errors)&&errors.length){
   const codes=errors.map(value=>(value as {extensions?:{type?:unknown;code?:unknown}})?.extensions?.type??
    (value as {extensions?:{code?:unknown}})?.extensions?.code);
   const rejected=(category:"rate_limited"|"permission_denied")=>new GitHubPullRequestError(category,{
    cause:`github_pull_request_${category}`,component:"github",upstreamStatus:observation.status,outcome:"unconfirmed",
   });
   if(codes.some(value=>value==="RATE_LIMITED"||value==="RATE_LIMIT"))throw rejected("rate_limited");
   if(codes.some(value=>value==="FORBIDDEN"||value==="UNAUTHORIZED"))throw rejected("permission_denied");
  }
  throw invalidResponse(observation);
 }
 async find(input:{owner:string;repo:string;branch:string;baseBranch:string;token:string}){
  const t=target(input.owner,input.repo,input.branch),url=new URL(`https://api.github.com/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}/pulls`);
  url.searchParams.set("state","open");
  url.searchParams.set("head",`${t.owner}:${t.branch}`);
  url.searchParams.set("base",input.baseBranch);
  const observation=await request(this.fetcher,url.toString(),input.token),{value}=observation;
  if(!Array.isArray(value)||value.length>100)throw invalidResponse(observation);
  return value.length?parse({...observation,value:value[0]},input):undefined;
 }
 async create(input:{owner:string;repo:string;branch:string;baseBranch:string;title:string;body:string;draft:boolean;token:string}){
  const t=target(input.owner,input.repo,input.branch);
  if(!input.title.trim()||input.title.length>256||input.body.length>65536)throw new GitHubPullRequestError("malformed_response");
  const observation=await request(this.fetcher,`https://api.github.com/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}/pulls`,
   input.token,{method:"POST",body:JSON.stringify({title:input.title.trim(),body:input.body,head:t.branch,base:input.baseBranch,draft:input.draft})});
  return safe(parse(observation,input));
 }
 async update(input:{owner:string;repo:string;branch:string;baseBranch:string;number:number;title:string;body:string;draft:boolean;token:string}){
  const t=target(input.owner,input.repo,input.branch);
  if(!Number.isSafeInteger(input.number)||input.number<1||!input.title.trim()||input.title.length>256||input.body.length>65536)
   throw new GitHubPullRequestError("malformed_response");
  const url=`https://api.github.com/repos/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}/pulls/${input.number}`;
  const current=parse(await request(this.fetcher,url,input.token),input);
  const observation=await request(this.fetcher,url,input.token,{method:"PATCH",body:JSON.stringify({title:input.title.trim(),body:input.body})});
  const updated=parse(observation,input);
  if(updated.nodeId!==current.nodeId)throw invalidResponse(observation);
  try{return safe(await this.transition(updated,input.draft,input.token))}
  catch(error){
   if(error instanceof GitHubPullRequestError&&error.executionEvidence)
    throw new GitHubPullRequestError(error.category,{...error.executionEvidence,outcome:"unconfirmed"});
   throw error;
  }
 }
 async createOrUpdate(input:{owner:string;repo:string;branch:string;baseBranch:string;title:string;body:string;draft:boolean;token:string}){const existing=await this.find(input);return existing?{pullRequest:await this.update({...input,number:existing.number}),created:false}:{pullRequest:await this.create(input),created:true}}
}
