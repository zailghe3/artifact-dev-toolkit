"use client";
import {describeDiagnostic} from "@/lib/workflow-diagnostics";
import type {WorkflowTransferResult} from "@/lib/workflow-transfer";
import {useState} from "react";
import {Panel,buttonStyles} from "@/components/Ui";

export function WorkflowTextAuthoring({context,onLoad,onTextChange,error,disabled,editing}:{editing?:boolean;context:string;onLoad:(text:string)=>void;onTextChange:()=>void;error?:Extract<WorkflowTransferResult,{ok:false}>;disabled:boolean}){
 const [text,setText]=useState(""),[feedback,setFeedback]=useState("");
 const report=error?JSON.stringify({diagnostics:error.diagnostics,truncated:error.truncated},null,2):"";
 async function copyDiagnostics(){
  try{await navigator.clipboard.writeText(report);setFeedback("Diagnostics copied.")}
  catch{setFeedback("Select and copy the diagnostics below manually.")}
 }
 async function copy(){
  try{await navigator.clipboard.writeText(context);setFeedback("Authoring context copied.")}
  catch{setFeedback("Clipboard access is unavailable. Expand the authoring context below and select and copy the text manually.")}
 }
 return <Panel aria-labelledby="text-authoring-heading">
  <details>
  <summary id="text-authoring-heading" className="min-h-9 cursor-pointer content-center rounded-md text-lg font-bold focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2">{editing?"Import a proposed edit":"Import / AI authoring context"}</summary>
  {editing?<p className="my-2 text-sm">Paste a transfer with this Workflow’s ID. Review changes against the current revision before saving. Omit layout to keep existing positions and routes.</p>:<>
  <p className="my-2 text-sm">Copy safe authoring context to use with an external authoring tool. ADT sends nothing to an AI service. Paste its Workflow Transfer JSON below to load an unsaved draft, then review and create normally.</p>
  <button type="button" className={buttonStyles.secondary} onClick={copy} disabled={!context}>Copy authoring context</button>
  <details className="my-3"><summary>View authoring context / manual copy</summary><textarea aria-label="Workflow Authoring Context" readOnly value={context} className="adt-field min-h-48 font-mono"/></details>
  </>}
  {feedback&&<p role="status">{feedback}</p>}
  <label>ADT Workflow Transfer JSON<textarea value={text} onChange={event=>{setText(event.target.value);setFeedback("");onTextChange()}} disabled={disabled} spellCheck={false} className="adt-field min-h-48 font-mono"/></label>
  <button type="button" disabled={disabled||!text.trim()} className={buttonStyles.secondary} onClick={()=>onLoad(text)}>{editing?"Load proposed edit":"Load into editor"}</button>
  {error&&<div className="mt-3 space-y-2">
   <div role="alert">
    <strong>Workflow could not be loaded</strong>
    <ul className="list-disc space-y-1 pl-5 text-sm [overflow-wrap:anywhere]">
     {error.diagnostics.map((issue,i)=><li key={i}>{describeDiagnostic(issue)}</li>)}
    </ul>
    {error.truncated&&<p>More issues remain. Correct these and try again.</p>}
   </div>
   <button type="button" className={buttonStyles.secondary} onClick={copyDiagnostics}>Copy diagnostics</button>
   <details><summary>View diagnostic JSON</summary><textarea aria-label="Workflow diagnostics" readOnly value={report} className="adt-field min-h-40 font-mono"/></details>
  </div>}
  </details>
 </Panel>;
}
