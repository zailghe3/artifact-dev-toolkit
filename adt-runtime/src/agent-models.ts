import { anthropicOutputFormat, openAIOutputFormat } from "./workflow-structured-data.ts";
import { IMAGE_REFERENCE_INSTRUCTION, imageModelSupported, type ProviderImage } from "./file-contract.ts";
import { anthropicTextStream, ollamaTextStream } from "./provider-stream-frames.ts";
import {OpenAIProvider,withTrace,NoopTrace,UserError,type ModelResponse,type ModelRequest,type AgentInputItem} from "@openai/agents";
import OpenAI from "openai";
import {compileToolSchema,modelProgressSchema,modelProgressResultSchema,type ModelProgress,type ModelProgressResult,type Conversation} from "./agent-contract.ts";
import {providerPost,providerHttpFailure,record,type ProviderHttpDependencies} from "./provider-http.ts";
import {ollamaChatRejection,ollamaToolCapability,ollamaModelCapability} from "./ollama.ts";
import {anthropicMessagesRejection} from "./anthropic-messages.ts";
import { withDirectOllama } from "./ollama-direct.ts";
import { OLLAMA_BROWSER } from "./ollama-browser-contract.ts";
import {RuntimeFailure} from "./provider-execution.ts";
import {classifyTransportException} from "./transport-diagnostics.ts";
import {openAIModelCompatibilityIssue,openAIRequestRejection,openAIReasoningEfforts,openAIVerbosities} from "./openai-model-policy.ts";
import {z} from "zod";
const invalid=()=>new RuntimeFailure("malformed_response","The provider returned an unsupported or uncorrelatable response.",{cause:"response_schema_invalid"});
export function validateConversation(conversation:Conversation){const pending=new Map<string,string>();for(const turn of conversation){if(turn.role==="tool"){if(pending.get(turn.callId)!==turn.name)throw invalid();pending.delete(turn.callId)}else{if(pending.size)throw invalid();if(turn.role==="assistant")for(const call of turn.calls){if(pending.has(call.id))throw invalid();pending.set(call.id,call.name)}}}if(pending.size)throw invalid()}
export async function progressAgentModel(input:ModelProgress,credential:string,dependencies:ProviderHttpDependencies & {images?:ProviderImage[]; browserOllamaFetch?: typeof fetch}={}):Promise<ModelProgressResult>{
 const request=modelProgressSchema.parse(input);validateConversation(request.conversation);for(const tool of request.tools){if(tool.schema.type!=="object")throw new RuntimeFailure("configuration_invalid","Tools require object argument schemas.");compileToolSchema(tool.schema)}
 const images=dependencies.images??[];
 if(request.provider===OLLAMA_BROWSER&&(images.length||credential||request.configuration||!dependencies.browserOllamaFetch))
  throw new RuntimeFailure("configuration_invalid","Browser Ollama requires an authorised local bridge and supports text and tools only.");
 if(images.length&&request.provider!=="ollama-chat"&&!imageModelSupported(request.provider,request.model))
  throw new RuntimeFailure("provider_api_unsupported","The selected model cannot receive native image inputs.");
 const instructions=images.length?`${request.instructions}\n\n${IMAGE_REFERENCE_INSTRUCTION}`:request.instructions;
 const hasTools=request.tools.length>0;
 const historicalCalls=request.conversation.some(turn=>turn.role!=="user"&&(turn.role==="tool"||turn.calls.length>0));
 const reasoningEffort=z.enum(openAIReasoningEfforts).optional().safeParse(request.options.reasoningEffort);
 const verbosity=z.enum(openAIVerbosities).optional().safeParse(request.options.verbosity);
 if(!reasoningEffort.success||!verbosity.success||request.provider!=="openai-agents"&&
    (reasoningEffort.data!==undefined||verbosity.data!==undefined||(request.options.maxOutputTokens??0)>32_768))
  throw new RuntimeFailure("unsupported_model_option","The requested setting is outside the ADT options for this provider. Check the Agent’s provider settings.");
 let result:unknown;
 if(request.provider==="openai-agents"){
  // Public SDK Model boundary. ADT journals text, function calls and their results.
  const issue=openAIModelCompatibilityIssue("chat-completions",request.model,request.options,hasTools||historicalCalls);
  if(issue)throw new RuntimeFailure(issue.category,issue.safeMessage);
  const client=new OpenAI({apiKey:credential,maxRetries:0,...(dependencies.fetcher?{fetch:dependencies.fetcher}:{})}),provider=new OpenAIProvider({openAIClient:client,useResponses:false,strictFeatureValidation:true});
  const model=await provider.getModel(request.model),items:AgentInputItem[]=[];
  for(const turn of request.conversation){if(turn.role==="tool")items.push({type:"function_call_result",name:turn.name,callId:turn.callId,status:"completed",output:turn.text});else if(turn.role==="user")items.push({role:"user",content:turn.text});else{if(turn.text)items.push({role:"assistant",status:"completed",content:[{type:"output_text",text:turn.text}]});for(const call of turn.calls)items.push({type:"function_call",name:call.name,callId:call.id,arguments:JSON.stringify(call.arguments),status:"completed"})}}
  const format = !hasTools && !historicalCalls ? openAIOutputFormat(request.model,request.outputSchema) : undefined;
  const modelRequest:ModelRequest={
   systemInstructions:request.instructions,input:items,
   modelSettings:{
    store:false,parallelToolCalls:false,timeoutMs:request.timeoutMs,
    // The SDK’s maxTokens targets deprecated max_tokens, which some models reject.
    providerData:{max_completion_tokens:request.options.maxOutputTokens},
    ...(reasoningEffort.data?{reasoning:{effort:reasoningEffort.data}}:{}),
    ...(verbosity.data?{text:{verbosity:verbosity.data}}:{}),
   },
   tools:request.tools.map(t=>({type:"function",name:t.name,description:t.description,
    parameters:t.schema as Extract<ModelRequest["tools"][number],{type:"function"}>["parameters"],strict:false})),
   toolsExplicitlyProvided:true,outputType:format as ModelRequest["outputType"] ?? "text",handoffs:[],tracing:false,
  };
  try{
   dependencies.onProviderEntry?.();
   const call={...modelRequest,signal:AbortSignal.timeout(request.timeoutMs)};
   type Response = Pick<ModelResponse, "output" | "providerData"> & { usage: Pick<ModelResponse["usage"], "inputTokens" | "outputTokens"> };
   let response:Response;
   let providerCalls:unknown;
   if(dependencies.responseSink){
    const sink=dependencies.responseSink;
    const streamed=await withTrace(new NoopTrace(),async()=>{
     let completed:Response|undefined;
     for await(const event of model.getStreamedResponse(call)){
      if(event.type==="output_text_delta")await sink({type:"text",delta:event.delta});
      if(event.type==="response_done"){
       if(completed)throw invalid();
       if(event.response.output.some(item=>item.type==="function_call"))await sink({type:"discard"});
       completed=event.response;
      }
     }
     return completed;
    });
    if(!streamed)throw invalid();
    response=streamed;
   }else{
    response=await withTrace(new NoopTrace(),()=>model.getResponse(call));
    const choice=response.providerData?.choices?.[0] as {finish_reason?:string;message?:Record<string,unknown>}|undefined;
    if(!choice||!["stop","tool_calls"].includes(choice.finish_reason??"")||!choice.message||choice.message.function_call)throw invalid();
    providerCalls=choice.message.tool_calls??undefined;
    if((providerCalls!==undefined&&!Array.isArray(providerCalls))||
       (choice.finish_reason==="tool_calls")!==Boolean(Array.isArray(providerCalls)&&providerCalls.length))throw invalid();
   }
   let text="";const calls=[];for(const item of response.output){if(item.type==="function_call")calls.push({id:item.callId,name:item.name,arguments:JSON.parse(item.arguments)});else if(item.type==="message")for(const part of item.content){if(typeof part==="string"||part.type!=="output_text")throw invalid();text+=part.text}else if(item.type==="reasoning")throw new RuntimeFailure("provider_api_unsupported","The model returned reasoning state outside the journaled Chat Completions contract. Select another model or reasoning setting.");
   else throw invalid()}
   if(Array.isArray(providerCalls)&&providerCalls.length!==calls.length)throw invalid();
   result={version:1,text,calls,usage:{inputTokens:response.usage.inputTokens,outputTokens:response.usage.outputTokens}};
  }catch(error){if(error instanceof RuntimeFailure)throw error;
   if(error instanceof SyntaxError||error instanceof UserError)throw invalid();
   if(error instanceof OpenAI.APIError&&error.status!==undefined&&[400,401,403,404,422,429].includes(error.status)){
    const issue=openAIRequestRejection(error.status,error.error,"chat-completions");
    throw issue?new RuntimeFailure(issue.category,issue.safeMessage,{cause:"http_rejected",upstreamStatus:error.status}):providerHttpFailure(error.status);
   }
   const {reason}=classifyTransportException(error);
   const upstreamStatus=error instanceof OpenAI.APIError?error.status:undefined;
   throw new RuntimeFailure("provider_start_ambiguous","The model request outcome is uncertain.",{
    cause:upstreamStatus===undefined?reason:"http_rejected",upstreamStatus,outcome:"unconfirmed",
   });
  }finally{await provider.close().catch(()=>undefined)}
 }else if(request.provider==="anthropic-messages"){
  const messages:Array<{role:string;content:unknown[]}>=[];
  let attachImages=true;
  for(const turn of request.conversation){if(turn.role==="tool"){const content={type:"tool_result",tool_use_id:turn.callId,content:turn.text,...(turn.denied?{is_error:true}:{})};if(messages.at(-1)?.role==="user")messages.at(-1)!.content.push(content);else messages.push({role:"user",content:[content]})}else if(turn.role==="user"){
   const content:unknown[]=[{type:"text",text:turn.text}];
   if(attachImages){content.push(...images.map(image=>({type:"image",source:{type:"base64",media_type:image.mediaType,data:image.base64}})));attachImages=false;}
   messages.push({role:"user",content});
  }else messages.push({role:"assistant",content:[...(turn.text?[{type:"text",text:turn.text}]:[]),...turn.calls.map(call=>({type:"tool_use",id:call.id,name:call.name,input:call.arguments}))]})}
  const format = !hasTools && !historicalCalls ? anthropicOutputFormat(request.model,request.outputSchema) : undefined;
  const response=await providerPost("https://api.anthropic.com/v1/messages",{authorization:`Bearer ${credential}`,"anthropic-version":"2023-06-01","content-type":"application/json",...(request.configuration?.workspaceId?{"anthropic-workspace-id":request.configuration.workspaceId}:{})},{model:request.model,system:instructions,messages,...(format?{output_config:{format}}:{}),max_tokens:request.options.maxOutputTokens??4096,...(dependencies.responseSink?{stream:true}:{}),...(request.tools.length?{tools:request.tools.map(t=>({name:t.name,description:t.description,input_schema:t.schema}))}:{})},request.timeoutMs,200,{...dependencies,uncertainBodyFailure:true,classifyRejection:anthropicMessagesRejection},dependencies.responseSink ? anthropicTextStream(dependencies.responseSink) : undefined);
  if(!record(response)||response.type!=="message"||!Array.isArray(response.content)||!["end_turn","tool_use"].includes(String(response.stop_reason)))throw invalid();let text="";const calls=[];for(const block of response.content){if(!record(block))throw invalid();if(block.type==="text"&&typeof block.text==="string")text+=block.text;else if(block.type==="tool_use")calls.push({id:block.id,name:block.name,arguments:block.input});else throw invalid()}if((response.stop_reason==="tool_use")!==Boolean(calls.length))throw invalid();result={version:1,text,calls,...(record(response.usage)?{usage:{inputTokens:response.usage.input_tokens,outputTokens:response.usage.output_tokens}}:{})};
 }else{
  const browser = request.provider === OLLAMA_BROWSER;
  const ollama = async (baseUrl: string, headers: Record<string, string>, dependencies: ProviderHttpDependencies) => {
  const deadline=performance.now()+request.timeoutMs;
  if(browser&&await ollamaModelCapability(baseUrl,headers,request.model,Math.min(request.timeoutMs,15_000),dependencies,"local")!=="supported")
   throw new RuntimeFailure("provider_api_unsupported","Browser Ollama requires an installed local model. Select a model without a remote Ollama host.");
  if(!browser&&hasTools&&await ollamaToolCapability(baseUrl,headers,request.model,Math.min(request.timeoutMs,15_000),dependencies)==="unsupported")
   throw new RuntimeFailure("tool_proposals_unsupported","Ollama reports that this model does not support tools. Select a tool-capable model or remove tool grants for this block.");
  if(images.length&&await ollamaModelCapability(baseUrl,headers,request.model,Math.min(request.timeoutMs,5000),dependencies,"vision")!=="supported")
   throw new RuntimeFailure("provider_api_unsupported","Ollama did not confirm image support for this model.");
  const remainingMs=Math.floor(deadline-performance.now());
  if(remainingMs<=0)throw new RuntimeFailure("provider_timeout","The model deadline expired during Ollama capability discovery. Increase the Agent’s execution timeout.");
  const messages=request.conversation.map((turn,index)=>turn.role==="tool"?{role:"tool",tool_name:turn.name,content:turn.text}:turn.role==="user"?{role:"user",content:turn.text,...(index===0&&images.length?{images:images.map(image=>image.base64)}:{})}:{role:"assistant",content:turn.text,...(turn.calls.length?{tool_calls:turn.calls.map((call,index)=>({type:"function",function:{index,name:call.name,arguments:call.arguments}}))}:{})});
  const response=await providerPost(baseUrl+"/api/chat",headers,{model:request.model,messages:[{role:"system",content:instructions},...messages],stream:Boolean(dependencies.responseSink),...(!hasTools&&request.outputSchema?{format:request.outputSchema}:{}),options:{num_predict:request.options.maxOutputTokens??4096},...(request.tools.length?{tools:request.tools.map(t=>({type:"function",function:{name:t.name,description:t.description,parameters:t.schema}}))}:{})},remainingMs,200,{...dependencies,uncertainBodyFailure:true,classifyRejection:ollamaChatRejection},dependencies.responseSink ? ollamaTextStream(dependencies.responseSink) : undefined);
  result = parseOllamaProgress(response, request.turn);
  };
  if (browser) {
   await ollama("http://ollama-browser.invalid", { "content-type": "application/json" },
    { fetcher: dependencies.browserOllamaFetch, timeoutMs: request.timeoutMs });
  } else {
   await withDirectOllama(request.configuration, request.timeoutMs, dependencies, async (config, direct) => {
    if ((config.authMode === "bearer") !== Boolean(credential))
     throw new RuntimeFailure("configuration_invalid", "Ollama authentication does not match the connection.");
    await ollama(config.baseUrl, { "content-type": "application/json",
     ...(config.authMode === "bearer" ? { authorization: `Bearer ${credential}` } : {}) }, direct);
   });
  }
 }
 const checked=modelProgressResultSchema.safeParse(result);if(!checked.success)throw invalid();const parsed=checked.data;if(parsed.calls.some(call=>!request.tools.some(tool=>tool.name===call.name)))throw new RuntimeFailure("permission_denied","The model proposed an ungranted tool.");return parsed;
}

export function parseOllamaProgress(response: unknown, turn: number): ModelProgressResult {
 if (!record(response) || !record(response.message) || typeof response.message.content !== "string" || response.done !== true)
  throw invalid();
 const proposed = response.message.tool_calls ?? [];
 if (!Array.isArray(proposed) || proposed.length > 16) throw invalid();
 const calls = proposed.map((call, index) => {
  if (!record(call) || !record(call.function)) throw invalid();
  return { id: `ollama-${turn}-${index}`, name: call.function.name, arguments: call.function.arguments };
 });
 const result = modelProgressResultSchema.safeParse({ version: 1, text: response.message.content, calls,
  ...(typeof response.prompt_eval_count === "number" && typeof response.eval_count === "number"
   ? { usage: { inputTokens: response.prompt_eval_count, outputTokens: response.eval_count } } : {}) });
 if (!result.success) throw invalid();
 return result.data;
}
