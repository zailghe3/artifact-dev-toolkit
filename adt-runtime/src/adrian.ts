import type { ExecutionFailureCause, ExecutionFailureEvidence } from "./provider-execution.js";
import {adrian,Mode,gateToolCallIds,shouldHalt,type EventHandler,type InitOptions,type LlmEndData,type ToolCallRecord,type TokenUsage,type WebSocketClient} from "@secureagentics/adrian";
import type {AgentInputItem,AgentOutputItem,ModelRequest,ModelResponse} from "@openai/agents";
import type {ModelTurnInstrumentation} from "./model-instrumentation.js";
import type {SecurityDecision,ToolSecurityContext,ToolSecurityGate} from "./tools.js";

const securityCauses:Partial<Record<ExecutionFailureCause,string>>={
 adrian_lease_contended:"Another protected execution holds the Adrian lease.",
 adrian_client_missing:"The Adrian enforcement client is unavailable.",
 adrian_call_identity_missing:"The exact tool call identity is unavailable for the security decision.",
 adrian_login_unverified:"Adrian did not acknowledge the enforcement session.",
 adrian_policy_inactive:"Adrian did not report an active policy.",
 adrian_policy_mode_unsupported:"Adrian did not verify Block policy for the tool call.",
 adrian_invalid_verdict:"Adrian returned an invalid tool verdict.",
 adrian_verdict_missing:"Adrian returned no verdict for the exact tool call.",
 adrian_session_disconnected:"Adrian lost the acknowledged session while evaluating the tool call.",
 adrian_verdict_timeout:"The Adrian decision timed out.",
 adrian_event_publication_failed:"ADT could not publish an event required for Adrian enforcement.",
 adrian_policy_denied:"The tool call was denied by the security policy.",
 adrian_sdk_failed:"Adrian enforcement could not initialize or complete the decision.",
};
export class AdrianSecurityUnavailableError extends Error {
 readonly category="security_unavailable";
 readonly retryable=false;
 readonly evidence:ExecutionFailureEvidence;
 readonly safeMessage:string;
 constructor(cause:ExecutionFailureCause){super(cause);this.evidence={cause};this.safeMessage=securityCauses[cause]??"Adrian enforcement is unavailable."}
}
export class AdrianExecutionLeaseUnavailableError extends AdrianSecurityUnavailableError{
 constructor(){super("adrian_lease_contended")}
}
export class SecurityDecisionError extends Error{
 readonly retryable=false;
 readonly category;
 readonly safeMessage;
 readonly evidence?:ExecutionFailureEvidence;
 constructor(readonly outcome:Exclude<SecurityDecision["outcome"],"allow">,cause?:ExecutionFailureCause){
  const category=outcome==="deny"?"security_denied":outcome==="timeout"?"security_timeout":"security_unavailable";
  super(category);this.category=category;this.evidence=cause?{cause}:undefined;
  this.safeMessage=cause&&securityCauses[cause]||"Adrian enforcement is unavailable.";
 }
}

let leaseHeld=false;
export function acquireAdrianExecutionLease(){if(leaseHeld)throw new AdrianExecutionLeaseUnavailableError();leaseHeld=true;let released=false;return()=>{if(!released){released=true;leaseHeld=false}}}
export async function withAdrianExecutionLease<T>(operation:()=>Promise<T>,shutdown:()=>Promise<void>=()=>adrian.shutdown()){const release=acquireAdrianExecutionLease();try{return await operation()}finally{try{await shutdown()}catch{/* Shutdown is best-effort and cannot replace an established outcome. */}release()}}

/** Uses only exact-call lower-level verdict evidence. The SDK's fail-open gate is intentionally not consulted. */
export async function evaluateAdrianToolCall(client:Pick<WebSocketClient,"loginAcked"|"policyActive"|"waitForToolCallVerdict">|null,callId:string|undefined,timeoutMs:number):Promise<SecurityDecision>{
 const started=Date.now();
 const unavailable=(cause:ExecutionFailureCause):SecurityDecision=>({outcome:"unavailable",elapsedMs:Date.now()-started,cause});
 if(!client)return unavailable("adrian_client_missing");
 if(!callId)return unavailable("adrian_call_identity_missing");
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{
  if(!client.loginAcked())return unavailable("adrian_login_unverified");
  if(!client.policyActive())return unavailable("adrian_policy_inactive");
  const verdict=await Promise.race([client.waitForToolCallVerdict(callId,timeoutMs/1000),new Promise<"timeout">(resolve=>{timer=setTimeout(()=>resolve("timeout"),timeoutMs)})]);
  const elapsedMs=Date.now()-started;
  if(!client.loginAcked())return unavailable("adrian_session_disconnected");
  if(!client.policyActive())return unavailable("adrian_policy_inactive");
  if(verdict==="timeout")return{outcome:"timeout",elapsedMs,cause:"adrian_verdict_timeout"};
  if(verdict===null)return unavailable("adrian_verdict_missing");
  if(!verdict||typeof verdict!=="object"||typeof verdict.madCode!=="string"||!verdict.policy)return unavailable("adrian_invalid_verdict");
  if(verdict.policy.mode!==Mode.MODE_BLOCK)return unavailable("adrian_policy_mode_unsupported");
  return shouldHalt(verdict)?{outcome:"deny",elapsedMs,cause:"adrian_policy_denied"}:{outcome:"allow",elapsedMs};
 }catch{return unavailable("adrian_sdk_failed")}finally{clearTimeout(timer)}
}

export class ProductionAdrianSecurityGate implements ToolSecurityGate,ModelTurnInstrumentation{
 private readonly toolRuns=new WeakMap<ToolSecurityContext,string>();
 private terminalFailure:SecurityDecisionError|undefined;
 constructor(private handler:NonNullable<ReturnType<typeof adrian.getHandler>>,private client:WebSocketClient,private timeoutMs:number,private diagnostic?:(decision:SecurityDecision)=>void){}
 async modelTurnStarted({turnId,model,request}:{turnId:string;model:string;request:ModelRequest}){try{await this.handler.handleChatModelStart({name:model},[messages(request)],turnId,undefined,{metadata:{adt_turn_id:turnId}})}catch{throw new AdrianSecurityUnavailableError("adrian_event_publication_failed")}}
 async modelTurnCompleted({turnId,response}:{turnId:string;model:string;response:ModelResponse}){const data:LlmEndData={output:outputText(response.output),toolCalls:response.output.map(toolCall).filter((call):call is ToolCallRecord=>call!==null),usage:usage(response)};try{await this.handler.handleLLMEnd(data,turnId)}catch{throw new AdrianSecurityUnavailableError("adrian_event_publication_failed")}}
 async modelTurnFailed({turnId}:{turnId:string;model:string;error:unknown}){await this.handler.handleLLMError(safeError("model"),turnId)}
 async authorize(input:ToolSecurityContext){const runId=`tool:${input.callId??crypto.randomUUID()}`;this.toolRuns.set(input,runId);try{await this.handler.handleToolStart({name:input.name},safeText(input.arguments),runId,undefined,{tool_call_id:input.callId})}catch{this.toolRuns.delete(input);throw new AdrianSecurityUnavailableError("adrian_event_publication_failed")}const decision=await evaluateAdrianToolCall(this.client,input.callId,this.timeoutMs);this.diagnostic?.(decision);if(decision.outcome!=="allow"){try{await this.handler.handleToolError(safeError("tool"),runId)}catch{}this.toolRuns.delete(input);this.terminalFailure=new SecurityDecisionError(decision.outcome,decision.cause);throw this.terminalFailure}}
 assertNoFailure(){if(this.terminalFailure)throw this.terminalFailure}
 async completed(input:ToolSecurityContext,result:string){await this.handler.handleToolEnd(safeText(result),this.toolRuns.get(input)??`tool:${input.callId??"uncorrelated"}`);this.toolRuns.delete(input)}
 async failed(input:ToolSecurityContext){await this.handler.handleToolError(safeError("tool"),this.toolRuns.get(input)??`tool:${input.callId??"uncorrelated"}`);this.toolRuns.delete(input)}
}

export class AdrianToolDeniedError extends Error{readonly category="provider_rejected";readonly safeMessage="The tool call was blocked by the experimental security observer.";readonly retryable=false;constructor(){super("adrian_tool_denied")}}

function text(value:unknown){return typeof value==="string"?value:JSON.stringify(value??"")}
function secretKey(key:string){
 const value=key.replace(/[^a-z0-9]/gi,"").toLowerCase();
 return /^(?:authorization|proxyauthorization|cookie|setcookie|password|passphrase|pwd|token|ciphertext|wrappedkey|xadtsignature|xadtnonce)$/.test(value)||
  /(?:authority|accesstoken|refreshtoken|bearertoken|apikey|privatekey|password)$/.test(value)||/credential|secret/.test(value);
}
function redactText(value:string){
 return value
  .replace(/-----BEGIN ((?:[A-Z]+ )*PRIVATE KEY)-----[\s\S]*?-----END \1-----/g,"[redacted private key]")
  .replace(/\b((?:proxy[-_])?authorization|set[-_]cookie|cookie|x-adt-signature|x-adt-nonce)\s*:\s*[^\r\n]*/gi,"$1: [redacted]")
  .replace(/\b(bearer|basic) +[A-Za-z0-9._~+/=-]+/gi,"$1 [redacted]")
  .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+@/gi,"$1[redacted]@")
  .replace(/\b((?:api[-_]?key|access[-_]?token|refresh[-_]?token|client[-_]?secret|password|passphrase|token)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,"']+)/gi,"$1[redacted]")
  .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{36,}|github_pat_[A-Za-z0-9_]{22,}_[A-Za-z0-9_]{59,}|sk-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g,"[redacted]");
}
function safeValue(value:unknown):unknown{
 if(Array.isArray(value))return value.map(safeValue);
 if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value as Record<string,unknown>).filter(([key])=>!secretKey(key)).map(([key,item])=>[key,safeValue(item)]));
 if(typeof value==="string"){
  try{const parsed=JSON.parse(value);if(parsed&&typeof parsed==="object")return JSON.stringify(safeValue(parsed))}catch{}
  return redactText(value);
 }
 return value;
}
function safeText(value:unknown){return text(safeValue(value))}
function safeError(kind:"model"|"tool"){const error=new Error(`ADT Runtime ${kind} operation failed.`);error.name="AdrianObservedError";error.stack=undefined;return error}
function messages(request:ModelRequest){
 const result:Array<{role:string;content:string}>=[];
 if(request.systemInstructions)result.push({role:"system",content:safeText(request.systemInstructions)});
 if(typeof request.input==="string")result.push({role:"user",content:safeText(request.input)});
 else for(const item of request.input)result.push(message(item));
 return result;
}
function message(item:AgentInputItem){
 const value=item as unknown as Record<string,unknown>,role=typeof value.role==="string"?value.role:String(value.type??"unknown");
 return{role,content:safeText(value.content??value)};
}
function toolCall(item:AgentOutputItem):ToolCallRecord|null{
 const value=item as unknown as Record<string,unknown>;
 if(value.type!=="function_call"||typeof value.callId!=="string"||typeof value.name!=="string")return null;
 let args:Record<string,never>={};try{const parsed=typeof value.arguments==="string"?JSON.parse(value.arguments):value.arguments;if(parsed&&typeof parsed==="object"&&!Array.isArray(parsed))args=parsed as Record<string,never>}catch{}
 return{id:value.callId,name:value.name,args:safeValue(args) as ToolCallRecord["args"]};
}
function outputText(output:AgentOutputItem[]){return output.flatMap(item=>{const value=item as unknown as Record<string,unknown>;if(value.type!=="message"||!Array.isArray(value.content))return[];return value.content.flatMap(part=>{const p=part as Record<string,unknown>;return typeof p.text==="string"?[safeText(p.text)]:[]})}).join("\n")}
function usage(response:ModelResponse):TokenUsage{
 const value=response.usage as unknown as Record<string,unknown>;
 const prompt=Number(value.inputTokens??value.input_tokens??0),completion=Number(value.outputTokens??value.output_tokens??0);
 return{promptTokens:prompt,completionTokens:completion,totalTokens:Number(value.totalTokens??value.total_tokens??prompt+completion)};
}

/** Runtime-local spike adapter. Production execution never constructs this class by default. */
export class AdrianRuntimeIntegration implements ModelTurnInstrumentation,ToolSecurityGate{
 private readonly toolRuns=new WeakMap<ToolSecurityContext,string>();
 private constructor(private readonly handler:NonNullable<ReturnType<typeof adrian.getHandler>>,private readonly verdictTimeoutSeconds:number){}
 static async create(options:InitOptions&{verdictTimeoutSeconds?:number}){await adrian.init(options);const handler=adrian.getHandler();if(!handler)throw new Error("adrian_handler_unavailable");return new AdrianRuntimeIntegration(handler,options.verdictTimeoutSeconds??options.blockTimeout??30)}
 async modelTurnStarted({turnId,model,request}:{turnId:string;model:string;request:ModelRequest}){await this.handler.handleChatModelStart({name:model},[messages(request)],turnId,undefined,{metadata:{adt_turn_id:turnId}})}
 async modelTurnCompleted({turnId,response}:{turnId:string;model:string;response:ModelResponse}){const data:LlmEndData={output:outputText(response.output),toolCalls:response.output.map(toolCall).filter((call):call is ToolCallRecord=>call!==null),usage:usage(response)};await this.handler.handleLLMEnd(data,turnId)}
 async modelTurnFailed({turnId}:{turnId:string;model:string;error:unknown}){await this.handler.handleLLMError(safeError("model"),turnId)}
 async authorize(input:ToolSecurityContext){
  const runId=`tool:${input.callId??crypto.randomUUID()}`;this.toolRuns.set(input,runId);await this.handler.handleToolStart({name:input.name},safeText(input.arguments),runId,undefined,{tool_call_id:input.callId});
  if(!input.callId){const blocked=new AdrianToolDeniedError();try{await this.handler.handleToolError(safeError("tool"),runId)}catch{}this.toolRuns.delete(input);throw blocked}
  const verdict=await gateToolCallIds(input.callId?[input.callId]:[],adrian.getWebSocketClient(),this.verdictTimeoutSeconds);
  if(verdict.action==="block"){const blocked=new AdrianToolDeniedError();try{await this.handler.handleToolError(safeError("tool"),runId)}catch{}this.toolRuns.delete(input);throw blocked}
 }
 async completed(input:ToolSecurityContext,result:string){await this.handler.handleToolEnd(safeText(result),this.toolRuns.get(input)??`tool:${input.callId??"uncorrelated"}`);this.toolRuns.delete(input)}
 async failed(input:ToolSecurityContext,_error:unknown){await this.handler.handleToolError(safeError("tool"),this.toolRuns.get(input)??`tool:${input.callId??"uncorrelated"}`);this.toolRuns.delete(input)}
 async shutdown(){await adrian.shutdown()}
}

export type {EventHandler};

/** Rebuilds an invocation-local enforcement context from ADT's durable journal. */
export async function authorizeJournaledTool(handler:NonNullable<ReturnType<typeof adrian.getHandler>>,client:WebSocketClient,context:{model:string;instructions:string;conversation:import("./agent-contract.js").Conversation;call:import("./agent-contract.js").ToolProposal;id:string},timeoutMs:number){
 const turnId=`adt:${context.id}`;
 if(!client.loginAcked())throw new AdrianSecurityUnavailableError("adrian_login_unverified");
 if(!client.policyActive())throw new AdrianSecurityUnavailableError("adrian_policy_inactive");
 if(client.blockTimeout(timeoutMs/1000)!==timeoutMs/1000)throw new AdrianSecurityUnavailableError("adrian_policy_mode_unsupported");
 try{
  await handler.handleChatModelStart({name:context.model},[[{role:"system",content:safeText(context.instructions)},...context.conversation.map(turn=>({role:turn.role,content:safeText(turn)}))]],turnId);
  await handler.handleLLMEnd({output:"",toolCalls:[{id:context.call.id,name:context.call.name,args:safeValue(context.call.arguments) as ToolCallRecord["args"]}],usage:{promptTokens:0,completionTokens:0,totalTokens:0}},turnId);
 }catch{throw new AdrianSecurityUnavailableError("adrian_event_publication_failed")}
 const gate=new ProductionAdrianSecurityGate(handler,client,timeoutMs);await gate.authorize({name:context.call.name,arguments:context.call.arguments,callId:context.call.id});return{outcome:"allow" as const};
}
