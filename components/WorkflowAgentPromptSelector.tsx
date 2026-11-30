"use client";
import {buttonStyles} from "@/components/Ui";
import {z} from "zod";
import {apiErrorMessage,apiRequest} from "@/lib/api-request";
import {useId,useRef,useState} from "react";import type {AgentPrompt} from "@/lib/workflow-definitions";import {AGENT_MASTER_PROMPT_MAX_LENGTH} from "@/lib/workflow-definitions";import {copiedWorkflowAgentPrompt,workflowAgentPromptKeyAction,workflowAgentPromptSelection,type WorkflowAgentPromptDescriptor,type WorkflowAgentPromptSummary} from "@/lib/workflow-agent-prompts";
const searchReceipt = z.object({ prompts: z.array(z.object({
 id: z.string().min(1), title: z.string(), description: z.string(), tags: z.array(z.string()), excerpt: z.string(),
})).max(15) });

export function WorkflowAgentPromptSelector({prompt,setPrompt,initialArtifact}:{prompt:AgentPrompt;setPrompt:(v:AgentPrompt)=>void;initialArtifact?:WorkflowAgentPromptDescriptor}){const id=useId(),timer=useRef<ReturnType<typeof setTimeout>>(undefined),searchRevision=useRef(0),[query,setQuery]=useState(""),[open,setOpen]=useState(false),[prompts,setPrompts]=useState<WorkflowAgentPromptSummary[]>([]),[loading,setLoading]=useState(false),[warning,setWarning]=useState(""),[active,setActive]=useState(0),[selected,setSelected]=useState(initialArtifact),[origin,setOrigin]=useState(initialArtifact);
function search(value:string){
 const revision=++searchRevision.current;
 setQuery(value);
 setOpen(true);
 setLoading(true);
 clearTimeout(timer.current);
 timer.current=setTimeout(async()=>{
  try{
   const result=await apiRequest(`/api/workflow-agent-prompts?q=${encodeURIComponent(value)}`,undefined,undefined,
    {schema:searchReceipt,maxBytes:512_000});
   if(revision!==searchRevision.current)return;
   setPrompts(result.prompts);
   setWarning("");
  }catch(error){
   if(revision!==searchRevision.current)return;
   setPrompts([]);
   setWarning(apiErrorMessage(error,"Artifact Library prompts could not be loaded."));
  }finally{
   if(revision===searchRevision.current){
    setLoading(false);
    setActive(0);
   }
  }
 },150);
}
async function choose(i:number){const chosen=i===prompts.length?undefined:prompts[i];setSelected(chosen);setOrigin(chosen);setPrompt(workflowAgentPromptSelection(chosen));setOpen(false)}
async function copy(artifact:WorkflowAgentPromptDescriptor){
 setLoading(true);
 setWarning("");
 const schema=z.unknown().transform(value=>copiedWorkflowAgentPrompt(value,artifact.id))
  .refine((value):value is AgentPrompt=>value!==undefined);
 try{
  const result=await apiRequest(`/api/artifacts/${encodeURIComponent(artifact.id)}`,undefined,undefined,
   {schema,maxBytes:2_000_000});
  if(result)setPrompt(result);
 }catch(error){
  setWarning(apiErrorMessage(error,"This Artifact prompt could not be copied."));
 }finally{
  setLoading(false);
 }
}
const card=selected??origin,count=prompts.length+1;
if(card)return <section className="grid gap-3"><h2 id={`${id}-label`}>Prompt *</h2><div className="rounded border p-4"><strong>{card.title}</strong><p className="mt-2 text-sm">{card.description||card.excerpt}</p><p className="mt-2 font-medium">{prompt.source==="artifact"?"Referenced from Artifact Library":"Independent custom prompt"}</p>{prompt.source==="artifact"&&<p className="text-sm">Changes to this prompt will be used by future runs.</p>}<label className="mt-3 flex gap-2"><input type="checkbox" role="switch" checked={prompt.source==="custom"} disabled={loading} onChange={e=>{if(e.target.checked)void copy(card);else if(confirm("Discard the unsaved copied prompt and restore the live Artifact reference?"))setPrompt(workflowAgentPromptSelection(card))}}/>Copy this prompt</label><button type="button" className={`${buttonStyles.subtle} mt-3`} onClick={()=>{setSelected(undefined);setOrigin(undefined);setOpen(true)}}>Change prompt</button></div>{warning&&<p role="alert">{warning}</p>}{prompt.source==="custom"&&<label>Master prompt *<textarea name="masterPrompt" required maxLength={AGENT_MASTER_PROMPT_MAX_LENGTH} value={prompt.text} onChange={e=>setPrompt({source:"custom",text:e.target.value})} className="adt-field min-h-32"/></label>}</section>;
return <div className="grid gap-2"><label id={`${id}-label`} htmlFor={`${id}-input`}>Prompt *</label><div className="relative"><input id={`${id}-input`} role="combobox" aria-expanded={open} aria-controls={`${id}-listbox`} aria-activedescendant={open?`${id}-option-${active}`:undefined} aria-autocomplete="list" value={query} placeholder="Search prompts..." onFocus={()=>{setOpen(true);if(!prompts.length&&!loading)search(query)}} onChange={e=>search(e.target.value)} onKeyDown={e=>{const action=workflowAgentPromptKeyAction(e.key,active,count,open);if(!action)return;if(action.type==="move"){e.preventDefault();setActive(action.index)}else if(action.type==="choose"){e.preventDefault();void choose(action.index)}else setOpen(false)}} className="adt-field"/>{open&&<ul id={`${id}-listbox`} role="listbox" aria-labelledby={`${id}-label`} className="adt-listbox absolute z-10 w-full overflow-hidden rounded border shadow-lg">{loading&&<li role="status" className="p-2 text-sm">Loading prompts…</li>}{!loading&&prompts.length===0&&<li className="p-2 text-sm">No matching prompts.</li>}{prompts.map((p,i)=><li key={p.id} id={`${id}-option-${i}`} role="option" aria-selected={active===i} onMouseDown={e=>{e.preventDefault();void choose(i)}} className="cursor-pointer p-2"><strong>{p.title}</strong><span className="block text-sm">{p.description||p.excerpt}</span></li>)}<li id={`${id}-option-${prompts.length}`} role="option" aria-selected={active===prompts.length} onMouseDown={e=>{e.preventDefault();void choose(prompts.length)}} className="cursor-pointer border-t p-2 font-semibold">Custom Prompt</li></ul>}</div>{warning&&<p role="status">{warning} Custom Prompt is still available.</p>}{prompt.source==="custom"&&<label>Master prompt *<textarea name="masterPrompt" required maxLength={AGENT_MASTER_PROMPT_MAX_LENGTH} value={prompt.text} onChange={e=>setPrompt({source:"custom",text:e.target.value})} placeholder="Give this Agent persistent instructions..." className="adt-field min-h-32"/></label>}</div>}
