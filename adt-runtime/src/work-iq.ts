import type {WorkIqExecutionRequest} from "./protocol.js";
import {boundedProviderOutput,RuntimeFailure} from "./provider-execution.js";
import {providerPost,record,type ProviderHttpDependencies} from "./provider-http.js";

import {WORK_IQ_REQUEST_TIMEOUT_MS} from "./provider-timeouts.js";
export {WORK_IQ_REQUEST_TIMEOUT_MS} from "./provider-timeouts.js";
export async function executeWorkIq(request:WorkIqExecutionRequest,accessToken:string,dependencies:ProviderHttpDependencies={}){
 const headers={authorization:`Bearer ${accessToken}`,"content-type":"application/json"},endpoint="https://workiq.svc.cloud.microsoft";
 const post=async(operation:"work_iq_conversation_create"|"work_iq_chat",path:string,body:unknown,status:number)=>{
  try{return await providerPost(endpoint+path,headers,body,WORK_IQ_REQUEST_TIMEOUT_MS,status,dependencies)}
  catch(error){
   if(error instanceof RuntimeFailure&&error.evidence)throw new RuntimeFailure(error.category,error.safeMessage,{...error.evidence,operation});
   throw error;
  }
 };
 const created=await post("work_iq_conversation_create","/rest/conversations",{},201);
 if(!record(created)||typeof created.id!=="string"||!created.id||created.id.length>256||!/^[A-Za-z0-9._-]+$/.test(created.id))
  throw new RuntimeFailure("malformed_response","Provider returned an invalid conversation.",{cause:"response_schema_invalid",operation:"work_iq_conversation_create",upstreamStatus:201});
 const message=`Instructions:\n${request.instructions}\n\nWorkflow input:\n${request.input}`;
 const value=await post("work_iq_chat",`/rest/conversations/${encodeURIComponent(created.id)}/chat`,{message:{text:message},locationHint:{timeZone:request.options.timeZone},...(request.options.webGroundingEnabled===false?{contextualResources:{webContext:{isWebEnabled:false}}}:{})},200);
 const chat={operation:"work_iq_chat" as const,upstreamStatus:200};
 if(!record(value))throw new RuntimeFailure("malformed_response","Provider returned an invalid response.",{...chat,cause:"response_schema_invalid"});
 if(value.state==="disengagedForRai")throw new RuntimeFailure("provider_rejected","Provider rejected the request.",{...chat,cause:"work_iq_content_policy_rejected",outcome:"failed"});
 if(!Array.isArray(value.messages))throw new RuntimeFailure("malformed_response","Provider returned an invalid response.",{...chat,cause:"response_schema_invalid"});
 const answer=value.messages.flatMap(item=>record(item)&&typeof item.text==="string"?[item.text]:[]).reverse().find(text=>text!==message);
 if(!answer)throw new RuntimeFailure("malformed_response","Provider returned no textual output.",{...chat,cause:"provider_output_missing"});
 return boundedProviderOutput(answer);
}
