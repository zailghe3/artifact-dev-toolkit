import {NextResponse} from "next/server";
import {requireApiRepositoryAccess} from "@/lib/auth";
import {noStoreHeaders} from "@/lib/auth-core";
import {workflowError} from "@/lib/workflow-http";
import {createSecurityProfileDefinitionRepository,workflowRuntimeCommand} from "@/lib/workflow-services";
import {RemoteRuntimeFailure} from "@/lib/adt-runtime-client";
import {resolveRuntimeReleaseFreshness} from "@/lib/infrastructure-freshness-live";
import type {ProviderDiagnosticFailure} from "@/lib/runtime-provider-management";
import {securityProfileTestMessage} from "@/lib/security-profile-test-presentation";
import {executionFailureEvidenceSchema} from "@/adt-runtime/src/provider-execution";

const sourceFor=(code:string|undefined)=>code?.startsWith("adrian_")||code==="execution_failed"?"adrian":"adt-runtime";

export async function POST(request:Request,{params}:{params:Promise<{id:string}>}) {
  const started=Date.now(),auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;
  try {
    const id=(await params).id,profile=await createSecurityProfileDefinitionRepository(auth.access).get(id);if(!profile)throw new Error("security_profile_missing");
    const wire=await workflowRuntimeCommand<
      { ok: true; result: { runtimeRevision?: string; runtimeReleaseRevision?: number } } | { ok: false; failure: ProviderDiagnosticFailure }
    >({operation:"security.test",repositoryId:auth.access.repositoryId,definition:profile.definition});
    if(!wire.ok){
      const fail=wire.failure;
      throw new RemoteRuntimeFailure(fail.category,"Security enforcement is unavailable.",fail.transportDiagnostics,fail.runtimeCode,
        undefined,fail.runtimeRevision,fail.securityDiagnostic,fail.runtimeReleaseRevision,fail.executionEvidence);
    }
    const result=wire.result;
    const freshness=resolveRuntimeReleaseFreshness(result),runtimeFreshness=freshness.state;
    return NextResponse.json({state:"ready",provider:"adrian",profileId:id,source:"adrian",stage:"ready",safeCode:"ready",policyMode:"block",runtimeRevision:result.runtimeRevision,runtimeReleaseRevision:result.runtimeReleaseRevision,expectedRuntimeReleaseRevision:freshness.expectedReleaseRevision,runtimeFreshness,elapsedMs:Date.now()-started},{headers:noStoreHeaders});
  } catch(error) {
    if(error instanceof RemoteRuntimeFailure){
      const freshness=resolveRuntimeReleaseFreshness({runtimeRevision:error.runtimeRevision,runtimeReleaseRevision:error.runtimeReleaseRevision}),runtimeFreshness=freshness.state,safeCode=securitySafeCode(error),message=securityProfileTestMessage(safeCode,runtimeFreshness,error.securityDiagnostic?.httpStatus);
      const diagnostic=error.securityDiagnostic;
      const executionDiagnostic=executionFailureEvidenceSchema.safeParse(error.executionEvidence).data;
      const requestId=error.transportDiagnostics?.clientRequestId;
      const httpStatus=diagnostic?.httpStatus??error.transportDiagnostics?.httpStatus;
      return NextResponse.json({error:message,source:sourceFor(error.runtimeCode),stage:diagnostic?.stage??"runtime",safeCode,runtimeRevision:error.runtimeRevision,runtimeReleaseRevision:error.runtimeReleaseRevision,expectedRuntimeReleaseRevision:freshness.expectedReleaseRevision,runtimeFreshness,elapsedMs:diagnostic?.elapsedMs??Date.now()-started,
        ...(httpStatus?{httpStatus}:{}),...(diagnostic?.websocketCloseCode?{websocketCloseCode:diagnostic.websocketCloseCode}:{}),...(diagnostic?.policyMode?{policyMode:diagnostic.policyMode}:{}),
        ...(executionDiagnostic?{executionDiagnostic}:{}),...(requestId&&/^[A-Za-z0-9_-]{32}$/.test(requestId)?{requestId}:{})},{status:503,headers:noStoreHeaders});
    }
    return workflowError(error);
  }
}

function securitySafeCode(error:RemoteRuntimeFailure){if(error.runtimeCode?.startsWith("adrian_"))return error.runtimeCode;if(error.runtimeCode==="runtime_authentication_failed")return "runtime_authentication_failed";if(error.runtimeCode==="protocol_incompatible")return "runtime_protocol_incompatible";if(error.runtimeCode==="wrapping_key_invalid")return "runtime_configuration_invalid";if(error.runtimeCode==="credential_invalid")return "runtime_wrapping_key_mismatch";if(error.runtimeCode==="capability_unavailable")return "runtime_capability_missing";if(error.runtimeCode==="runtime_unavailable"||error.category==="connection_unavailable")return "runtime_unreachable";return "security_unavailable"}
