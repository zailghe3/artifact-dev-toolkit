"use client";
import {useState} from "react";
import {useRouter} from "next/navigation";
import {z} from "zod";
import {ApiRequestError, apiErrorMessage, apiRequest, fetchApiResponse, invalidApiResponse} from "@/lib/api-request";
import {ActionFeedback} from "./ActionFeedback";
import {PendingButtonContent} from "./PendingButtonContent";
import {buttonStyles} from "./Ui";

type TestFailure={error?:string;stage?:string;httpStatus?:number};
type Feedback={kind:"success"|"error";message:string;detail?:string};
const stageLabels:Record<string,string>={transport:"WSS transport",upgrade:"WSS upgrade",login:"Adrian login",policy:"Adrian policy",sdk:"Adrian SDK",runtime:"ADT Runtime"};
const testReceipt=z.object({state:z.literal("ready"),provider:z.literal("adrian"),profileId:z.string(),
 policyMode:z.literal("block"),safeCode:z.literal("ready")});

export function securityTestFailureFeedback(value:TestFailure):Feedback{
 const stage=typeof value.stage==="string"?stageLabels[value.stage]:undefined,status=Number.isInteger(value.httpStatus)&&value.httpStatus!>=100&&value.httpStatus!<=599?`HTTP ${value.httpStatus}`:undefined;
 return{kind:"error",message:typeof value.error==="string"&&value.error?value.error:"test failed.",...((stage||status)?{detail:[stage,status].filter(Boolean).join(": ")}:{})};
}

export function SecurityProfileActions({id,fileSha}:{id:string;fileSha:string}){
 const router=useRouter(),[pending,setPending]=useState(""),[feedback,setFeedback]=useState<Feedback|null>(null);
 async function action(kind:"test"|"delete"){
  if(pending)return;
  setPending(kind);setFeedback(null);
  const endpoint=`/api/security-profiles/${encodeURIComponent(id)}`;
  try{
   if(kind==="delete"){
    const response=await fetchApiResponse(endpoint,{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({fileSha})});
    if(response.status!==204)throw invalidApiResponse(response.status,true);
    router.push("/security");
    router.refresh();
    return;
   }
   await apiRequest(endpoint+"/test",{method:"POST"},fetch,{readOnly:true,schema:testReceipt.refine(value=>value.profileId===id)});
   setFeedback({kind:"success",message:"Adrian security is ready. Authentication succeeded and Block policy is active."});
  }catch(error){
   const message=apiErrorMessage(error,kind==="test"?"The Security Profile test failed.":"The Security Profile could not be deleted.",
    "Check the profile and its credential status before trying again.");
   const diagnostic=error instanceof ApiRequestError?error.securityTest:undefined;
   setFeedback(securityTestFailureFeedback({error:message,...diagnostic}));
  }finally{setPending("")}
 }
 return <div className="mt-5 flex flex-wrap gap-3"><button className={buttonStyles.secondary} disabled={Boolean(pending)} onClick={()=>void action("test")}>{pending==="test"?<PendingButtonContent pending>Testing…</PendingButtonContent>:"Test"}</button><button className={buttonStyles.danger} disabled={Boolean(pending)} onClick={()=>void action("delete")}>{pending==="delete"?<PendingButtonContent pending>Deleting…</PendingButtonContent>:"Delete"}</button>{feedback?.detail?<p className="w-full text-sm font-semibold">{feedback.detail}</p>:null}<ActionFeedback id="security-action-feedback" kind={feedback?.kind??"error"} message={feedback?.message}/></div>;
}
