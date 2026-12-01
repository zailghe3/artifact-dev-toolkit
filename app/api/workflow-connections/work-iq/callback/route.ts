import {RuntimeManagementError} from "@/lib/runtime-service-client";
import {NextResponse} from "next/server";import {requireApiRepositoryAccess} from "@/lib/auth";import {createWorkflowConnectionDefinitionRepository,workflowRuntimeCommand,getWorkflowEnvironment} from "@/lib/workflow-services";import {createHash} from "node:crypto";import {normalizeProviderSafeConfiguration,requireProviderConnectionType} from "@/lib/provider-connection-types";
export async function GET(request:Request){const auth=await requireApiRepositoryAccess(request);if(auth instanceof Response)return auth;const url=new URL(request.url),state=url.searchParams.get("state"),code=url.searchParams.get("code"),denied=url.searchParams.has("error");let target="/workflows/connections";try{if(!state)throw new Error("oauth_callback_invalid");const env=await getWorkflowEnvironment(),repositoryId=auth.access.repositoryId,sessionId=createHash("sha256").update(auth.session.id).digest("hex");
const {connectionKey:key}=await workflowRuntimeCommand<{connectionKey:string}>({operation:"work-iq",repositoryId,method:"lookup",arguments:[state,sessionId]});target=`/workflows/connections/${encodeURIComponent(key)}/edit`;if(denied||!code){
 const reason=denied?"work_iq_consent_denied":"oauth_callback_invalid";
 try{await workflowRuntimeCommand({operation:"work-iq",repositoryId,method:"discard",arguments:[state,sessionId]});}
 catch{console.info(JSON.stringify({event:"work_iq_callback_cleanup_failed",cause:reason}));}
 throw new Error(reason)
}const redirectUri=(env as unknown as Record<string,string>).WORK_IQ_OAUTH_REDIRECT_URI,current=await createWorkflowConnectionDefinitionRepository(auth.access).getConnection(key);if(!redirectUri||!current||current.definition.runtime!=="work-iq-rest")throw new Error("connection_unavailable");const config=normalizeProviderSafeConfiguration(requireProviderConnectionType("work-iq-rest"),current.definition.configuration)!;await workflowRuntimeCommand({operation:"work-iq",repositoryId,method:"complete",arguments:[{state,code,sessionId,redirectUri,expected:{connectionKey:key,repositoryRevision:current.fileSha,tenantId:config.tenantId,clientId:config.clientId,secretRef:current.definition.credential!.secretRef}}]});return NextResponse.redirect(new URL(`${target}?workIq=connected`,request.url))}catch(error){
 const safe=error instanceof RuntimeManagementError?error.observation.execution?.cause??error.code:error instanceof Error?error.message:undefined;
 const upstream=error instanceof RuntimeManagementError?error.observation.execution?.upstreamStatus:undefined;
 const status=safe==="work_iq_consent_denied"?"consent-denied":safe==="oauth_binding_changed"||safe==="connection_revision_conflict"?"connection-changed":
  safe==="work_iq_invalid_client"?"client-rejected":safe==="work_iq_invalid_grant"?"grant-rejected":
  safe==="work_iq_consent_required"?"consent-required":safe==="oauth_state_invalid"||safe==="oauth_callback_invalid"?"expired":
  safe==="timeout"||safe==="request_timeout"?"timed-out":upstream===429||safe==="rate_limited"?"rate-limited":
  safe==="unexpected_redirect"||safe==="response_json_invalid"||safe==="response_schema_invalid"||safe==="response_body_unreadable"?"response-invalid":
  upstream===403||safe==="permission_denied"?"access-denied":
  safe==="dns_failure"||safe==="tls_failure"||safe==="connection_refused"||safe==="network_connection_lost"||safe==="provider_unavailable"?"upstream-unavailable":
  typeof safe==="string"&&(safe.startsWith("vault_")||safe.startsWith("postgres_"))?"storage-unavailable":"failed";
 return NextResponse.redirect(new URL(`${target}?workIq=${status}`,request.url));
}}
