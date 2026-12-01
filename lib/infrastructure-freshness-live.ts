import "server-only";
import type { ADTRuntimeDiagnostic } from "./adt-runtime-client.ts";
import {getDeploymentMetadata} from "./deployment-metadata.server.ts";
import {runnerReleaseFreshness} from "./codex-runner-compatibility.ts";
import {RuntimeManagementError} from "./runtime-service-client.ts";
import {type InfrastructureFreshnessUnknownReason} from "./infrastructure-freshness.ts";
import type {RunnerCapabilities} from "./codex-runner-client.ts";
import {diagnoseADTRuntime,workflowRuntimeCommand} from "./workflow-services.ts";
import {adtRuntimeReleaseFreshness} from "./adt-runtime-release.ts";
import {collectInfrastructureFreshness} from "./infrastructure-freshness-service.ts";
import {infrastructureFreshnessServerTtl,INFRASTRUCTURE_FRESHNESS_SERVER_TIMEOUT_MS,type InfrastructureFreshnessSnapshot} from "./infrastructure-freshness.ts";
let cached:{expiresAt:number;snapshot:InfrastructureFreshnessSnapshot}|undefined,inFlight:Promise<InfrastructureFreshnessSnapshot>|undefined;
let cacheGeneration=0;
export const resolveRuntimeReleaseFreshness=(diagnostic:{runtimeRevision?:unknown;runtimeReleaseRevision?:unknown})=>adtRuntimeReleaseFreshness(diagnostic);
export function runtimeFreshnessFromDiagnostic(diagnostic: ADTRuntimeDiagnostic) {
 const freshness=resolveRuntimeReleaseFreshness(diagnostic);
 const reason:InfrastructureFreshnessUnknownReason|undefined=diagnostic.configured===false?"configuration_missing":
  diagnostic.authenticationAccepted===false?"authentication_rejected":diagnostic.reachable===false?"service_unreachable":
  diagnostic.readinessFailure&&["response_body_unreadable","response_json_invalid","response_schema_invalid","response_too_large"].includes(diagnostic.readinessFailure.cause)?"response_invalid":
  diagnostic.protocolCompatible===false?"protocol_incompatible":undefined;
 return {...freshness,...(freshness.state==="unknown"&&reason?{unknownReason:reason}:{}),
  redeployTargets:diagnostic.protocolCompatible?diagnostic.redeployTargets??[]:[]};
}
async function collectLiveInfrastructureFreshness(){
 return collectInfrastructureFreshness({workerRevision:getDeploymentMetadata()?.commitSha,
  runtimeFreshness:async()=>runtimeFreshnessFromDiagnostic(await diagnoseADTRuntime()),
  runnerFreshness:async()=>{
   try{return runnerReleaseFreshness(await workflowRuntimeCommand<RunnerCapabilities>({operation:"runner.release"}))}
   catch(error){
    const code=error instanceof RuntimeManagementError?error.code:undefined;
    const reason:InfrastructureFreshnessUnknownReason=code==="runtime_authentication_failed"?"authentication_rejected":
     code==="runtime_not_configured"?"configuration_missing":code==="protocol_incompatible"?"protocol_incompatible":
     code==="runtime_response_invalid"?"response_invalid":code==="runtime_transport_unavailable"?"service_unreachable":"observation_unavailable";
    return {state:"unknown",unknownReason:reason};
   }
  },timeoutMs:INFRASTRUCTURE_FRESHNESS_SERVER_TIMEOUT_MS});
}

export async function getFreshInfrastructureFreshnessSnapshot() {
 const generation=++cacheGeneration;
 const snapshot=await collectLiveInfrastructureFreshness();
 if(generation===cacheGeneration)cached={snapshot,expiresAt:Date.now()+infrastructureFreshnessServerTtl(snapshot)};
 return snapshot;
}

export async function getInfrastructureFreshnessSnapshot(now=Date.now()) {
 if(cached&&cached.expiresAt>now)return cached.snapshot;
 if(inFlight)return inFlight;
 const promise=getFreshInfrastructureFreshnessSnapshot().finally(()=>{if(inFlight===promise)inFlight=undefined});
 inFlight=promise;
 return promise;
}

export function invalidateInfrastructureFreshnessCache() {
 cacheGeneration++;
 cached=undefined;
 inFlight=undefined;
}

export function clearInfrastructureFreshnessCacheForTests(){invalidateInfrastructureFreshnessCache()}
