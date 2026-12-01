"use client";

import { z } from "zod";
import {readResponseJson} from "@/lib/bounded-json";
import {ApiRequestError,apiErrorMessage,readApiResponse} from "@/lib/api-request";
import {failureCauseLabel} from "@/lib/failure-cause-label";
import {executionFailureCauseSchema} from "@/adt-runtime/src/provider-execution";
import { useEffect, useRef, useState } from "react";
import {PendingButtonContent} from "@/components/PendingButtonContent";
import {
  infrastructureFreshnessLabel,
  infrastructureFreshnessClientTtl,
  infrastructureRevisionLabel,
  INFRASTRUCTURE_FRESHNESS_CLIENT_TIMEOUT_MS,
  INFRASTRUCTURE_FRESHNESS_CLIENT_TTL_MS,
  parseInfrastructureFreshnessSnapshot,
  type InfrastructureFreshnessSnapshot,
} from "@/lib/infrastructure-freshness";

export type InfrastructureFreshnessQueryState =
  | { status: "checking" }
  | { status: "hidden" }
  | { status: "loaded"; snapshot: InfrastructureFreshnessSnapshot }
  | { status: "superseded" }
  | { status: "unavailable"; failure?: string };

const freshnessPage={maxBytes:32_768,schema:{safeParse(value:unknown){
 const snapshot=parseInfrastructureFreshnessSnapshot(value);
 return snapshot?{success:true as const,data:snapshot}:{success:false as const};
}}};

type CachedValue = { expiresAt: number; snapshot: InfrastructureFreshnessSnapshot };
type FreshnessObservation = { sequence: number; refresh: boolean; result: InfrastructureFreshnessQueryState };
let memoryCache: CachedValue | undefined;
let inFlight: Promise<InfrastructureFreshnessQueryState> | undefined;
let requestSequence = 0;
let latestObservation: FreshnessObservation | undefined;
export function clearInfrastructureFreshnessClientCacheForTests() {
  memoryCache = undefined;
  inFlight = undefined;
  latestObservation = { sequence: ++requestSequence, refresh: false, result: { status: "superseded" } };
}

function readMemoryCache(now = Date.now()): CachedValue | undefined {
  if (memoryCache && memoryCache.expiresAt > now) return memoryCache;
  memoryCache = undefined;
  return undefined;
}

function writeMemoryCache(snapshot: InfrastructureFreshnessSnapshot, now = Date.now()) {
  memoryCache = { expiresAt: now + infrastructureFreshnessClientTtl(snapshot), snapshot };
}

export async function queryInfrastructureFreshness(refresh = false): Promise<InfrastructureFreshnessQueryState> {
  if (refresh) {
    memoryCache = undefined;
  } else {
    const cached = readMemoryCache();
    if (cached) return { status: "loaded", snapshot: cached.snapshot };
    if (inFlight) return inFlight;
  }
  const sequence = ++requestSequence;
  const request = (async (): Promise<InfrastructureFreshnessQueryState> => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), INFRASTRUCTURE_FRESHNESS_CLIENT_TIMEOUT_MS);
    try {
      const path = refresh ? "/api/infrastructure-freshness?refresh=1" : "/api/infrastructure-freshness";
      const response = await fetch(path, { cache: "no-store", signal: controller.signal });
      if (response.status === 401 || response.status === 403) return { status: "hidden" };
      const snapshot = await readApiResponse<InfrastructureFreshnessSnapshot>(response, freshnessPage);
      return { status: "loaded", snapshot };
    } catch (error) {
      const failure = error instanceof ApiRequestError ? apiErrorMessage(error,"Infrastructure status is unavailable.") :
        controller.signal.aborted ? "The infrastructure status request timed out." : "The browser could not reach ADT.";
      return { status: "unavailable", failure };
    } finally {
      window.clearTimeout(timer);
    }
  })().then(next => {
    if (latestObservation && sequence < latestObservation.sequence) {
      // Confirmation can consume a newer forced result, but never a passive cached read.
      return refresh && !latestObservation.refresh ? { status: "superseded" as const } : latestObservation.result;
    }
    latestObservation = { sequence, refresh, result: next };
    if (inFlight === request && next.status === "loaded") writeMemoryCache(next.snapshot);
    return next;
  }).finally(() => {
    if (inFlight === request) inFlight = undefined;
  });
  inFlight = request;
  return request;
}

function initialIndicatorState(): InfrastructureFreshnessQueryState {
  const cached = readMemoryCache();
  return cached ? { status: "loaded", snapshot: cached.snapshot } : { status: "checking" };
}

function pageVisible() {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

export function InfrastructureFreshnessIndicator() {
  const [state, setState] = useState<InfrastructureFreshnessQueryState>(initialIndicatorState);
  const [actions,setActions]=useState<Record<"runtime"|"runner","idle"|"submitting"|"rollout"|"uncertain"|"unavailable">>({runtime:"idle",runner:"idle"});
  const [feedback,setFeedback]=useState<Partial<Record<"runtime"|"runner",string>>>({});
  const pollTimers=useRef(new Set<number>());

  useEffect(() => {
    let active = true;
    let refreshTimer: number | undefined;

    const clearRefreshTimer = () => {
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      refreshTimer = undefined;
    };
    const schedule = (delayMs: number) => {
      clearRefreshTimer();
      refreshTimer = window.setTimeout(run, Math.max(0, delayMs));
    };
    const scheduleFromCache = () => {
      const cached = readMemoryCache();
      schedule(cached ? cached.expiresAt - Date.now() : 0);
    };
    const run = () => {
      refreshTimer = undefined;
      if (!active || !pageVisible()) return;
      void queryInfrastructureFreshness().then((next) => {
        if (!active) return;
        if (next.status !== "superseded") setState(next);
        if (next.status === "hidden") return;
        const cached = readMemoryCache();
        schedule(cached ? cached.expiresAt - Date.now() : INFRASTRUCTURE_FRESHNESS_CLIENT_TTL_MS);
      });
    };
    const refreshExpiredOnReturn = () => {
      if (pageVisible() && !readMemoryCache()) schedule(0);
    };

    scheduleFromCache();
    window.addEventListener?.("focus", refreshExpiredOnReturn);
    globalThis.document?.addEventListener?.("visibilitychange", refreshExpiredOnReturn);
    return () => {
      active = false;
      clearRefreshTimer();
      for(const timer of pollTimers.current)window.clearTimeout(timer);pollTimers.current.clear();
      window.removeEventListener?.("focus", refreshExpiredOnReturn);
      globalThis.document?.removeEventListener?.("visibilitychange", refreshExpiredOnReturn);
    };
  }, []);

  async function pollRedeploy(target:"runtime"|"runner",attempt=1){
    const next=await queryInfrastructureFreshness(true);
    if(next.status!=="superseded")setState(next);
    if(next.status==="loaded"&&next.snapshot.components[target].state==="current"){setActions(value=>({...value,[target]:"idle"}));setFeedback(value=>({...value,[target]:`${target==="runtime"?"Runtime":"Runner"} update confirmed.`}));return}
    if(attempt>=12||next.status==="hidden"){setActions(value=>({...value,[target]:"idle"}));setFeedback(value=>({...value,[target]:"Update not yet confirmed; refresh to check again."}));return}
    const timer=window.setTimeout(()=>{pollTimers.current.delete(timer);void pollRedeploy(target,attempt+1)},5_000);pollTimers.current.add(timer);
  }

  async function redeploy(target:"runtime"|"runner"){
    if(actions[target]!=="idle")return;setActions(value=>({...value,[target]:"submitting"}));setFeedback(value=>({...value,[target]:undefined}));
    try{
      const response=await fetch("/api/infrastructure-redeploy",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({target}),cache:"no-store"});
      if(response.status===401||response.status===403){
        let message="Sign in again to request this update.";
        if(response.status===403){
          const denial=await readResponseJson(response,8192).catch(()=>null) as {error?:unknown;code?:unknown;state?:unknown;message?:unknown}|null;
          if(denial?.error==="Repository authorisation required"||denial?.code==="repository_authorization_denied"){
            message="Repository access is required to request this update. Check your GitHub access or contact an administrator.";
          }else if(denial?.state==="rejected"&&denial.message==="Request origin is invalid."){
            message="Request origin is invalid.";
          }else{
            message="You do not have permission to request this update.";
          }
        }
        setFeedback(current=>({...current,[target]:message}));
        setActions(current=>({...current,[target]:"idle"}));
        return;
      }
      const raw=await readResponseJson(response,8192);
      const result=z.object({state:z.enum(["accepted","unsupported","rejected","ambiguous"]),message:z.string().min(1).max(512),
        diagnostic:z.object({stage:z.enum(["readiness","dispatch","response","webhook"]),requestId:z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
          cause:executionFailureCauseSchema,role:z.enum(["runtime","executor","repository-manager","controller"]).optional(),
          httpStatus:z.number().int().min(100).max(599).optional(),elapsedMs:z.number().int().min(0).max(60_000).optional()}).strict().optional()})
        .safeParse(raw);
      if(!result.success)throw new Error("redeploy_response_invalid");
      const value=result.data,diagnostic=value.diagnostic;
      const message=value.message+(diagnostic?` ${failureCauseLabel(diagnostic.cause)}. Reference ${diagnostic.requestId}.`:"");
      setFeedback(current=>({...current,[target]:message}));
      if(response.status===202&&value.state==="accepted"){setActions(current=>({...current,[target]:"rollout"}));void pollRedeploy(target);return}
      if(value.state==="ambiguous"){setActions(current=>({...current,[target]:"uncertain"}));void pollRedeploy(target);return}
      setActions(current=>({...current,[target]:value.state==="unsupported"?"unavailable":"idle"}));
    }catch{setFeedback(value=>({...value,[target]:"Webhook request outcome is uncertain. Check freshness before trying again."}));setActions(value=>({...value,[target]:"uncertain"}));void pollRedeploy(target)}
  }

  if (state.status === "hidden") return null;
  const label = state.status === "checking" ? "Checking infra…" : state.status === "loaded" ? infrastructureFreshnessLabel(state.snapshot) : "Infrastructure freshness unavailable";
  const revisions = state.status === "loaded" ? infrastructureRevisionLabel(state.snapshot) : undefined;
  const tone = state.status === "loaded" && state.snapshot.state === "current"
    ? "text-emerald-700 dark:text-emerald-300"
    : state.status === "loaded" && state.snapshot.state === "superseded"
      ? "text-amber-700 dark:text-amber-300"
      : "text-slate-500 dark:text-slate-400";
  const dot = state.status === "loaded" && state.snapshot.state === "current" ? "●" : state.status === "loaded" && state.snapshot.state === "superseded" ? "●" : "○";

  return (
    <span className={`inline-block min-w-[9rem] ${tone}`} role="status" aria-live="polite">
      <span aria-hidden="true"> · {dot} </span>
      {state.status==="loaded"&&state.snapshot.state==="superseded"?<>
        {state.snapshot.components.worker.state==="superseded"?<span>App update available</span>:null}
        {(["runtime","runner"] as const).map(target=>state.snapshot.components[target].state==="superseded"?<span key={target}><span aria-hidden="true">{state.snapshot.components.worker.state==="superseded"||target==="runner"&&state.snapshot.components.runtime.state==="superseded"?" · ":""}</span>{state.snapshot.redeployTargets?.includes(target)?<button type="button" disabled={actions[target]!=="idle"} onClick={()=>void redeploy(target)} className="underline-offset-2 hover:text-amber-900 hover:underline disabled:cursor-wait disabled:opacity-70 dark:hover:text-amber-100">{actions[target]==="submitting"||actions[target]==="rollout"||actions[target]==="uncertain"?<PendingButtonContent pending>{actions[target]==="submitting"?`Requesting ${target} update…`:`${target==="runtime"?"Runtime":"Runner"} update requested`}</PendingButtonContent>:`${target==="runtime"?"Runtime":"Runner"} update available`}</button>:<span>{`${target==="runtime"?"Runtime":"Runner"} update available`}</span>}</span>:null)}
      </>:label}
      {state.status==="unavailable"&&state.failure&&<span className="block text-slate-600 dark:text-slate-300">{state.failure}</span>}
      {revisions ? <span className="text-slate-500 dark:text-slate-400"> · {revisions}</span> : null}
      {(["runtime","runner"] as const).map(target=>feedback[target]?<span key={`${target}-feedback`} className="block text-slate-600 dark:text-slate-300">{feedback[target]}</span>:null)}
    </span>
  );
}
