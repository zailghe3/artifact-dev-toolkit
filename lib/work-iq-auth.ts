import {readResponseJson,ResponseJsonError} from "./bounded-json.ts";
import {classifyTransportException} from "./safe-transport-exception.ts";
import {executionFailureCauseSchema,type ExecutionFailureEvidence} from "../adt-runtime/src/provider-execution.ts";
import {vaultFailureEvidence} from "./provider-credential-vault.ts";
import {z} from "zod";
import type {D1ProviderCredentialVault} from "./provider-credential-vault.ts";
import type {ConnectionDescriptor,ResolvedConnection} from "./workflow-connections.ts";
import {normalizeProviderSafeConfiguration,requireProviderConnectionType} from "./provider-connection-types.ts";
import type {FailureCategory} from "./workflow-adapter.ts";

export const WORK_IQ_SCOPE="api://workiq.svc.cloud.microsoft/WorkIQAgent.Ask";
export const WORK_IQ_SCOPES=`${WORK_IQ_SCOPE} offline_access`;
export const WORK_IQ_TOKEN_TIMEOUT_MS=15_000;
const bundleSchema=z.object({version:z.literal(1),kind:z.literal("work-iq-rest"),clientSecret:z.string().min(1).max(8192),refreshToken:z.string().min(1).max(16384).optional(),authorizationContextId:z.string().regex(/^ctx_[A-Za-z0-9_-]{32,128}$/).optional(),connectedAt:z.string().datetime().optional()}).strict().superRefine((v,c)=>{if(Boolean(v.refreshToken)!==Boolean(v.authorizationContextId))c.addIssue({code:"custom",message:"Invalid delegated authorization."})});
export type WorkIqPrivateBundle=z.infer<typeof bundleSchema>;
export function parseWorkIqPrivateBundle(value:string){let parsed:unknown;try{parsed=JSON.parse(value)}catch{throw new Error("connection_unavailable")}return bundleSchema.parse(parsed)}
export function serializeWorkIqPrivateBundle(value:WorkIqPrivateBundle){return JSON.stringify(bundleSchema.parse(value))}
export function createWorkIqPrivateBundle(clientSecret:string){return serializeWorkIqPrivateBundle({version:1,kind:"work-iq-rest",clientSecret})}
export function newAuthorizationContextId(){const bytes=crypto.getRandomValues(new Uint8Array(32));return `ctx_${Buffer.from(bytes).toString("base64url")}`}

export class WorkIqAuthenticationFailure extends Error {
 readonly category:FailureCategory;
 readonly executionEvidence?:ExecutionFailureEvidence;
 constructor(category:FailureCategory,evidence?:ExecutionFailureEvidence){
  super(category);this.category=category;this.executionEvidence=evidence;
 }
}
export const workIqAuthenticationFailure=(category:FailureCategory,cause?:ExecutionFailureEvidence["cause"],upstreamStatus?:number)=>
 new WorkIqAuthenticationFailure(category,cause?{cause,upstreamStatus}:undefined);
type Vault=Pick<D1ProviderCredentialVault,"resolveWithRevision"|"replaceIfRevision">;
type Fetcher=(input:string|URL,init?:RequestInit)=>Promise<Response>;
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);
export async function fetchWorkIqToken(url:string,body:URLSearchParams,fetcher:Fetcher=fetch,timeoutMs=WORK_IQ_TOKEN_TIMEOUT_MS,requireRefresh=false){
 const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined,status:number|undefined;
 const timeout=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{
  reject(status!==undefined&&status>=400?tokenHttpFailure(status,undefined,"timeout"):
   workIqAuthenticationFailure("provider_timeout","timeout",status));
  controller.abort();
 },timeoutMs)});
 try{
  const request=async()=>{
   const response=await fetcher(url,{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded"},
    body,signal:controller.signal,redirect:"manual"});
   status=response.status;
   return readWorkIqTokenResponse(response,requireRefresh);
  };
  return await Promise.race([request(),timeout]);
 }catch(error){
  if(error instanceof WorkIqAuthenticationFailure)throw error;
  throw workIqAuthenticationFailure("provider_unavailable",
   executionFailureCauseSchema.safeParse(classifyTransportException(error).reason).data??"unknown",status);
 }finally{if(timer)clearTimeout(timer)}
}
function tokenHttpFailure(status:number,code?:unknown,secondaryCause?:ExecutionFailureEvidence["cause"]){
 const cause=code==="invalid_grant"?"work_iq_invalid_grant":code==="invalid_client"?"work_iq_invalid_client":
  code==="consent_required"||code==="interaction_required"?"work_iq_consent_required":"http_rejected";
 const category=status===400||status===401?"authentication_failed":status===403?"permission_denied":
  status===429?"rate_limited":status>=500?"provider_unavailable":"configuration_invalid";
 return new WorkIqAuthenticationFailure(category,{cause,upstreamStatus:status,...(secondaryCause?{secondaryCause}:{})});
}
async function readWorkIqTokenResponse(response:Response,requireRefresh:boolean){
 if(response.status>=300&&response.status<400){
  void response.body?.cancel().catch(()=>undefined);
  throw workIqAuthenticationFailure("malformed_response","unexpected_redirect",response.status);
 }
 let payload:unknown;
 let decodingFailure:ResponseJsonError["causeCode"]|undefined;
 try{payload=await readResponseJson(response,65_536)}catch(error){
  decodingFailure=error instanceof ResponseJsonError?error.causeCode:"response_body_unreadable";
  if(response.ok)throw workIqAuthenticationFailure("malformed_response",decodingFailure,response.status);
 }
 if(!response.ok)throw tokenHttpFailure(response.status,object(payload)?payload.error:undefined,decodingFailure);
 if(!object(payload)||typeof payload.access_token!=="string"||!payload.access_token||payload.access_token.length>32_768||
    payload.token_type!=="Bearer"||payload.refresh_token!==undefined&&
    (typeof payload.refresh_token!=="string"||!payload.refresh_token||payload.refresh_token.length>16_384))
  throw workIqAuthenticationFailure("malformed_response","response_schema_invalid",response.status);
 const replacementRefreshToken=typeof payload.refresh_token==="string"?payload.refresh_token:undefined;
 if(requireRefresh&&!replacementRefreshToken)throw workIqAuthenticationFailure("authentication_failed","work_iq_refresh_token_missing",response.status);
 return {accessToken:payload.access_token,replacementRefreshToken};
}
export async function readWorkIqCredential(ref:string,vault:Pick<D1ProviderCredentialVault,"resolveWithRevision">){
 let stored:Awaited<ReturnType<typeof vault.resolveWithRevision>>;
 try{stored=await vault.resolveWithRevision(ref)}catch(error){
  throw new WorkIqAuthenticationFailure("connection_unavailable",vaultFailureEvidence(error,"vault_read_failed"));
 }
 try{return {...stored,bundle:parseWorkIqPrivateBundle(stored.value)}}catch{
  throw workIqAuthenticationFailure("connection_unavailable","work_iq_credential_bundle_invalid");
 }
}
export async function redeemWorkIqRefreshToken(configuration:unknown,bundle:WorkIqPrivateBundle,fetcher:Fetcher=fetch,timeoutMs=WORK_IQ_TOKEN_TIMEOUT_MS){
 let config:Readonly<Record<string,string>>;try{config=normalizeProviderSafeConfiguration(requireProviderConnectionType("work-iq-rest"),configuration)!}catch{throw workIqAuthenticationFailure("configuration_invalid")}
 if(!bundle.refreshToken||!bundle.authorizationContextId)throw workIqAuthenticationFailure("connection_unavailable","work_iq_refresh_token_missing");
 const body=new URLSearchParams({client_id:config.clientId,client_secret:bundle.clientSecret,grant_type:"refresh_token",refresh_token:bundle.refreshToken,scope:WORK_IQ_SCOPES});
 return fetchWorkIqToken(`https://login.microsoftonline.com/${config.tenantId}/oauth2/v2.0/token`,body,fetcher,timeoutMs);
}
function assertWorkIqSnapshot(key:string,snapshot:ConnectionDescriptor){if(snapshot.adapter!=="work-iq-rest"||snapshot.key!==key||snapshot.management!=="git"||snapshot.credentialSource!=="adt-vault"||!snapshot.credentialSecretRef||!snapshot.authorizationContextId)throw workIqAuthenticationFailure("connection_unavailable")}
export async function resolveWorkIqSnapshotAuthorization(key:string,snapshot:ConnectionDescriptor,vault:Pick<D1ProviderCredentialVault,"resolveWithRevision">):Promise<ConnectionDescriptor>{
 assertWorkIqSnapshot(key,snapshot);
 const {bundle}=await readWorkIqCredential(snapshot.credentialSecretRef!,vault);
 if(!bundle.refreshToken)throw workIqAuthenticationFailure("connection_unavailable","work_iq_refresh_token_missing");
 if(bundle.authorizationContextId!==snapshot.authorizationContextId)
  throw workIqAuthenticationFailure("connection_unavailable","work_iq_authorization_context_changed");
 return {...snapshot,enabled:true};
}
export async function assertWorkIqConfigurationMutable(secretRef:string,vault:Pick<D1ProviderCredentialVault,"resolveWithRevision">){
 const {bundle}=await readWorkIqCredential(secretRef,vault);
 if(bundle.refreshToken||bundle.authorizationContextId)throw new Error("delegated_account_disconnect_required");
}
export async function resolveWorkIqConnection(key:string,snapshot:ConnectionDescriptor,vault:Vault,fetcher:Fetcher=fetch,timeoutMs=WORK_IQ_TOKEN_TIMEOUT_MS):Promise<ResolvedConnection>{
 assertWorkIqSnapshot(key,snapshot);
 const ref=snapshot.credentialSecretRef!,first=await readWorkIqCredential(ref,vault),{bundle}=first;
 if(!bundle.refreshToken)throw workIqAuthenticationFailure("connection_unavailable","work_iq_refresh_token_missing");
 if(bundle.authorizationContextId!==snapshot.authorizationContextId)
  throw workIqAuthenticationFailure("connection_unavailable","work_iq_authorization_context_changed");
 const token=await redeemWorkIqRefreshToken(snapshot.providerConfiguration,bundle,fetcher,timeoutMs);
 let saved=true;
 if(token.replacementRefreshToken){
  const replacement=serializeWorkIqPrivateBundle({...bundle,refreshToken:token.replacementRefreshToken});
  try{saved=await vault.replaceIfRevision(ref,first.revision,replacement)}catch(error){
   throw new WorkIqAuthenticationFailure("connection_unavailable",{
    cause:"work_iq_refresh_token_persistence_failed",secondaryCause:vaultFailureEvidence(error,"vault_write_failed").cause,
   });
  }
 }
 const {bundle:current}=await readWorkIqCredential(ref,vault);
 if(!current.refreshToken||current.authorizationContextId!==snapshot.authorizationContextId)
  throw workIqAuthenticationFailure("connection_unavailable","work_iq_authorization_context_changed");
 if(!saved&&current.refreshToken===bundle.refreshToken)
  throw workIqAuthenticationFailure("connection_unavailable","connection_revision_conflict");
 return {...snapshot,enabled:true,credential:token.accessToken};
}
