"use client";
import { apiErrorMessage, apiRequest, ApiRequestError, invalidApiResponse } from "@/lib/api-request";
import { useState } from "react";
import {PendingButtonContent} from "@/components/PendingButtonContent";
import type { Artifact } from "@/lib/artifact-repository";
import { deletionRequest, type DeletionResult, type DeletionSnapshot } from "@/lib/deletion-ui";
import { safeGitHubUrl } from "@/lib/edit-ui";
import {buttonStyles} from "@/components/Ui";
export function ArtifactDeleteButton({ artifact, onResult, onStart }: { artifact: Artifact; onResult: (result: DeletionResult) => void; onStart: () => void }) {
 const [snapshot,setSnapshot]=useState<DeletionSnapshot>(); const [loading,setLoading]=useState(false); const [busy,setBusy]=useState(false); const [message,setMessage]=useState(""); const [uncertain,setUncertain]=useState(false);
 async function begin(){if(loading||busy||uncertain)return;onStart();setLoading(true);setMessage("");try{const data=await apiRequest<{currentFileSha?:string;artifact?:Artifact}>("/api/artifacts/"+encodeURIComponent(artifact.id));if(!data?.currentFileSha||data.artifact?.id!==artifact.id)throw invalidApiResponse();setSnapshot({id:data.artifact.id,title:data.artifact.title,currentFileSha:data.currentFileSha})}catch(failure){setMessage(apiErrorMessage(failure,"The current Artifact revision could not be loaded."))}finally{setLoading(false)}}
 async function confirm(){
  if(busy||!snapshot||uncertain)return;
  setBusy(true);setMessage("");
  try{
   const operation=deletionRequest(snapshot),data=await apiRequest<{artifactId?:string;commitUrl?:string}>(operation.endpoint,
    {method:operation.method,headers:{"Content-Type":"application/json"},body:JSON.stringify(operation.body)},undefined,{maxBytes:16_384});
   const commitUrl=safeGitHubUrl(data?.commitUrl,"commit");
   if(!commitUrl||data.artifactId!==snapshot.id)throw invalidApiResponse(undefined,true);
   onResult({kind:"deleted",artifactId:snapshot.id,commitUrl});setSnapshot(undefined);
  }catch(failure){
   if(!(failure instanceof ApiRequestError)||failure.outcome==="unconfirmed"){setUncertain(true);setSnapshot(undefined)}
   setMessage(apiErrorMessage(failure,"Artifact deletion could not be confirmed.","Refresh the library and check GitHub before submitting again."));
  }finally{setBusy(false)}
 }
 return <><button disabled={loading||busy||uncertain} aria-busy={loading} onClick={begin} className={buttonStyles.danger}><PendingButtonContent pending={loading}>{loading?"Loading deletion details…":"Delete"}</PendingButtonContent></button>{snapshot?<div role="alertdialog" aria-modal="true" aria-label={`Delete ${snapshot.title}`} className="order-last basis-full rounded-lg border border-red-300 p-3"><p className="text-sm">Delete <strong>{snapshot.title}</strong> ({snapshot.id})? This removes it from the active branch; Git history remains available for recovery.</p><div className="mt-2 flex gap-2"><button autoFocus disabled={busy} onClick={()=>setSnapshot(undefined)} className={buttonStyles.secondary}>Cancel</button><button disabled={busy} aria-busy={busy} onClick={confirm} className={buttonStyles.danger}><PendingButtonContent pending={busy}>{busy?"Deleting…":"Confirm"}</PendingButtonContent></button></div></div>:null}{message?<p className="order-last basis-full text-sm">{message}</p>:null}</>;
}
