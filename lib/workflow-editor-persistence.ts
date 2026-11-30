import {apiRequest,invalidApiResponse} from "./api-request.ts";
import type {WorkflowDefinitionV2} from "./workflow-definitions.ts";
import type {WorkflowLayoutV1} from "./workflow-layout.ts";

type Fetcher=(input:string,init:RequestInit)=>Promise<Response>;

export async function persistWorkflowSemantics(fetcher:Fetcher,definition:WorkflowDefinitionV2,fileSha?:string){
 const existing=Boolean(fileSha),body=await apiRequest<{fileSha?:string}>(existing?`/api/workflow-definitions/${definition.id}`:"/api/workflow-definitions",{method:existing?"PUT":"POST",headers:{"content-type":"application/json"},body:JSON.stringify(existing?{definition,fileSha}:definition)},fetcher);
 if(typeof body?.fileSha!=="string"||!body.fileSha)throw invalidApiResponse(undefined,true);return body.fileSha;
}

export async function persistWorkflowLayout(fetcher:Fetcher,layout:WorkflowLayoutV1,fileSha?:string,workflowFileSha?:string){
 const body=await apiRequest<{fileSha?:string}>(`/api/workflow-definitions/${layout.workflowId}/layout`,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({layout,...(fileSha?{fileSha}:{}),...(workflowFileSha?{workflowFileSha}:{})})},fetcher);
 if(typeof body?.fileSha!=="string"||!body.fileSha)throw invalidApiResponse(undefined,true);return body.fileSha;
}
