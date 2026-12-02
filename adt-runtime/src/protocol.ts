import { createHash, createHmac, createPrivateKey, createPublicKey, timingSafeEqual, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import {openAIMaxOutputTokens,openAIReasoningEfforts,openAIVerbosities} from "./openai-model-policy.js";
import {parseOllamaConfiguration} from "./ollama-configuration.js";

export const PROTOCOL_VERSION = "adt-runtime-v1";
export const PROVIDER_EXECUTE_PATH="/v1/executions/provider",PROVIDER_EXECUTION_CAPABILITY="provider-execution";
export const EXECUTE_PATH = "/v1/executions/openai-agents";
export const READINESS_PATH = "/v1/readiness";
export const MCP_DISCOVER_PATH="/v1/tools/mcp/discover",MCP_CALL_PATH="/v1/tools/mcp/call";
export const SECURITY_TEST_PATH="/v1/security/adrian/test",ADRIAN_SECURITY_CAPABILITY="security:adrian",ADRIAN_SECURITY_TEST_CAPABILITY="security:adrian:test";
export const MAX_BODY_BYTES = 1_100_000;
export const MAX_RESPONSE_BYTES = 300_000;
export const AUTH_WINDOW_MS = 5 * 60_000;
export const MAX_NONCES = 10_000;
const text = new TextEncoder();

const bounded = (max: number) => z.string().min(1).max(max);
export const envelopeSchema = z.object({
  version: z.literal(1), keyId: bounded(128), algorithm: z.literal("RSA-OAEP-256+A256GCM"),
  wrappedKey: bounded(2048), nonce: bounded(64), ciphertext: bounded(16_384),
}).strict();
const mcpConfig=z.object({url:z.string().url().max(2048),transport:z.literal("streamable-http")}).strict();
const mcpTool=z.object({name:bounded(128),description:z.string().max(2048).optional(),inputSchema:z.record(z.string(),z.unknown())}).strict();
const authorizedMcpTool=z.object({alias:bounded(64).regex(/^[A-Za-z_][A-Za-z0-9_-]*$/),serverId:bounded(80),server:mcpConfig,tool:mcpTool,credential:envelopeSchema.optional()}).strict();
const runtimeSecurity=z.object({provider:z.literal("adrian"),profileId:bounded(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),endpointUrl:z.string().url().max(2048).refine(value=>{const url=new URL(value);return url.protocol==="wss:"&&!url.username&&!url.password&&!url.search}),decisionTimeoutMs:z.number().int().min(250).max(30_000),credential:envelopeSchema}).strict();
export const executionSchema = z.object({
  protocolVersion: z.literal(PROTOCOL_VERSION), capability: z.literal("openai-agents"),
  requestId: bounded(128), idempotencyKey: bounded(256), agentName: bounded(160),
  instructions: bounded(262_144), input: bounded(262_144), model: bounded(120),
  executionTimeoutMs:z.number().int().min(5_000).max(120_000).default(30_000),
  options: z.object({reasoningEffort:z.enum(openAIReasoningEfforts).optional(),verbosity:z.enum(openAIVerbosities).optional(),maxOutputTokens:z.number().int().positive().max(openAIMaxOutputTokens).optional()}).strict(),
  tools:z.array(z.literal("artifact_search")).max(1).default([]),
  toolGateway:z.object({url:z.string().url().max(2048),authority:bounded(4096)}).strict().optional(),
  mcpTools:z.array(authorizedMcpTool).max(128).default([]),
  runtimeSecurity:runtimeSecurity.optional(),
  credential: envelopeSchema,
}).strict().superRefine((value,context)=>{if(value.tools.length&&!value.toolGateway)context.addIssue({code:"custom",message:"Tool gateway is required.",path:["toolGateway"]});if(new Set(value.mcpTools.map(x=>x.alias)).size!==value.mcpTools.length)context.addIssue({code:"custom",message:"MCP aliases must be unique.",path:["mcpTools"]});});
export type ExecutionRequest = z.infer<typeof executionSchema>;
// Common identity deliberately excludes model, options, tools and credentials.
const providerIdentity={protocolVersion:z.literal(PROTOCOL_VERSION),requestId:bounded(128),idempotencyKey:bounded(256),agentName:bounded(160),instructions:bounded(262_144),input:z.string().max(262_144)};
export const anthropicExecutionSchema=z.object({...providerIdentity,capability:z.literal("anthropic-messages"),model:bounded(120),options:z.object({maxOutputTokens:z.number().int().min(1).max(32768).optional()}).strict(),configuration:z.object({workspaceId:bounded(128).regex(/^wrkspc_[A-Za-z0-9_-]+$/).optional()}).strict().optional(),credential:envelopeSchema}).strict();
export const workIqExecutionSchema=z.object({...providerIdentity,capability:z.literal("work-iq-rest"),options:z.object({timeZone:bounded(255).refine(value=>{try{new Intl.DateTimeFormat("en-US",{timeZone:value});return true}catch{return false}},"Invalid IANA time zone."),webGroundingEnabled:z.boolean().optional()}).strict(),credential:envelopeSchema}).strict();
export const PROVIDER_MODELS_PATH="/v1/providers/models",PROVIDER_MODELS_CAPABILITY="provider-model-discovery";
const ollamaConfiguration=z.unknown().transform((value,context)=>{try{return parseOllamaConfiguration(value)}catch{context.addIssue({code:"custom",message:"Ollama configuration is invalid."});return z.NEVER}});
const ollamaCredential={configuration:ollamaConfiguration,credential:envelopeSchema.optional()};
const checkOllamaCredential=(value:{configuration:{authMode:"none"|"bearer"};credential?:unknown},context:z.RefinementCtx)=>{if(value.configuration.authMode==="bearer"?!value.credential:value.credential!==undefined)context.addIssue({code:"custom",message:"Credential does not match authentication mode.",path:["credential"]})};
export const ollamaExecutionSchema=z.object({...providerIdentity,capability:z.literal("ollama-chat"),model:bounded(120),...ollamaCredential,options:z.object({maxOutputTokens:z.number().int().min(1).max(32768).default(4096),executionTimeoutSeconds:z.number().int().min(5).max(900).default(300)}).strict()}).strict().superRefine(checkOllamaCredential);
export const providerModelsSchema=z.object({protocolVersion:z.literal(PROTOCOL_VERSION),capability:z.literal(PROVIDER_MODELS_CAPABILITY),provider:z.literal("ollama-chat"),requestId:bounded(128),...ollamaCredential}).strict().superRefine(checkOllamaCredential);
export type OllamaExecutionRequest=z.infer<typeof ollamaExecutionSchema>;
export const providerExecutionSchema=z.discriminatedUnion("capability",[executionSchema,anthropicExecutionSchema,workIqExecutionSchema,ollamaExecutionSchema]);
export type AnthropicExecutionRequest=z.infer<typeof anthropicExecutionSchema>;
export type WorkIqExecutionRequest=z.infer<typeof workIqExecutionSchema>;
export type ProviderExecutionRequest=z.infer<typeof providerExecutionSchema>;

export const securityTestSchema=z.object({protocolVersion:z.literal(PROTOCOL_VERSION),capability:z.literal("security:adrian:test"),requestId:bounded(128),profileId:bounded(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),endpointUrl:z.string().url().max(2048).refine(value=>{const url=new URL(value);return url.protocol==="wss:"&&!url.username&&!url.password&&!url.search}),decisionTimeoutMs:z.number().int().min(250).max(30_000),credential:envelopeSchema}).strict();
const mcpBase={protocolVersion:z.literal(PROTOCOL_VERSION),requestId:bounded(128),server:mcpConfig,credential:envelopeSchema.optional()};
export const mcpDiscoverySchema=z.object({...mcpBase,capability:z.literal("mcp:streamable-http:discover")}).strict();
export const mcpCallSchema=z.object({...mcpBase,capability:z.literal("mcp:streamable-http:call"),tool:mcpTool,arguments:z.record(z.string(),z.unknown())}).strict();

export function sha256(value: Uint8Array | string) { return createHash("sha256").update(value).digest("base64url"); }
export function canonical(method:string,path:string,timestamp:string,nonce:string,digest:string,version=PROTOCOL_VERSION) {
  return [version, method.toUpperCase(), path, timestamp, nonce, digest].join("\n");
}
export function signature(secret:string, method:string,path:string,timestamp:string,nonce:string,digest:string,version=PROTOCOL_VERSION) {
  return createHmac("sha256",secret).update(canonical(method,path,timestamp,nonce,digest,version)).digest("base64url");
}

export class ReplayCache {
  private values = new Map<string,number>();
  constructor(readonly max=MAX_NONCES, readonly windowMs=AUTH_WINDOW_MS) {}
  accept(nonce:string, now=Date.now()) {
    for(const [key,expires] of this.values) if(expires<=now)this.values.delete(key);
    if(this.values.has(nonce))return false;
    while(this.values.size>=this.max)this.values.delete(this.values.keys().next().value!);
    this.values.set(nonce,now+this.windowMs); return true;
  }
  get size(){return this.values.size;}
}

export function authenticate(headers:Record<string,string|string[]|undefined>,method:string,path:string,body:Uint8Array,secret:string,replays:ReplayCache,now=Date.now()) {
  return authenticateDigest(headers,method,path,sha256(body),secret,replays,now);
}

export function authenticateDigest(headers:Record<string,string|string[]|undefined>,method:string,path:string,expectedDigest:string,secret:string,replays:ReplayCache,now=Date.now()) {
  const get=(name:string)=>typeof headers[name]==="string"?headers[name]:"";
  const version=get("x-adt-protocol"),timestamp=get("x-adt-timestamp"),nonce=get("x-adt-nonce"),digest=get("x-adt-content-sha256"),provided=get("x-adt-signature");
  if(!/^adt-runtime-v\d{1,3}$/.test(version)||!/^\d{13}$/.test(timestamp)||!/^[A-Za-z0-9_-]{16,128}$/.test(nonce)||!/^[A-Za-z0-9_-]{43}$/.test(digest)||!provided)return false;
  if(Math.abs(now-Number(timestamp))>AUTH_WINDOW_MS||digest!==expectedDigest)return false;
  const expected=signature(secret,method,path,timestamp,nonce,digest,version),a=Buffer.from(expected),b=Buffer.from(provided);
  if(a.length!==b.length||!timingSafeEqual(a,b))return false;
  return replays.accept(nonce,now);
}

function fromB64(value:string){return Buffer.from(value,"base64url");}
function pemDer(pem:string,label:string){const body=pem.replace(`-----BEGIN ${label}-----`,"").replace(`-----END ${label}-----`,"").replace(/\s/g,"");return Buffer.from(body,"base64");}
export async function importPrivateKey(pem:string){return webcrypto.subtle.importKey("pkcs8",pemDer(pem,"PRIVATE KEY"),{name:"RSA-OAEP",hash:"SHA-256"},false,["decrypt"]);}
export async function loadWrappingKey(pem:string){let nodePrivate;try{nodePrivate=createPrivateKey(pem)}catch{throw new Error("private_key_invalid")}let publicDer;try{publicDer=createPublicKey(nodePrivate).export({type:"spki",format:"der"})}catch{throw new Error("wrapping_key_derivation_failed")}let privateKey;try{privateKey=await importPrivateKey(pem)}catch{throw new Error("wrapping_key_import_failed")}return{privateKey,keyId:sha256(publicDer)};}
export async function decryptCredential(envelope:z.infer<typeof envelopeSchema>,privateKey:Awaited<ReturnType<typeof importPrivateKey>>,keyId:string,aad:string){
  const parsed=envelopeSchema.parse(envelope); if(parsed.keyId!==keyId)throw new Error("credential_envelope_invalid");
  try{
    const raw=await webcrypto.subtle.decrypt({name:"RSA-OAEP"},privateKey,fromB64(parsed.wrappedKey));
    const key=await webcrypto.subtle.importKey("raw",raw,{name:"AES-GCM"},false,["decrypt"]);
    const clear=await webcrypto.subtle.decrypt({name:"AES-GCM",iv:fromB64(parsed.nonce),additionalData:text.encode(aad),tagLength:128},key,fromB64(parsed.ciphertext));
    const credential=new TextDecoder().decode(clear);if(!credential||credential.length>8192)throw new Error();return credential;
  }catch{throw new Error("credential_envelope_invalid");}
}
export function secretValue(name:string,environment:Record<string,string|undefined>=process.env){const file=environment[`${name}_FILE`];const value=file?readFileSync(file,"utf8").trim():environment[name]?.trim();if(!value)throw new Error(`${name.toLowerCase()}_missing`);return value;}
