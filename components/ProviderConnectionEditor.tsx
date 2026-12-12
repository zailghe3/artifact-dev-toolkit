"use client";
import { normalizeOllamaBaseUrl } from "@/adt-runtime/src/ollama-configuration";
import { LocalOllamaBridge, useLocalOllama } from "@/components/LocalOllamaBridge";
import { ollamaBridgeHeaders, testLocalOllamaModel } from "@/lib/ollama-browser-client";

import {useRef,useState} from "react";
import {useRouter} from "next/navigation";
import {z} from "zod";
import {apiErrorMessage,apiRequest} from "@/lib/api-request";
import {failureCauseLabel} from "@/lib/failure-cause-label";
import {executionFailureEvidenceSchema} from "../adt-runtime/src/provider-execution";
import {failureCategories} from "@/lib/workflow-adapter";
import {definitionIdFromName} from "@/lib/definition-id";
import type {ConnectionDescriptor} from "@/lib/workflow-connections";
import {providerConnectionTestFeedback,canTestProviderConnection} from "@/lib/provider-connection-presentation";
import {VaultCredentialControl} from "@/components/VaultCredentialControl";
import {ADTRuntimeDiagnosticButton} from "@/components/ADTRuntimeDiagnosticButton";
import {FormActions,buttonStyles} from "@/components/Ui";
import {PendingButtonContent} from "@/components/PendingButtonContent";
import {ActionFeedback} from "@/components/ActionFeedback";
import {providerConnectionTypes,getProviderConnectionType,connectionRequestModel,normalizeProviderSafeConfiguration,type ProviderConnectionTypeId,type ProviderConnectionTypePolicy} from "@/lib/provider-connection-types";
import {assertCompatibleConnectionTypeChange,connectionAuthenticationPayload} from "@/lib/provider-authentication-lifecycle";

const modelListReceipt=z.object({models:z.array(z.string().min(1).max(120)).max(8192)});
const connectionSaveReceipt=z.object({connection:z.object({key:z.string().min(1).max(80)})});
const credentialChangeReceipt=z.object({ok:z.literal(true)});
const oauthStartReceipt=z.object({authorizeUrl:z.string().max(4096).url().refine(value=>{
 const url=new URL(value);
 return url.origin==="https://login.microsoftonline.com"&&!url.username&&!url.password&&!url.hash&&
  /^\/[a-f0-9-]{36}\/oauth2\/v2\.0\/authorize$/i.test(url.pathname);
})});
const connectionTestReceipt=z.discriminatedUnion("ok",[
 z.object({ok:z.literal(true),output:z.string().max(4096).optional()}),
 z.object({ok:z.literal(false),category:z.enum(failureCategories),executionDiagnostic:executionFailureEvidenceSchema.optional()}),
]);

export type ProviderConnectionEditorInitial={key:string;name:string;model?:string;runtime:ProviderConnectionTypeId;repositoryRevision?:string;configured?:boolean;connected?:boolean;credentialSource?:ConnectionDescriptor["credentialSource"];providerConfiguration?:ConnectionDescriptor["providerConfiguration"]};
export function OperationFeedback({label,message}:{label:string;message:string}){return message?<p role="status" aria-label={label} className="mt-3 rounded border p-3">{message}</p>:null}
export function providerTestFeedbackAfterCredentialOperation(current:string,credentialChanged:boolean){return credentialChanged?"":current}
export function isCurrentProviderTestSequence(currentSequence:number,testSequence:number){return currentSequence===testSequence}
export function providerConnectionConfigurationPayload(policy:ProviderConnectionTypePolicy,value:unknown){const configuration=normalizeProviderSafeConfiguration(policy,value);return configuration?{configuration}:value!==undefined&&policy.safeConfiguration.forExecution?{configuration:{}}:{}}
export function providerConnectionModelPayload(connectionType:ProviderConnectionTypeId,model:string){return connectionRequestModel(getProviderConnectionType(connectionType)!,model)}

export function ProviderConnectionEditor({initial}:{initial?:ProviderConnectionEditorInitial}){
 const [baseUrl,setBaseUrl]=useState(String(initial?.providerConfiguration?.baseUrl??"")),[authMode,setAuthMode]=useState(initial?.providerConfiguration?.authMode??"none"),[modelsLoaded,setModelsLoaded]=useState(Boolean(initial?.repositoryRevision));
 const router=useRouter(),providerTestSequence=useRef(0),modelDiscoverySequence=useRef(0),editing=!!initial?.repositoryRevision,[name,setName]=useState(initial?.name??""),[key,setKey]=useState(initial?.key??""),[overridden,setOverridden]=useState(!!initial),[credential,setCredential]=useState(""),[workspaceId,setWorkspaceId]=useState(String(initial?.providerConfiguration?.workspaceId??"")),[tenantId,setTenantId]=useState(String(initial?.providerConfiguration?.tenantId??"")),[clientId,setClientId]=useState(String(initial?.providerConfiguration?.clientId??"")),[runtime,setRuntime]=useState<ProviderConnectionEditorInitial["runtime"]>(initial?.runtime??"openai-responses"),[model,setModel]=useState(initial?.model??""),[models,setModels]=useState<string[]>(initial?.model?[initial.model]:[]),[saveError,setSaveError]=useState(""),[modelError,setModelError]=useState(""),[credentialMessage,setCredentialMessage]=useState(""),[providerTestMessage,setProviderTestMessage]=useState(""),[runtimeMessage,setRuntimeMessage]=useState(""),[busy,setBusy]=useState<"models"|"save">(),[testing,setTesting]=useState(false),[credentialPending,setCredentialPending]=useState(false),connectionType=getProviderConnectionType(runtime)!,configurationValue=runtime==="ollama-chat"?{baseUrl,authMode}:runtime==="anthropic-messages"?(workspaceId?{workspaceId}:{}):runtime==="work-iq-rest"?{tenantId,clientId}:undefined,visibleConnectionTypes=editing?providerConnectionTypes.filter(type=>{try{assertCompatibleConnectionTypeChange(getProviderConnectionType(initial!.runtime)!,type);return true}catch{return false}}):providerConnectionTypes;
 const local = useLocalOllama();
 const browser = runtime === "ollama-browser";
 let normalizedBaseUrl = baseUrl;
 if (runtime === "ollama-chat") {
  try { normalizedBaseUrl = normalizeOllamaBaseUrl(baseUrl); } catch { /* validation happens before commissioning */ }
 }
 const destinationChanged = runtime === "ollama-chat" && editing &&
   (normalizedBaseUrl !== initial?.providerConfiguration?.baseUrl || authMode !== initial?.providerConfiguration?.authMode);
 const availableModels = browser ? local.models : models;
 function changeCredential(value:string){setCredential(value);if(runtime==="ollama-chat")invalidateModels()}
 function invalidateModels(){modelDiscoverySequence.current+=1;setBusy(undefined);setModelsLoaded(false);setModels([]);setModel("");setModelError("")}
 async function load(){
  if(busy)return;
  const sequence=++modelDiscoverySequence.current;
  setBusy("models");setModelError("");
  const url=editing&&!destinationChanged?`/api/workflow-connections/${encodeURIComponent(initial!.key)}/models`:"/api/workflow-connections/models";
  try{
   const body={connectionType:runtime,...providerConnectionConfigurationPayload(connectionType,configurationValue),
    ...((editing&&!destinationChanged)||browser||runtime==="ollama-chat"&&authMode==="none"?{}:{credential})};
   const value=await apiRequest(url,{method:"POST",headers:{"content-type":"application/json",...(browser?ollamaBridgeHeaders():{})},body:JSON.stringify(body)},
    fetch,{schema:modelListReceipt,readOnly:true,maxBytes:1_100_000});
   if(!isCurrentProviderTestSequence(modelDiscoverySequence.current,sequence))return;
   setModelsLoaded(true);setModelError("Available models loaded.");setModels(value.models);
   if(!model&&value.models.length)setModel(value.models[0]);
  }catch(error){
   if(isCurrentProviderTestSequence(modelDiscoverySequence.current,sequence))setModelError(apiErrorMessage(error,"Unable to retrieve models."));
  }finally{
   if(isCurrentProviderTestSequence(modelDiscoverySequence.current,sequence))setBusy(undefined);
  }
 }
 async function submit(event:React.FormEvent){
  event.preventDefault();
  if(busy)return;
  setBusy("save");setSaveError("");
  try{
   const modelPayload=providerConnectionModelPayload(runtime,model),configurationPayload=providerConnectionConfigurationPayload(connectionType,configurationValue);
   const authenticationPayload=connectionAuthenticationPayload(connectionType,credential);
   const body=editing?{displayName:name,adapter:runtime,...modelPayload,...configurationPayload,...(destinationChanged?authenticationPayload:{}),repositoryRevision:initial!.repositoryRevision}:
    {connectionKey:key,displayName:name,adapter:runtime,...modelPayload,...configurationPayload,...authenticationPayload,...(runtime==="work-iq-rest"?{clientSecret:credential}:{})};
   const url=editing?`/api/workflow-connections/${encodeURIComponent(initial!.key)}`:"/api/workflow-connections";
   await apiRequest(url,{method:editing?"PUT":"POST",headers:{"content-type":"application/json",...(browser?ollamaBridgeHeaders():{})},body:JSON.stringify(body)},
    fetch,{schema:connectionSaveReceipt.refine(value=>value.connection.key===(initial?.key??key)),maxBytes:65_536});
   router.push(!editing&&runtime==="work-iq-rest"?`/workflows/connections/${encodeURIComponent(key)}/edit`:"/workflows/connections");
   router.refresh();
  }catch(error){
   setSaveError(apiErrorMessage(error,"Unable to save connection.","Check the current connection before saving again."));
  }finally{setBusy(undefined)}
 }
 async function workIqAction(action:"connect"|"disconnect"|"client-secret"){
  if(!initial||credentialPending)return;
  setCredentialPending(true);setCredentialMessage("");
  const url=`/api/workflow-connections/${encodeURIComponent(initial.key)}/work-iq/${action}`;
  try{
   if(action==="connect"){
    const value=await apiRequest(url,{method:"POST"},fetch,{schema:oauthStartReceipt,maxBytes:8192});
    location.assign(value.authorizeUrl);
    return;
   }
   const init:RequestInit=action==="client-secret"?
    {method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({clientSecret:credential,repositoryRevision:initial.repositoryRevision})}:
    {method:"POST"};
   await apiRequest(url,init,fetch,{schema:credentialChangeReceipt,maxBytes:8192});
   if(action==="client-secret")setCredential("");
   credentialFeedback(action==="disconnect"?"Microsoft 365 account disconnected.":"Client secret replaced.",true);
   router.refresh();
  }catch(error){
   setCredentialMessage(apiErrorMessage(error,"The Microsoft 365 connection operation failed.",
    "Check the current Microsoft 365 connection before repeating the operation."));
  }finally{setCredentialPending(false)}
 }
 async function testConnection(){
  const sequence=++providerTestSequence.current;
  setTesting(true);setProviderTestMessage("");
  try{
   const value=await apiRequest(`/api/workflow-connections/${encodeURIComponent(initial!.key)}/test`,{method:"POST"},
    fetch,{readOnly:true,schema:connectionTestReceipt,maxBytes:8192});
   const cause=!value.ok&&value.executionDiagnostic?.cause;
   if(isCurrentProviderTestSequence(providerTestSequence.current,sequence)){
    setProviderTestMessage(providerConnectionTestFeedback(value)+(cause?" "+failureCauseLabel(cause)+".":""));
   }
  }catch(error){
   if(isCurrentProviderTestSequence(providerTestSequence.current,sequence))setProviderTestMessage(apiErrorMessage(error,"Connection test could not be completed."));
  }finally{
   if(isCurrentProviderTestSequence(providerTestSequence.current,sequence))setTesting(false);
  }
 }
 function credentialFeedback(value:string,credentialChanged:boolean){setCredentialMessage(value);setProviderTestMessage(current=>providerTestFeedbackAfterCredentialOperation(current,credentialChanged));if(credentialChanged){providerTestSequence.current+=1;setTesting(false)}}
 const descriptor:ConnectionDescriptor|undefined=editing?{key:initial!.key,name:initial!.name,adapter:initial!.runtime,defaultModel:initial!.model,enabled:!!initial!.configured,configured:!!initial!.configured,management:"git",credentialSource:initial!.credentialSource,repositoryRevision:initial!.repositoryRevision,capabilities:connectionType.capabilities}:undefined;
 return <div className="mt-6 grid max-w-2xl gap-6"><form onSubmit={submit} className="grid gap-4"><p className="text-sm">* Required</p><label>Name *<input className="adt-field" required maxLength={120} value={name} onChange={event=>{setName(event.target.value);if(!overridden)setKey(definitionIdFromName(event.target.value))}}/></label><label>Connection ID *<input className="adt-field" required readOnly={editing} pattern="[a-z0-9]+(?:-[a-z0-9]+)*" maxLength={80} value={key} onChange={event=>{setOverridden(true);setKey(event.target.value)}}/></label><p className="text-sm">Permanent identifier used by Agents to reference this connection. Lowercase letters and numbers separated by hyphens.</p><label>Connection type *<select className="adt-field" value={runtime} onChange={event=>{modelDiscoverySequence.current+=1;setBusy(undefined);setCredential("");setModelsLoaded(false);setRuntime(event.target.value as ProviderConnectionEditorInitial["runtime"]);setModel("");setModels([]);setModelError("")}}>{visibleConnectionTypes.map(type=><option key={type.id} value={type.id}>{type.label}</option>)}</select></label>{runtime==="ollama-chat"&&<><label>Base URL *<input className="adt-field" required maxLength={2048} placeholder="http://ollama:11434" value={baseUrl} onChange={event=>{setBaseUrl(event.target.value);invalidateModels()}}/></label><label>Authentication *<select className="adt-field" value={authMode} onChange={event=>{setAuthMode(event.target.value);setCredential("");invalidateModels()}}><option value="none">None</option><option value="bearer">Bearer API key</option></select></label><p className="text-sm">Direct Ollama Cloud (https://ollama.com) requires Bearer API key authentication. Custom endpoints may use None or Bearer. Use a Docker service name, LAN address or routed hostname reachable from ADT Runtime. To change a bearer-authenticated destination, enter a key for the new destination.</p></>}{((!editing&&connectionType.authentication==="api-key")||(!editing||destinationChanged)&&runtime==="ollama-chat"&&authMode==="bearer")&&<label>API key *<input autoComplete="off" className="adt-field" type="password" required maxLength={8192} value={credential} onChange={event=>changeCredential(event.target.value)}/></label>}{runtime==="work-iq-rest"&&<><label>Tenant ID *<input className="adt-field" required readOnly={!!initial?.connected} value={tenantId} onChange={e=>setTenantId(e.target.value)}/></label><label>Client ID *<input className="adt-field" required readOnly={!!initial?.connected} value={clientId} onChange={e=>setClientId(e.target.value)}/></label>{!editing&&<label>Client secret *<input autoComplete="off" className="adt-field" type="password" required maxLength={8192} value={credential} onChange={event=>changeCredential(event.target.value)}/></label>}</>}{runtime==="anthropic-messages"&&<label>Workspace ID (optional)<input className="adt-field" maxLength={128} pattern="wrkspc_[A-Za-z0-9_-]+" value={workspaceId} onChange={event=>{modelDiscoverySequence.current+=1;setBusy(undefined);setWorkspaceId(event.target.value);setModel("");setModels([]);setModelError("")}}/><span className="text-sm">Use this when the Anthropic API key can access multiple workspaces. Keys scoped to one workspace can leave it blank.</span></label>}{browser&&<LocalOllamaBridge />}{connectionType.model.discovery&&!browser&&<>{runtime==="ollama-chat"&&<p className="text-sm">Model discovery and provider testing run through ADT Runtime because this endpoint may only be reachable from Runtime. Testing checks the selected model without generating text.</p>}{runtime==="openai-agents"&&<p className="text-sm">Model discovery contacts OpenAI directly. Runtime and Adrian diagnostics are independent.</p>}<button type="button" className={buttonStyles.secondary} disabled={Boolean(busy)||(!editing&&!credential&&!(runtime==="ollama-chat"&&authMode==="none"))} aria-busy={busy==="models"} aria-describedby="model-discovery-feedback" onClick={load}><PendingButtonContent pending={busy==="models"}>{busy==="models"?"Loading…":editing?"Refresh available models":"Load available models"}</PendingButtonContent></button><ActionFeedback id="model-discovery-feedback" kind={modelError==="Available models loaded."?"success":"error"} message={modelError}/></>}{connectionType.model.required&&<label>Model *<input className="adt-field" required list="available-models" value={model} onChange={event=>setModel(event.target.value)}/><datalist id="available-models">{availableModels.map(id=><option key={id} value={id}/>)}</datalist></label>}{connectionType.model.discoveryGuidance&&<p className="text-sm">{connectionType.model.discoveryGuidance} Provider testing and ADT Runtime diagnostics are independent of saving.</p>}<FormActions label="Connection save action" feedback={<ActionFeedback id="connection-save-feedback" kind="error" message={saveError}/>}><button className={buttonStyles.primary} disabled={Boolean(busy)||(browser&&local.status!=="connected")||(connectionType.model.required&&availableModels.length===0)||(browser&&!availableModels.includes(model))||(runtime==="ollama-chat"&&(!modelsLoaded||!models.includes(model)))} aria-busy={busy==="save"} aria-describedby="connection-save-feedback"><PendingButtonContent pending={busy==="save"}>{busy==="save"?"Saving…":editing?"Save changes":"Create connection"}</PendingButtonContent></button></FormActions>{browser&&<div>
 <button className={buttonStyles.secondary} type="button" disabled={testing||local.status!=="connected"||!availableModels.includes(model)}
   onClick={()=>{setTesting(true);void testLocalOllamaModel(model).then(setProviderTestMessage,()=>setProviderTestMessage("Local model test failed.")).finally(()=>setTesting(false));}}>Test local model</button>
 <OperationFeedback label="Local model test result" message={providerTestMessage}/></div>}</form>{descriptor&&(connectionType.authentication==="api-key"||runtime==="ollama-chat"&&authMode==="bearer")&&<section className="adt-panel" aria-labelledby="credential-heading"><h2 id="credential-heading" className="text-xl font-bold">Credential</h2><p className="mt-1 text-sm">{descriptor.configured?"A credential is securely configured in the ADT vault. Its value is never displayed.":"The ADT vault credential is missing and must be recovered."}</p><VaultCredentialControl connection={descriptor} onMessage={credentialFeedback}/><OperationFeedback label="Credential operation result" message={credentialMessage}/></section>}{editing&&runtime==="work-iq-rest"&&<section className="adt-panel"><h2 className="text-xl font-bold">Microsoft 365 delegated account</h2><p className="mt-1 text-sm">All Agents using this connection access Work IQ as the Microsoft 365 account connected here.</p><p className="mt-2 font-semibold">Client secret configured (write-only)</p><label className="mt-3 block">Replace client secret<input autoComplete="off" className="adt-field" type="password" maxLength={8192} value={credential} onChange={event=>changeCredential(event.target.value)}/></label><button type="button" disabled={!credential||credentialPending} className={`${buttonStyles.secondary} mt-2`} onClick={()=>void workIqAction("client-secret")}>Replace client secret</button><p className="mt-3 font-semibold">{initial?.connected?"Connected":"Configured — Microsoft 365 account not connected"}</p><div className="mt-3 flex gap-2"><button type="button" className={buttonStyles.secondary} disabled={credentialPending} onClick={()=>void workIqAction("connect")}>{initial?.connected?"Reconnect Microsoft 365 account":"Connect Microsoft 365 account"}</button>{initial?.connected&&<button type="button" className={buttonStyles.secondary} disabled={credentialPending} onClick={()=>void workIqAction("disconnect")}>Disconnect Microsoft 365 account</button>}</div><p className="mt-2 text-sm">Disconnect removes ADT&apos;s delegated authorization. It does not revoke tenant-wide Microsoft administrator consent.</p><OperationFeedback label="Microsoft account operation result" message={credentialMessage}/></section>}{editing&&!browser&&<section className="adt-panel" aria-labelledby="test-heading"><h2 id="test-heading" className="text-xl font-bold">Provider connection test</h2><p className="mt-1 text-sm">Validate the saved provider credential and model without changing this connection.</p><button type="button" className={`${buttonStyles.secondary} mt-3`} disabled={!canTestProviderConnection({busy:testing,configured:runtime==="work-iq-rest"?!!initial!.connected:!!initial!.configured})} aria-busy={testing} onClick={testConnection}><PendingButtonContent pending={testing}>{testing?"Testing…":"Test connection"}</PendingButtonContent></button><OperationFeedback label="Provider connection test result" message={providerTestMessage}/>{connectionType.execution==="adt-runtime"&&<div className="mt-5 border-t pt-4"><h3 className="font-bold">ADT Runtime diagnostic</h3><p className="mt-1 text-sm">Checks the independent ADT Runtime boundary without testing the provider credential or model.</p><div className="mt-3"><ADTRuntimeDiagnosticButton onMessage={setRuntimeMessage}/></div><OperationFeedback label="ADT Runtime diagnostic result" message={runtimeMessage}/></div>}</section>}</div>
}
