"use client";
import Link from "next/link";
import {readRunnerFailureEvidence} from "@/codex-runner/src/runner-failure-contract";
import {failureCauseLabel} from "@/lib/failure-cause-label";
import { z } from "zod";
import {apiRequest, ApiRequestError, apiErrorMessage} from "@/lib/api-request";
import { useEffect, useState } from "react";
import type { SafeCodexConnectionStatus } from "@/lib/codex-runner-status";
import { buttonStyles } from "./Ui";
import { PendingButtonContent } from "./PendingButtonContent";
import { codexRunnerFailureFeedback, type CodexRunnerFeedback } from "@/lib/codex-runner-feedback";

const ceremonySchema=z.object({loginId:z.string().min(1).max(256),verificationUrl:z.url().refine(value=>{
  const url=new URL(value);return url.protocol==="https:"&&(url.hostname==="openai.com"||url.hostname.endsWith(".openai.com"))&&!url.username&&!url.password&&!url.port;
}),userCode:z.string().min(1).max(64)}).strict();
type Ceremony=z.infer<typeof ceremonySchema>;
const statusSchema=z.object({state:z.enum(["configuration-missing","unavailable","update-required","disconnected","waiting","connected"]),
  label:z.string().min(1).max(128),
  issue:z.object({stage:z.enum(["configuration","capabilities","auth_status"]),
   cause:z.record(z.string(),z.unknown()).transform(readRunnerFailureEvidence),
   transport:z.enum(["timeout","fetch_error","dns_failure","connection_refused","tls_failure","network_connection_lost","aborted"]).optional()}).optional(),
}).passthrough();
function safeFailure(failure:unknown,operation:"connect"|"refresh"|"logout"):CodexRunnerFeedback{
 const error=failure instanceof ApiRequestError?failure:undefined;
 const feedback=codexRunnerFailureFeedback(error?.status??0,{
   ...(error?.signInUrl?{signInUrl:error.signInUrl}:{}),runnerCode:error?.deviceAuthReason?"device_auth_start_failed":undefined,
   deviceAuthReason:error?.deviceAuthReason,
 },operation,window.location.origin);
 return {...feedback,message:apiErrorMessage(failure,feedback.message,"Check Runner status before trying again.",feedback.message)};
}
export function CodexRunnerConnection({ initialStatus }: { initialStatus: SafeCodexConnectionStatus }) {
  const [status, setStatus] = useState(initialStatus), [ceremony, setCeremony] = useState<Ceremony>(), [feedback, setFeedback] = useState<CodexRunnerFeedback>(), [pending, setPending] = useState<"connect" | "logout">();
  async function refresh(){
    try{
      const next=await apiRequest("/api/workflow-connections/codex-runner/status",undefined,undefined,{maxBytes:16_384,schema:statusSchema});
      setStatus(next);setFeedback(undefined);
      if(next.state==="connected")setCeremony(undefined);
    }catch(failure){setFeedback(safeFailure(failure,"refresh"))}
  }
  useEffect(() => { if (!ceremony) return; const timer = setInterval(() => void refresh(), 3000); return () => clearInterval(timer); }, [ceremony]);
  async function connect(){
    setPending("connect");setFeedback(undefined);
    try{
      setCeremony(await apiRequest("/api/workflow-connections/codex-runner/device",{ method: "POST", headers: { "content-type": "application/json" }, body: "{}" },undefined,{maxBytes:4_096,schema:ceremonySchema}));
      setStatus({...status,state:"waiting",label:"Waiting for device authorization"});
    }catch(failure){setFeedback(safeFailure(failure,"connect"))}finally{setPending(undefined)}
  }
  async function logout(){
    setPending("logout");setFeedback(undefined);
    try{
      await apiRequest("/api/workflow-connections/codex-runner/logout",{ method: "POST", headers: { "content-type": "application/json" }, body: "{}" },undefined,{
        maxBytes:4_096,schema:z.object({connected:z.literal(false)}).strict()});
      setCeremony(undefined);await refresh();
    }catch(failure){setFeedback(safeFailure(failure,"logout"));if(failure instanceof ApiRequestError&&failure.outcome==="unconfirmed")void refresh()}
    finally{setPending(undefined)}
  }
  const cause=status.issue?.cause.failureCause??status.issue?.transport;
  const needsAttention = status.state === "unavailable" || status.state === "update-required";
  return <article className="mt-6 adt-panel"><div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="text-xl font-bold">Codex Runner</h2><p className="mt-1">Self-hosted Codex runtime connection</p></div><span className="rounded-full border px-2 py-1 text-sm font-semibold">{status.label}</span></div>{cause&&<p role="status" className="mt-2">{failureCauseLabel(cause)}
   {status.issue?.cause.incidentId&&<> · Reference <code>{status.issue.cause.incidentId}</code></>}</p>}{status.capabilities ? <dl className="mt-3 grid grid-cols-[auto_1fr] gap-x-3 text-sm"><dt>ChatGPT authentication</dt><dd>{status.auth?.connected === true ? "Connected" : status.auth?.connected === false ? "Disconnected" : "Not verified"}</dd><dt>Coding jobs</dt><dd>{status.capabilities.jobExecution ? "Supported" : "Not supported by this Runner"}</dd></dl> : null}{feedback ? <div role="alert" className="mt-4 rounded border p-3"><p>{feedback.message}</p>{feedback.signInUrl ? <a className="mt-2 inline-block underline" href={feedback.signInUrl}>Sign in</a> : null}</div> : null}{ceremony ? <div className="mt-4 rounded border p-3">Open <a className="underline" href={ceremony.verificationUrl} target="_blank" rel="noreferrer">{ceremony.verificationUrl}</a> and enter: <code>{ceremony.userCode}</code></div> : null}<div className="mt-4 flex flex-wrap gap-2">{status.state === "disconnected" ? <button className={buttonStyles.primary} disabled={Boolean(pending)} onClick={() => void connect()}><PendingButtonContent pending={pending === "connect"}>{pending === "connect" ? "Connecting…" : "Connect ChatGPT"}</PendingButtonContent></button> : null}{status.state === "connected" ? <button className={buttonStyles.danger} disabled={Boolean(pending)} onClick={() => void logout()}><PendingButtonContent pending={pending === "logout"}>{pending === "logout" ? "Disconnecting…" : "Disconnect / Logout"}</PendingButtonContent></button> : null}<Link className={buttonStyles.secondary} href="/diagnostics#codex-runner" prefetch={false}>Diagnostics &amp; maintenance</Link></div>{needsAttention ? <p className="mt-3 text-sm font-semibold">Operational attention is required. Use Diagnostics &amp; maintenance for compatibility, probes, job history, and recovery.</p> : null}</article>;
}
