"use client";

import Link from "next/link";
import {useRouter} from "next/navigation";
import {useState} from "react";
import {apiErrorMessage,apiRequest,ApiRequestError} from "@/lib/api-request";
import type {AgentDefinitionV1,WorkflowDefinition} from "@/lib/workflow-definitions";
import type {Versioned} from "@/lib/workflow-definition-repository";
import {PendingButtonContent} from "@/components/PendingButtonContent";
import {ActionFeedback} from "@/components/ActionFeedback";
import {EntityActions,EntityCard,buttonStyles} from "@/components/Ui";

type Props = {kind:"agent";items:Versioned<AgentDefinitionV1>[]} | {kind:"workflow";items:Versioned<WorkflowDefinition>[]};

export function DefinitionCatalogue({kind,items}:Props) {
 const router=useRouter(),[errors,setErrors]=useState<Record<string,string>>({}),[pendingId,setPendingId]=useState<string>();
 const [unconfirmed,setUnconfirmed]=useState<Record<string,string>>({});
 async function remove(item:Versioned<AgentDefinitionV1|WorkflowDefinition>) {
  const id=item.definition.id,noun=kind==="agent"?"agent":"workflow",history=kind==="workflow"?" Historical runs are not deleted.":"";
  if(pendingId||unconfirmed[id]===item.fileSha||!confirm(`Delete ${noun} "${item.definition.name}"?\n\nThis removes the ${kind==="workflow"?"Workflow":"Agent"} definition from Git.${history}`))return;
  setPendingId(id);setErrors(current=>({...current,[id]:""}));
  try{
   const endpoint=kind==="agent"?"workflow-agents":"workflow-definitions";
   await apiRequest(`/api/${endpoint}/${encodeURIComponent(id)}`,{
    method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({fileSha:item.fileSha}),
   },undefined,{expectedStatus:204});
   router.refresh();
  }catch(failure){
   if(!(failure instanceof ApiRequestError)||failure.outcome==="unconfirmed"){
    setUnconfirmed(current=>({...current,[id]:item.fileSha}));
    router.refresh();
   }
   setErrors(current=>({...current,[id]:apiErrorMessage(failure,"The definition could not be deleted.",
    "Check the current definition in Git before retrying.")}));
  }finally{setPendingId(undefined)}
 }
 return <section className="grid gap-4"><ul className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">{items.map(item=>{const definition=item.definition,feedbackId=`delete-${definition.id}-feedback`;return <li className="grid min-w-0" key={definition.id}><EntityCard href={`/workflows/${kind==="agent"?"agents":"definitions"}/${definition.id}`} label={`Open ${kind} ${definition.name}`} actions={<div aria-label={`Actions for ${definition.name}`} className="grid w-full gap-2"><EntityActions danger={<button type="button" aria-label={`Delete ${kind} ${definition.name}`} aria-describedby={feedbackId} className={buttonStyles.danger} disabled={Boolean(pendingId)||unconfirmed[definition.id]===item.fileSha} aria-busy={pendingId===definition.id} onClick={()=>remove(item)}><PendingButtonContent pending={pendingId===definition.id}>{pendingId===definition.id?"Deleting…":"Delete"}</PendingButtonContent></button>}><Link className={buttonStyles.secondary} href={`/workflows/${kind==="agent"?"agents":"definitions"}/${definition.id}/edit`}>Edit</Link></EntityActions><ActionFeedback id={feedbackId} kind="error" message={errors[definition.id]}/></div>}><h2 className="text-lg font-bold">{definition.name}</h2><p className="mt-2 text-slate-600 dark:text-slate-300">{definition.description||"No description provided."}</p><p className="mt-3 text-sm">{"connectionKey" in definition?<>Connection: <code>{definition.connectionKey}</code></>:<>{definition.nodes.length} {definition.nodes.length===1?"block":"blocks"}</>}</p></EntityCard></li>})}</ul></section>;
}
