"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

type Target = { nodeId:string; iteration:number; attempt:number };

export function CodexDeliverableRecovery({runId,target,cleanup=false}:{runId:string;target:Target;cleanup?:boolean}) {
  const router=useRouter();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState("");
  async function recover() {
    setBusy(true);
    setMessage("");
    try {
      const response=await fetch(`/api/workflow-runs/${encodeURIComponent(runId)}/codex-delivery`,{
        method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(target),
      });
      if(!response.ok)throw new Error("recovery_unavailable");
      const result=await response.json();
      if(!result||typeof result!=="object"||!("status" in result)||
        !["registered","lost","deferred"].includes(String(result.status)))throw new Error("recovery_unavailable");
      if(result.status==="registered"){
        if(!("acknowledgement" in result)||!["confirmed","pending"].includes(String(result.acknowledgement)))
          throw new Error("recovery_unavailable");
        setMessage(result.acknowledgement==="confirmed"?"Deliverables are registered and Runner cleanup is confirmed."
          :"Deliverables are registered in Files. Runner cleanup is still pending. You can retry it from this Run.");
      }else if(result.status==="lost")setMessage("The original delivery is unavailable or failed validation.");
      else setMessage("Recovery is temporarily unavailable. You can retry from this Run.");
      router.refresh();
    } catch {
      setMessage(cleanup?"Runner cleanup could not be confirmed. You can retry it from this Run."
        :"Delivery recovery failed. Refresh the Run and try again.");
    } finally { setBusy(false); }
  }
  return <div className="mt-2">
    <button type="button" className="adt-button adt-button-secondary" disabled={busy} onClick={recover}>
      {cleanup?(busy?"Retrying Runner cleanup…":"Retry Runner cleanup")
        :(busy?"Recovering deliverables…":"Recover deliverables")}
    </button>
    {message&&<p role="status" className="text-sm">{message}</p>}
  </div>;
}
