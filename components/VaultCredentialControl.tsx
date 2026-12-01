"use client";import {useState} from "react";import {useRouter} from "next/navigation";import type {ConnectionDescriptor} from "@/lib/workflow-connections";import {buttonStyles} from "./Ui";import {PendingButtonContent} from "./PendingButtonContent";
import {z} from "zod";
import {apiErrorMessage,apiRequest,fetchApiResponse,invalidApiResponse} from "@/lib/api-request";
const credentialReceipt=z.object({credentialConfigured:z.literal(true)});
export function VaultCredentialControl({connection,onMessage}:{connection:ConnectionDescriptor;onMessage:(value:string,credentialChanged:boolean)=>void}){const router=useRouter(),[credential,setCredential]=useState(""),[busy,setBusy]=useState<"save"|"remove">(),vault=connection.credentialSource==="adt-vault";const url=`/api/workflow-connections/${encodeURIComponent(connection.key)}/credential`,headers={"content-type":"application/json"};
 async function save(){
  if(busy)return;
  setBusy("save");
  try{
   await apiRequest(url,{method:vault&&connection.configured?"PUT":"POST",headers,
    body:JSON.stringify({credential,repositoryRevision:connection.repositoryRevision})},fetch,{schema:credentialReceipt});
   setCredential("");
   onMessage("Credential configured.",true);
   router.refresh();
  }catch(error){
   onMessage(apiErrorMessage(error,"Credential could not be configured.","Check the current connection before changing its credential again."),false);
  }finally{setBusy(undefined)}
 }
 async function remove(){
  if(busy||!confirm("Remove this credential? The Git connection will remain configured but unavailable."))return;
  setBusy("remove");
  try{
   const response=await fetchApiResponse(url,{method:"DELETE",headers,
    body:JSON.stringify({repositoryRevision:connection.repositoryRevision})});
   if(response.status!==204)throw invalidApiResponse(response.status,true);
   onMessage("Credential removed.",true);
   router.refresh();
  }catch(error){
   onMessage(apiErrorMessage(error,"Credential could not be removed.","Check the current connection before removing its credential again."),false);
  }finally{setBusy(undefined)}
 }
 return <div className="mt-3 flex flex-wrap items-end gap-2" onClick={event=>event.preventDefault()}><label className="text-sm">{vault?(connection.configured?"Replacement credential":"Recovery credential"):"Credential for ADT vault"}<input aria-label={`Credential for ${connection.name}`} autoComplete="off" type="password" maxLength={8192} value={credential} onChange={event=>setCredential(event.target.value)} className="adt-field"/></label><button className={buttonStyles.secondary} disabled={Boolean(busy)||!credential} aria-busy={busy==="save"} onClick={save}><PendingButtonContent pending={busy==="save"}>{busy==="save"?"Saving…":vault?(connection.configured?"Replace credential":"Recover credential"):"Switch to ADT vault"}</PendingButtonContent></button>{vault&&connection.configured&&<button className={buttonStyles.danger} disabled={Boolean(busy)} aria-busy={busy==="remove"} onClick={remove}><PendingButtonContent pending={busy==="remove"}>{busy==="remove"?"Removing…":"Remove credential"}</PendingButtonContent></button>}</div>}
