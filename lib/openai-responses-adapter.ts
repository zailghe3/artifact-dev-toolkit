import { openAIOutputFormat } from "../adt-runtime/src/workflow-structured-data.ts";
import { IMAGE_REFERENCE_INSTRUCTION, imageModelSupported } from "../adt-runtime/src/file-contract.ts";
import {readResponseJson,ResponseJsonError} from "./bounded-json.ts";
import type { AdapterInvocation, AdapterResult, AgentProviderAdapter, ConnectionTestResult, FailureCategory, ProviderTransportDiagnostics } from "./workflow-adapter.ts";
import { openAIResponsesOptionsSchema } from "./workflow-adapter.ts";
import type { ConnectionDescriptor,ResolvedConnection } from "./workflow-connections.ts";
import {openAIModelCompatibilityIssue,openAIRequestRejection} from "../adt-runtime/src/openai-model-policy.ts";
import {executionFailureEvidenceSchema,type ExecutionFailureEvidence} from "../adt-runtime/src/provider-execution.ts";
import {classifyTransportException,isLocalRuntimeTransportRejection} from "./safe-transport-exception.ts";

const ENDPOINT="https://api.openai.com/v1", POLL_AFTER_MS=10_000, DEFAULT_TIMEOUT_MS=30_000;
type Fetcher=(input:string|URL,init?:RequestInit)=>Promise<Response>;
type ProviderFailure=Error&{category:FailureCategory;transportDiagnostics?:ProviderTransportDiagnostics;executionEvidence?:ExecutionFailureEvidence};
const failure=(category:FailureCategory,transportDiagnostics?:ProviderTransportDiagnostics,executionEvidence?:ExecutionFailureEvidence):ProviderFailure=>
 Object.assign(new Error(category),{category,transportDiagnostics,executionEvidence});
const safeMessages:Partial<Record<FailureCategory,string>>={connection_unavailable:"Connection is not configured.",authentication_failed:"Authentication failed.",permission_denied:"Permission denied.",provider_rejected:"Configured model was rejected.",rate_limited:"Provider rate limited.",provider_unavailable:"Provider temporarily unavailable.",provider_timeout:"Connection test timed out.",malformed_response:"Provider returned an invalid response.",internal_error:"Connection test could not be completed."};
const object=(value:unknown):value is Record<string,unknown>=>Boolean(value)&&typeof value==="object"&&!Array.isArray(value);
const safeHeader=(value:string|null,pattern:RegExp,max:number)=>value&&value.length<=max&&pattern.test(value)?value:undefined;
async function clientRequestId(invocation:AdapterInvocation,operation="start"){
 const identity=`${invocation.runId}\0${invocation.stepId}\0${invocation.iteration}\0${invocation.attempt}\0${operation}`;
 const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(identity));
 return `adt-${[...new Uint8Array(digest)].map(value=>value.toString(16).padStart(2,"0")).join("").slice(0,40)}`;
}

/** Extract only documented textual message content, preserving provider order. */
export function extractOpenAIResponseText(response:unknown):string|undefined {
  if(!object(response)||!Array.isArray(response.output))return undefined;
  const fragments:string[]=[];
  for(const item of response.output){
    if(!object(item)||item.type!=="message"||!Array.isArray(item.content))continue;
    for(const content of item.content){
      if(!object(content))continue;
      if(content.type==="output_text"&&typeof content.text==="string")fragments.push(content.text);
      else if(content.type==="refusal"&&typeof content.refusal==="string")fragments.push(content.refusal);
    }
  }
  return fragments.length?fragments.join(""):undefined;
}

export class OpenAIResponsesAdapter implements AgentProviderAdapter {
  readonly kind="openai-responses";
  private readonly injectedFetcher?:Fetcher;private readonly timeoutMs:number;
  constructor(fetcher?:Fetcher,timeoutMs=DEFAULT_TIMEOUT_MS){this.injectedFetcher=fetcher;this.timeoutMs=timeoutMs;}
  private performFetch(input:string|URL,init?:RequestInit){return (this.injectedFetcher??globalThis.fetch)(input,init);}
  async validateConnection(descriptor:ConnectionDescriptor){return descriptor.enabled&&descriptor.endpoint===ENDPOINT&&Boolean(descriptor.defaultModel)?{ok:true as const}:{ok:false as const,safeMessage:"The OpenAI Responses connection is not configured."};}
  private validate(invocation:AdapterInvocation){
    const c=invocation.connection;
    if(c.adapter!==this.kind||c.endpoint!==ENDPOINT||!c.enabled||!c.defaultModel||typeof c.credential!=="string"||!c.credential.trim())throw failure("connection_unavailable");
    return openAIResponsesOptionsSchema.parse(invocation.providerOptions??{});
  }
  private async request(url:string,init:RequestInit,operation:"start"|"check"|"cancel",clientId?:string){
    const controller=new AbortController(),started=Date.now();
    let timer:ReturnType<typeof setTimeout>|undefined, observed:Response|undefined, rejection:ProviderFailure|undefined;
    const diagnostic=(outcome:ProviderTransportDiagnostics["outcome"],exception?:ReturnType<typeof classifyTransportException>):ProviderTransportDiagnostics|undefined=>{
      if(!clientId)return;
      const processing=safeHeader(observed?.headers.get("openai-processing-ms")??null,/^\d{1,8}$/,8);
      return {clientRequestId:clientId,requestId:safeHeader(observed?.headers.get("x-request-id")??null,/^req_[A-Za-z0-9_-]+$/,255),
        httpStatus:observed?.status,elapsedMs:Math.max(0,Date.now()-started),processingMs:processing===undefined?undefined:Number(processing),outcome,...exception};
    };
    const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{
      const evidence=rejection?.executionEvidence;
      reject(evidence?failure(rejection!.category,rejection!.transportDiagnostics,{...evidence,secondaryCause:"timeout"}):
        failure(operation==="start"?"provider_start_ambiguous":"provider_timeout",diagnostic("timeout"),
          {component:"worker",cause:"timeout",upstreamStatus:observed?.status,outcome:"unconfirmed"}));
      controller.abort();
    },this.timeoutMs);});
    try{return await Promise.race([(async()=>{
      const response=observed=await this.performFetch(url,{...init,redirect:"manual",signal:controller.signal});
      const diagnostics=diagnostic("response_received");
      if(!response.ok){
        const redirect=response.status>=300&&response.status<400;
        const evidence:ExecutionFailureEvidence={component:"worker",cause:redirect?"unexpected_redirect":"http_rejected",upstreamStatus:response.status};
        rejection=failure(redirect&&operation==="start"?"provider_start_ambiguous":this.httpCategory(response.status,operation),diagnostics,evidence);
        if(operation==="start"&&[400,403,404,422].includes(response.status)){
          let body:unknown;
          try{body=await readResponseJson(response,8192)}catch(error){throw failure(rejection.category,diagnostics,{...evidence,
            secondaryCause:error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable"});}
          const issue=openAIRequestRejection(response.status,object(body)?body.error:undefined,"responses");
          if(issue)throw Object.assign(failure(issue.category,diagnostics,evidence),issue);
        }else void response.body?.cancel().catch(()=>undefined);
        throw rejection;
      }
      return {value:await this.json(response,diagnostics),diagnostics};
    })(),timeout]);}
    catch(error){
      if(error&&typeof error==="object"&&"category" in error)throw error;
      const exception=classifyTransportException(error),local=isLocalRuntimeTransportRejection(exception.reason);
      throw failure(operation==="start"?(local?"internal_error":"provider_start_ambiguous"):"provider_unavailable",
        diagnostic("network_error",exception),{component:"worker",cause:exception.reason,outcome:local?"not_started":"unconfirmed"});
    }finally{if(timer)clearTimeout(timer);}
  }
  private httpCategory(status:number,operation:"start"|"check"|"cancel"):FailureCategory{
    if(status===401)return "authentication_failed";if(status===403)return "permission_denied";if(status===429)return "rate_limited";
    if(operation==="start"&&status>=500)return "provider_start_ambiguous";if(status>=500)return "provider_unavailable";
    return "provider_rejected";
  }
 private async json(response:Response,diagnostics?:ProviderTransportDiagnostics):Promise<Record<string,unknown>>{
  try{
   const value=await readResponseJson(response,1_100_000);
   if(!object(value))throw new Error("response_schema_invalid");
   return value;
  }catch(error){
   const cause=error instanceof ResponseJsonError?error.causeCode:"response_schema_invalid";
   throw failure(cause==="response_too_large"?"output_too_large":"malformed_response",diagnostics,
    {cause,upstreamStatus:response.status,component:"worker"});
  }
 }
  private invalidResponse(diagnostics?:ProviderTransportDiagnostics,cause:ExecutionFailureEvidence["cause"]="response_schema_invalid"){
    return failure("malformed_response",diagnostics,{component:"worker",cause,upstreamStatus:diagnostics?.httpStatus});
  }
  private result(value:Record<string,unknown>,diagnostics?:ProviderTransportDiagnostics,expectedId?:string){
    const id=typeof value.id==="string"&&/^resp_[A-Za-z0-9_-]+$/.test(value.id)?value.id:undefined;
    if(!id||expectedId&&id!==expectedId)throw this.invalidResponse(diagnostics);
    if(value.status==="queued"||value.status==="in_progress")return {state:"pending" as const,taskId:id,pollAfterMs:POLL_AFTER_MS};
    if(value.status==="completed"){
      const outputText=extractOpenAIResponseText(value);
      if(outputText===undefined)throw this.invalidResponse(diagnostics,"provider_output_missing");
      return {state:"completed" as const,outputText};
    }
    if(value.status==="failed"||value.status==="cancelled"||value.status==="incomplete"){
      const cause=value.status==="failed"?"provider_execution_failed":value.status==="cancelled"?"provider_execution_cancelled":"provider_execution_incomplete";
      const execution:ExecutionFailureEvidence={component:"worker",cause,upstreamStatus:diagnostics?.httpStatus,outcome:"failed"};
      const diagnostic={component:"worker" as const,operation:"provider_poll" as const,stage:"response" as const,outcome:"failed" as const,transport:diagnostics,execution};
      return {state:"failed" as const,category:value.status==="cancelled"?"cancelled" as const:"provider_rejected" as const,
        retryable:false,safeMessage:"The provider response ended without completing.",diagnostic};
    }
    throw this.invalidResponse(diagnostics);
  }
  async start(invocation:AdapterInvocation):Promise<AdapterResult>{
    const options=this.validate(invocation),issue=openAIModelCompatibilityIssue("responses",invocation.connection.defaultModel!,options);
    if(issue)throw Object.assign(failure(issue.category),issue);
    if(invocation.images?.length&&!imageModelSupported("openai-responses",invocation.connection.defaultModel))
      throw Object.assign(new Error("file_image_target_unsupported"),{category:"provider_api_unsupported",safeMessage:"This model cannot receive native image inputs."});
    const input=invocation.images?.length ? [{role:"user",content:[{type:"input_text",text:invocation.inputText},
      ...invocation.images.map(image=>({type:"input_image",detail:"auto",image_url:`data:${image.mediaType};base64,${image.base64}`}))]}] : invocation.inputText;
    const instructions=invocation.images?.length?`${invocation.masterPrompt}\n\n${IMAGE_REFERENCE_INSTRUCTION}`:invocation.masterPrompt;
    const body:Record<string,unknown>={model:invocation.connection.defaultModel,instructions,input,background:true,store:false};
    if(options.reasoningEffort)body.reasoning={effort:options.reasoningEffort};const format=openAIOutputFormat(invocation.connection.defaultModel!,invocation.outputSchema);
    if(options.verbosity||format)body.text={...(options.verbosity?{verbosity:options.verbosity}:{}),...(format?{format}:{})};if(options.maxOutputTokens)body.max_output_tokens=options.maxOutputTokens;
    const clientId=await clientRequestId(invocation),{value,diagnostics}=await this.request(`${ENDPOINT}/responses`,{method:"POST",headers:{authorization:`Bearer ${invocation.connection.credential}`,"content-type":"application/json","X-Client-Request-Id":clientId},body:JSON.stringify(body)},"start",clientId);
    const result=this.result(value,diagnostics);
    if(result.state==="failed")throw failure(result.category,diagnostics,result.diagnostic.execution);
    return {...result,transportDiagnostics:diagnostics};
  }
  async check(taskId:string,invocation:AdapterInvocation){
    this.validate(invocation);if(!/^resp_[A-Za-z0-9_-]+$/.test(taskId))throw failure("configuration_invalid");
    const reference=await clientRequestId(invocation,`check:${invocation.providerPollCount}`);
    const {value,diagnostics}=await this.request(`${ENDPOINT}/responses/${taskId}`,{headers:{authorization:`Bearer ${invocation.connection.credential}`,"X-Client-Request-Id":reference}},"check",reference);
    const result=this.result(value,diagnostics,taskId);if(result.state==="pending")return {state:"pending" as const,pollAfterMs:result.pollAfterMs};return result;
  }
  async cancel(taskId:string,invocation:AdapterInvocation){
    this.validate(invocation);if(!/^resp_[A-Za-z0-9_-]+$/.test(taskId))throw failure("configuration_invalid");
    const reference=await clientRequestId(invocation,"cancel");
    const {value,diagnostics}=await this.request(`${ENDPOINT}/responses/${taskId}/cancel`,{method:"POST",headers:{authorization:`Bearer ${invocation.connection.credential}`,"X-Client-Request-Id":reference}},"cancel",reference);
    if(value.id!==undefined&&value.id!==taskId)throw this.invalidResponse(diagnostics);
    if(value.status==="cancelled")return "cancelled" as const;
    if(["completed","failed","incomplete"].includes(String(value.status)))return "already_terminal" as const;
    throw this.invalidResponse(diagnostics);
  }
  async testConnection(connection:ResolvedConnection):Promise<ConnectionTestResult>{
    if(![this.kind,"openai-agents"].includes(connection.adapter)||connection.endpoint!==ENDPOINT||!connection.enabled||!connection.defaultModel||typeof connection.credential!=="string"||!connection.credential.trim())return{ok:false,category:"connection_unavailable",safeMessage:safeMessages.connection_unavailable!};
    try{
      const reference=`adt-${crypto.randomUUID().replaceAll("-","")}`;
      const {value,diagnostics}=await this.request(`${ENDPOINT}/responses`,{method:"POST",headers:{authorization:`Bearer ${connection.credential}`,"content-type":"application/json","X-Client-Request-Id":reference},body:JSON.stringify({model:connection.defaultModel,input:"Reply exactly with OK.",store:false})},"check",reference);
      const outputText=extractOpenAIResponseText(value)?.trim();
      if(value.status!=="completed"||!outputText)throw this.invalidResponse(diagnostics,value.status==="completed"?"provider_output_missing":"response_schema_invalid");
      return{ok:true,outputText:outputText.slice(0,100)};
    }catch(error){
      const category=error&&typeof error==="object"&&"category" in error&&typeof error.category==="string"?error.category as FailureCategory:"internal_error";
      const executionEvidence=error instanceof Error&&"executionEvidence" in error?executionFailureEvidenceSchema.safeParse(error.executionEvidence).data:undefined;
      return{ok:false,category,safeMessage:safeMessages[category]??safeMessages.internal_error!,...(executionEvidence?{executionEvidence}:{})};
    }
  }
}
