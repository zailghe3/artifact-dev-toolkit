"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

type Target = { nodeId:string; iteration:number; attempt:number };

export function CodexDeliverableRecovery({runId,target}:{runId:string;target:Target}) {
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
      setMessage(result.status==="registered"?"The original deliverables are registered in Files."
        :result.status==="lost"?"The original delivery is unavailable or failed validation."
        :"Recovery is temporarily unavailable. You can retry from this Run.");
      router.refresh();
    } catch {
      setMessage("Delivery recovery failed. Refresh the Run and try again.");
    } finally { setBusy(false); }
  }
  return <div className="mt-2">
    <button type="button" className="adt-button adt-button-secondary" disabled={busy} onClick={recover}>
      {busy?"Recovering deliverables…":"Recover deliverables"}
    </button>
    {message&&<p role="status" className="text-sm">{message}</p>}
  </div>;
}
