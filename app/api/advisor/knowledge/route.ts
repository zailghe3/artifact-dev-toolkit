import {requireApiRepositoryAccess} from "@/lib/auth";
import {adtDataArgumentSchemas} from "@/lib/adt-data-contract";
import {workflowRuntimeCommand} from "@/lib/workflow-services";
import {createKnowledgeRepository,knowledgeRepositoryContext} from "@/lib/advisor-knowledge-services";
import {knowledgeError,knowledgeRuntimeFailure} from "@/lib/advisor-knowledge-http";
import {RuntimeManagementError} from "@/lib/runtime-service-client";
import {classifyKnowledgeFailure} from "../../../../adt-runtime/src/knowledge-search-contract";
import {noStoreHeaders} from "@/lib/auth-core";
export async function GET(request:Request){
 const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;
 try{
  const p=new URL(request.url).searchParams;
  const query=adtDataArgumentSchemas.adt_advisor_knowledge_search.parse(Object.fromEntries([...p.entries()].map(([key,value])=>[key,key==="offset"||key==="limit"?Number(value):key==="tags"?value.split(","):key==="includeHistorical"&&["true","false"].includes(value)?value==="true":value])));
  const scope=knowledgeRepositoryContext(auth.access);
  let result;
  try {
   result=await workflowRuntimeCommand({operation:"knowledge.search",repositoryId:scope.repositoryId,scope,query});
  } catch (error) {
   if(error instanceof RuntimeManagementError&&error.code==="permission_denied")return knowledgeError(error);
   const failure=knowledgeRuntimeFailure(error);
   try {
    result={...await createKnowledgeRepository(auth.access).search(query,true),retrieval:{mode:"lexical",semantic:"runtime_unavailable",failure}};
   } catch(fallbackError) {
    return knowledgeError(error,classifyKnowledgeFailure(fallbackError,"repository","knowledge_repository_read_failed").cause);
   }
  }
  return Response.json(result,{headers:noStoreHeaders});
 }catch(error){return knowledgeError(error)}
}
