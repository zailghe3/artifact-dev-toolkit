import {z} from "zod";
import type {KnowledgeDocument} from "./advisor-knowledge.ts";
import {GitHubKnowledgeRepository} from "./advisor-knowledge-repository.ts";
import {createHash} from "node:crypto";
import {publishClaimedKnowledge,type KnowledgeProposalStore,type KnowledgeActor} from "./advisor-knowledge-proposals.ts";
import {DEFAULT_ARTIFACT_ROOT} from "./artifact-contract.ts";
import {getRepositoryAuthorizationConfig,type RepositoryAccessContext} from "./repository-authorization.ts";
import {workflowRuntimeCommand} from "./workflow-services.ts";
import type {RunRepositoryContext} from "./workflow-storage.ts";
import {knowledgeExecutionEvidence,knowledgeFailureSchema,type KnowledgeFailure} from "../adt-runtime/src/knowledge-search-contract.ts";
import {knowledgeRuntimeFailure} from "./advisor-knowledge-http.ts";
import {RuntimeManagementError} from "./runtime-service-client.ts";
export function knowledgeRepositoryContext(access:RepositoryAccessContext):RunRepositoryContext{
 const config=getRepositoryAuthorizationConfig();
 if(config.owner.toLowerCase()!==access.owner.toLowerCase()||config.repo.toLowerCase()!==access.repo.toLowerCase())throw Error("permission_denied");
 return {repositoryId:access.repositoryId,installationId:access.installationId,owner:access.owner,repository:access.repo,branch:config.branch,root:DEFAULT_ARTIFACT_ROOT};
}
export function createKnowledgeRepository(access:RepositoryAccessContext){return new GitHubKnowledgeRepository(knowledgeRepositoryContext(access),access.installationCredentialProvider)}
export async function createKnowledgeProposalStore(access:RepositoryAccessContext,actor:KnowledgeActor){
 const scope=knowledgeRepositoryContext(access),sessionActor={...actor,sessionId:createHash("sha256").update(actor.sessionId).digest("hex")};
 const call=<T>(method:"get"|"list"|"save"|"review"|"claim"|"finish"|"discard",...args:unknown[])=>
  workflowRuntimeCommand<T>({operation:"knowledge",method,scope,repositoryId:access.repositoryId,actor:sessionActor,arguments:args});
 const store:Pick<KnowledgeProposalStore,"get"|"list"|"save"|"review"|"claimPublication"|"finishPublication"|"discard">={
  get:id=>call("get",id),discard:(id,revision)=>call("discard",id,revision),list:()=>call("list"),save:input=>call("save",input),review:(id,revision)=>call("review",id,revision),
  claimPublication:(id,revision,token)=>call("claim",id,revision,token),finishPublication:(id,result)=>call("finish",id,result),
 };
 const publish:KnowledgeProposalStore["publish"]=(...args)=>publishClaimedKnowledge(store,...args);
 return {...store,publish};
}

const overlapEntry=z.object({metadata:z.object({id:z.string(),title:z.string(),status:z.string(),stage:z.string().optional(),verifiedAt:z.string().optional()}),
 fileSha:z.string(),revision:z.string(),excerpt:z.string(),applicability:z.string().optional(),
 lifecycle:z.object({effectiveStatus:z.string(),warnings:z.array(z.string())}).optional()});
const overlapSchema=z.object({results:z.array(overlapEntry).max(8),retrieval:z.object({failure:knowledgeFailureSchema.optional()}).optional()});
export type KnowledgeOverlap=z.infer<typeof overlapSchema>["results"][number];

export async function knowledgeOverlap(access:RepositoryAccessContext,document:KnowledgeDocument):Promise<{overlap:KnowledgeOverlap[];overlapFailure?:KnowledgeFailure}>{
 const scope=knowledgeRepositoryContext(access);
 const source=createKnowledgeRepository(access);
 const exact=await source.search({id:document.metadata.id},true);
 const query={query:document.metadata.title.slice(0,120),limit:8,includeHistorical:true};
 let result:unknown,failure:KnowledgeFailure|undefined;
 try {result=await workflowRuntimeCommand({operation:"knowledge.search",repositoryId:scope.repositoryId,scope,query});}
 catch(error){
  if(error instanceof RuntimeManagementError&&error.code==="permission_denied")throw error;
  failure=knowledgeRuntimeFailure(error);
  try{result=await source.search(query)}catch(secondary){
   failure={...failure,secondaryCause:failure.secondaryCause??knowledgeRuntimeFailure(secondary).cause};
   if(!("available" in exact&&exact.available)){
    const executionEvidence=knowledgeExecutionEvidence(failure);
    throw Object.assign(Error("knowledge_unavailable"),{executionEvidence});
   }
   result={results:[]};
  }
 }
 const verified=overlapSchema.parse(result);
 const matches=verified.results.filter(entry=>entry.metadata.id!==document.metadata.id);
 if("available" in exact&&exact.available&&"body" in exact){
  matches.unshift(overlapEntry.parse({...exact,excerpt:exact.body.replace(/\s+/g," ").slice(0,240)}));
 }
 return {overlap:matches.slice(0,8),overlapFailure:failure??verified.retrieval?.failure??
  ("relationshipFailure" in exact?exact.relationshipFailure:undefined)};
}
