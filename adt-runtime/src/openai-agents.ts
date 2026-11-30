import {Agent,MaxTurnsExceededError,ModelBehaviorError,ModelRefusalError,ModelTimeoutError,OpenAIProvider,Runner,UserError,tool,type ModelProvider,type ModelSettings,type Tool} from "@openai/agents";
import {z} from "zod";
import OpenAI from "openai";
import type {ExecutionRequest} from "./protocol.js";
import type { ResponseSink } from "./response-stream-contract.js";
import {allowAllToolSecurityGate,registerAgentTools,type RuntimeTool,type ToolSecurityGate} from "./tools.js";
import {callMcpTool,McpFailure} from "./mcp.js";
import {InstrumentedModelProvider,type ModelTurnInstrumentation} from "./model-instrumentation.js";

export const MAX_TURNS=6, MAX_TOOL_CALLS=4, DEFAULT_MODEL_TIMEOUT_MS=30_000,MODEL_TIMEOUT_MS=DEFAULT_MODEL_TIMEOUT_MS, MAX_OUTPUT_BYTES=262_144,MAX_TOOL_RESULT_BYTES=128_000;
import {RuntimeFailure,type ExecutionFailureEvidence} from "./provider-execution.js";
import {openAIRequestRejection} from "./openai-model-policy.js";
import {classifyTransportException} from "./transport-diagnostics.js";
import {AdrianSecurityUnavailableError,SecurityDecisionError} from "./adrian.js";
export {RuntimeFailure,type SafeFailure} from "./provider-execution.js";
const fail=(category:string,safeMessage:string,evidence?:ExecutionFailureEvidence)=>new RuntimeFailure(category,safeMessage,evidence);
function classify(error:unknown){
 if(error instanceof SecurityDecisionError||error instanceof AdrianSecurityUnavailableError)return fail(error.category,error.safeMessage,error.evidence);
 if(error instanceof MaxTurnsExceededError)return fail("provider_rejected","The model exceeded the permitted execution turns.",{cause:"provider_turn_limit"});
 if(error instanceof ModelTimeoutError||error instanceof OpenAI.APIConnectionTimeoutError)return fail("provider_timeout","The model request timed out.",{cause:"timeout"});
 if(error instanceof ModelRefusalError)return fail("provider_rejected","The model refused the request.",{cause:"provider_refusal"});
 if(error instanceof ModelBehaviorError)return fail("malformed_response","The model returned an invalid response.",{cause:"response_schema_invalid"});
 if(error instanceof UserError)return fail("configuration_invalid","The Agents runtime configuration is invalid.",{cause:"provider_configuration_invalid"});
 if(error instanceof OpenAI.APIConnectionError)return fail("provider_start_ambiguous","The model connection failed. Execution may be unconfirmed.",
  {cause:classifyTransportException(error).reason,outcome:"unconfirmed"});
 const status=error&&typeof error==="object"&&"status" in error&&typeof error.status==="number"?error.status:undefined;
 if(status!==undefined&&Number.isInteger(status)&&status>=400&&status<=599){
  const evidence={cause:"http_rejected",upstreamStatus:status} as const;
  const issue=error instanceof OpenAI.APIError?openAIRequestRejection(status,error.error,"responses"):undefined;
  if(issue)return fail(issue.category,issue.safeMessage,evidence);
  if(status===401)return fail("authentication_failed","Authentication failed.",evidence);
  if(status===403)return fail("permission_denied","Permission denied.",evidence);
  if(status===429)return fail("rate_limited","Provider rate limited.",evidence);
  if(status>=500)return fail("provider_unavailable","Provider temporarily unavailable.",evidence);
  return fail("provider_rejected","Configured model was rejected.",evidence);
 }
 return fail("internal_error","The Agents runtime failed unexpectedly.",{cause:"unexpected_model_failure"});
}
export type Factories={client:(c:{apiKey:string;maxRetries:0})=>OpenAI;provider:(c:{openAIClient:OpenAI;useResponses:true})=>ModelProvider&{close?:()=>Promise<void>};runner:(c:{modelProvider:ModelProvider;tracingDisabled:true})=>Pick<Runner,"run">;agent:(c:{name:string;instructions:string;model:string;modelSettings:ModelSettings;tools?:Tool<unknown>[]})=>Agent<unknown,"text">;fetcher:typeof fetch;securityGate:ToolSecurityGate;mcpCredentials?:Map<string,string>;modelInstrumentation?:ModelTurnInstrumentation};
const defaults:Factories={client:c=>new OpenAI(c),provider:c=>new OpenAIProvider(c),runner:c=>new Runner(c),agent:c=>new Agent(c),fetcher:fetch,securityGate:allowAllToolSecurityGate};
export async function executeOpenAIAgents(request:ExecutionRequest,credential:string,overrides:Partial<Factories>={},sink?:ResponseSink){
 const f={...defaults,...overrides},client=f.client({apiKey:credential,maxRetries:0}),provider=f.provider({openAIClient:client,useResponses:true}),modelProvider=f.modelInstrumentation?new InstrumentedModelProvider(provider,request.idempotencyKey,f.modelInstrumentation):provider,runner=f.runner({modelProvider,tracingDisabled:true});
 const o=request.options,modelSettings:ModelSettings={store:false,parallelToolCalls:false,timeoutMs:request.executionTimeoutMs??DEFAULT_MODEL_TIMEOUT_MS,...(o.maxOutputTokens?{maxTokens:o.maxOutputTokens}:{}),...(o.reasoningEffort?{reasoning:{effort:o.reasoningEffort}}:{}),...(o.verbosity?{text:{verbosity:o.verbosity}}:{})};
 const definitions:RuntimeTool[]=(request.tools??[]).map(()=>({name:"artifact_search",asAgentTool:execute=>tool({name:"artifact_search",description:"Search the authorised ADT Artifact Library.",parameters:z.object({query:z.string().min(1).max(500),limit:z.number().int().min(1).max(10).optional()}).strict(),execute:async(args,_context,details)=>execute(args,details?.toolCall?.callId)}),execute:async(args,callId)=>{const response=await f.fetcher(request.toolGateway!.url,{method:"POST",headers:{authorization:`Bearer ${request.toolGateway!.authority}`,"content-type":"application/json"},body:JSON.stringify({runId:request.idempotencyKey.split(":",1)[0],tool:"artifact_search",callId:callId??"call-unknown",arguments:args})});const value=await response.text();if(!response.ok||Buffer.byteLength(value,"utf8")>MAX_TOOL_RESULT_BYTES)throw fail("provider_rejected","Artifact search failed safely.");return value;}}));
 for(const grant of request.mcpTools??[])definitions.push({name:grant.alias,asAgentTool:execute=>tool({name:grant.alias,description:grant.tool.description??`MCP tool ${grant.tool.name}`,parameters:grant.tool.inputSchema as never,execute:async(args,_context,details)=>execute(args,details?.toolCall?.callId)}),execute:async args=>{try{const result=await callMcpTool(grant.server,grant.tool,(args&&typeof args==="object"?args:{}) as Record<string,unknown>,f.mcpCredentials?.get(grant.alias),{fetch:f.fetcher});return JSON.stringify(result)}catch(error){if(error instanceof McpFailure)throw Object.assign(fail(error.category,error.safeMessage),{ambiguous:error.ambiguous});throw error}}});
 const tools=registerAgentTools(definitions,f.securityGate,MAX_TOOL_CALLS);
 const agent=f.agent({name:request.agentName,instructions:request.instructions,model:request.model,modelSettings,tools});
 try{
  let output:unknown;
  if(sink && !definitions.length && !request.runtimeSecurity){
   const result=await runner.run(agent,request.input,{maxTurns:MAX_TURNS,stream:true});
   await Promise.all([result.completed,(async()=>{
    for await(const event of result){
     if(event.type==="raw_model_stream_event"&&event.data.type==="output_text_delta")await sink({type:"text",delta:event.data.delta});
    }
   })()]);
   output=result.finalOutput;
  }else output=(await runner.run(agent,request.input,{maxTurns:MAX_TURNS})).finalOutput;
  f.securityGate.assertNoFailure?.();
  if(typeof output!=="string")throw fail("malformed_response","The Agents runtime returned no textual output.",{cause:"provider_output_missing"});
  if(Buffer.byteLength(output,"utf8")>MAX_OUTPUT_BYTES)throw fail("output_too_large","The Agents runtime output exceeded the permitted size.",{cause:"response_too_large"});
  return output;
 }
 catch(error){if(error instanceof RuntimeFailure)throw error;throw classify(error)}finally{await provider.close?.().catch(()=>undefined)}
}
