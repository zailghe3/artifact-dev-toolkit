import { catalogueDiagnostic } from "./workflow-authoring-validation.ts";
import { workflowDiagnostics } from "./workflow-diagnostics.ts";
import {GitHubDefinitionFailure} from "./github-definition-response.ts";
import {ManagedCodeRepositoryAuthorizationError} from "./managed-code-repository.ts";
import {CodexRunnerCatalogueError} from "./codex-runner-agent-options.ts";
import {failureCauseLabel} from "./failure-cause-label.ts";
import {executionFailureEvidenceSchema} from "../adt-runtime/src/provider-execution.ts";
import {ProviderCredentialVaultServiceError,vaultFailureEvidence} from "./provider-credential-vault.ts";
import {ProviderCredentialVaultError} from "./provider-credential-vault-crypto.ts";
import {WorkIqAuthenticationFailure} from "./work-iq-auth.ts";
import {managementObservationSchema, runtimeControlOperationErrorResponse, type ManagementFailureCause} from "../adt-runtime/src/runtime-control-contract.ts";
import {RuntimeOperationalSettingsError} from "./adt-runtime-client.ts";
import {RuntimeManagementError} from "./runtime-service-client.ts";
import {ProviderModelCompatibilityError} from "./provider-connection-types.ts";
import {NextResponse} from "next/server";import {ZodError} from "zod";import {noStoreHeaders} from "./auth-core.ts";import {DefinitionConflictError,DefinitionLayoutCollisionError,DefinitionNotFoundError} from "./workflow-definition-repository.ts";
export {readBoundedJson} from "./bounded-json.ts";
const expected:Record<string,{status:number;error:string}>={
 agent_team_cycle:{status:422,error:"Authorised teams cannot contain a delegation cycle."},
 agent_team_too_large:{status:422,error:"The authorised team exceeds the Run's specialist limit."},
 agent_team_member_missing:{status:422,error:"An authorised team member is missing. Review the Agent's team configuration."},
 agent_team_provider_incompatible:{status:422,error:"A selected Agent connection does not support the requested team or planning configuration."},
 agent_team_expansion:{status:422,error:"Execution settings may only narrow the authorised Agent team."},
 agent_team_snapshot_invalid:{status:422,error:"The Run's authorised team configuration is invalid."},
 agent_team_runtime_unavailable:{status:503,error:"The installed Runtime does not support this Agent team configuration."},
 codex_delivery_not_recoverable:{status:409,error:"The selected attempt has no matching completed Codex delivery."},runtime_unavailable:{status:503,error:"ADT Runtime is temporarily unavailable."},runtime_not_configured:{status:503,error:"ADT Runtime is unavailable."},github_broker_unavailable:{status:503,error:"The GitHub credential broker is temporarily unavailable."},missing_workflow:{status:404,error:"Workflow not found."},advisor_provider_incompatible:{status:422,error:"Advisor requires configured connections with journaled Agent support and valid provider settings."},advisor_read_only_required:{status:422,error:"Advisor permits only explicitly granted native ADT read tools and read-only control blocks. Remove external tools, Artifact Search, Codex, publication and conversation continuation."},workflow_idempotency_conflict:{status:409,error:"This submission key belongs to a different request or repository context."},mcp_policy_unverified:{status:409,error:"Trusted tool policy authority is missing or does not match. A policy administrator must review and reauthorize this server."},mcp_policy_conflict:{status:409,error:"Tool policy authority changed or a save is pending. Refresh before retrying."},mcp_policy_tool_unavailable:{status:409,error:"Trusted policy tool identities or schemas changed. A policy administrator must clear or update the policies before discovery."},ollama_configuration_invalid:{status:422,error:"Ollama base URL or authentication mode is invalid."},connection_configuration_immutable:{status:409,error:"Create a new connection to change its endpoint or authentication mode."},configuration_invalid:{status:422,error:"Provider or Runtime configuration is invalid."},provider_rejected:{status:422,error:"The provider rejected the request."},output_too_large:{status:502,error:"Provider response exceeded the permitted size."},provider_request_rejected:{status:502,error:"Provider rejected the model-list request."},security_profile_missing:{status:422,error:"The selected Security Profile is unavailable."},security_profile_in_use:{status:409,error:"This Security Profile is assigned to an Agent. Remove the assignment before deleting it."},security_profile_credential_required:{status:422,error:"An Adrian API key is required for this Security Profile transition."},agent_runtime_security_unsupported:{status:422,error:"The selected connection does not support Runtime security."},security_profile_unavailable:{status:503,error:"Security Profile credential authority is unavailable."},security_unavailable:{status:503,error:"Security enforcement is unavailable."},conversation_source_invalid:{status:422,error:"The selected conversation source is invalid."},conversation_source_incompatible:{status:422,error:"The selected Codex conversation source is not compatible with this Agent."},managed_code_repository_app_access:{status:422,error:"The GitHub App is not installed with access to the selected managed code repository."},managed_code_repository_identity_mismatch:{status:409,error:"The managed code repository identity does not match the trusted Runner environment."},managed_code_repository_temporary_unavailable:{status:503,error:"Managed code repository authorisation is temporarily unavailable."},workflow_revision_not_observed:{status:409,error:"The saved Workflow revision is not yet available for layout validation. Retry layout save."},publish_source_not_agent:{status:422,error:"Publish GitHub PR must be connected directly to an Agent source."},publish_source_agent_missing:{status:422,error:"The Publish GitHub PR source references an Agent that no longer exists."},publish_source_not_codex_runner:{status:422,error:"The Publish GitHub PR source must use a Codex Runner connection."},publish_source_managed_git_required:{status:422,error:"Save the source Agent with managed Git enabled before publishing."},publish_source_environment_required:{status:422,error:"The Publish GitHub PR source Agent needs a managed environment identity."},publish_source_operationally_unavailable:{status:422,error:"The configured managed environment is not currently ready and managed on the Codex Runner."},legacy_run_read_only:{status:409,error:"Legacy runs are read only."},workflow_dependency_incompatible:{status:409,error:"This change would make a Workflow that reuses this Workflow invalid. Update the dependent Workflow first."},publish_source_invalid:{status:422,error:"Publish GitHub PR requires a ready managed Codex Runner Agent source."},unsupported_workflow_topology:{status:422,error:"Workflow graph topology is invalid or unsupported."},agent_tool_runtime_unsupported:{status:422,error:"The selected connection does not support ADT-managed tools."},migration_source_changed:{status:409,error:"The migration source changed since it was inspected. Refresh before trying again."},migration_credential_unavailable:{status:409,error:"The active legacy credential is unavailable. Use credential recovery where available."},mcp_definition_invalid:{status:422,error:"A stored MCP definition is invalid. Repair its definition in Git."},mcp_endpoint_invalid:{status:422,error:"A stored MCP endpoint is invalid. Repair its definition in Git and reauthorise the server. Keep authentication in the credential vault."},authentication_lifecycle_unsupported:{status:422,error:"This connection authentication lifecycle is not supported."},connection_type_change_incompatible:{status:409,error:"Create a new connection when changing provider or authentication type."},credential_source_invalid:{status:409,error:"This connection does not use the ADT credential vault."},connection_revision_required:{status:400,error:"A repository revision is required."},connection_revision_conflict:{status:409,error:"The connection changed since it was loaded."},connection_repository_mutation_uncertain:{status:503,error:"The repository mutation result is uncertain. Refresh before taking another action."},connection_repository_unavailable:{status:503,error:"The connection repository is unavailable."},vault_secret_exists:{status:409,error:"A credential is already configured. Use Replace credential."},vault_secret_unavailable:{status:409,error:"The credential is unavailable."},vault_credential_empty:{status:422,error:"A credential is required."},vault_credential_too_large:{status:413,error:"The credential is too large."},vault_persistence_failed:{status:503,error:"Credential storage could not complete the operation."},migration_source_not_found:{status:404,error:"A persisted migration source was not found."},migration_repository_unavailable:{status:503,error:"Migration state is temporarily unavailable."},codex_capabilities_unavailable:{status:422,error:"Codex Runner capabilities are unavailable."},codex_unavailable:{status:422,error:"Codex is unavailable on this Runner."},codex_job_execution_unavailable:{status:422,error:"The Codex Runner does not support Workflow job execution."},codex_environment_catalog_unavailable:{status:422,error:"The Codex Runner environment catalogue is unavailable."},codex_environment_unavailable:{status:422,error:"The selected Codex Runner environment is unavailable."},codex_auth_status_unavailable:{status:422,error:"ChatGPT connection status is unavailable."},codex_authentication_unavailable:{status:422,error:"ChatGPT is not connected on the Codex Runner."},codex_model_catalog_unavailable:{status:422,error:"The Codex model catalogue is unavailable."},codex_model_unavailable:{status:422,error:"The selected Codex model is unavailable."},codex_reasoning_effort_unavailable:{status:422,error:"The selected reasoning effort is unavailable for this Codex model."},prompt_not_found:{status:422,error:"The referenced prompt does not exist."},prompt_not_prompt_artifact:{status:422,error:"The referenced Artifact is not a prompt."},prompt_too_large:{status:422,error:"The referenced prompt is too large."},workflow_in_use:{status:409,error:"This Workflow is referenced as a reusable block. Remove those references first."},missing_subworkflow:{status:422,error:"A referenced reusable Workflow does not exist."},subworkflow_not_exposed:{status:422,error:"A referenced Workflow is not exposed as a reusable block."},subworkflow_not_v2:{status:422,error:"Only Workflow v2 definitions can be used as reusable blocks."},subworkflow_cycle:{status:422,error:"Reusable Workflow references must not contain a cycle."},subworkflow_depth_exceeded:{status:422,error:"Reusable Workflow nesting is too deep."},subworkflow_expansion_too_large:{status:422,error:"The composed Workflow exceeds graph limits."},agent_in_use:{status:409,error:"This Agent belongs to an authorised team or is used by a Workflow. Remove its references before deleting it."},model_unavailable:{status:422,error:"The selected model is not available to this credential."},display_name_required:{status:422,error:"A display name is required."},reserved_connection_key:{status:422,error:"That connection ID is reserved."},connection_exists:{status:409,error:"A connection with that ID already exists."},git_connection_read_only:{status:409,error:"This connection is Git-managed and read-only in ADT."},authentication_failed:{status:401,error:"Authentication failed."},permission_denied:{status:403,error:"Permission denied."},rate_limited:{status:429,error:"Provider rate limited."},provider_unavailable:{status:503,error:"Provider temporarily unavailable."},provider_timeout:{status:504,error:"Model list request timed out."},malformed_response:{status:502,error:"Unable to retrieve models."},credential_required:{status:422,error:"A credential is required."},provider_secret_key_invalid:{status:503,error:"Provider secret storage is unavailable."},unsupported_adapter:{status:422,error:"The configured connection uses an unsupported adapter."},body_too_large:{status:413,error:"Request body is too large."},invalid_json:{status:400,error:"Request body is invalid."},run_not_found:{status:404,error:"Run not found."},missing_agent:{status:422,error:"A referenced agent does not exist."},connection_unavailable:{status:422,error:"A required connection is unavailable."},invalid_retry:{status:409,error:"The run is not eligible for retry."},invalid_cancellation:{status:409,error:"The run cannot be cancelled."},approval_not_pending:{status:409,error:"This approval request is no longer pending."},approval_wrong_run:{status:404,error:"Approval request not found for this run."},approval_conflict:{status:409,error:"The approval activation conflicts with durable state."},approval_invalid:{status:400,error:"The approval request is invalid."},invalid_step_claim:{status:409,error:"The workflow state changed."},invalid_attempt_state:{status:409,error:"The workflow attempt state changed."},invalid_launch_state:{status:409,error:"The workflow launch state changed."},workflow_launch_unavailable:{status:503,error:"The durable workflow service is temporarily unavailable."}};
const settingsErrors = {
 runtime_settings_not_configured: {status:503,error:"Verify the Worker's Runtime URL and authentication configuration."},
 runtime_settings_transport_unavailable: {status:503,error:"The Worker could not reach ADT Runtime for settings."},
 runtime_settings_timeout: {status:504,error:"ADT Runtime timed out while handling settings."},
 runtime_settings_endpoint_unavailable: {status:502,error:"Verify that Runtime ingress routes the settings endpoint."},
 runtime_settings_response_invalid: {status:502,error:"ADT Runtime returned an invalid settings response."},
 runtime_settings_authentication_failed: {status:503,error:"ADT Runtime rejected the signed settings request. Check service authentication."},
 runtime_settings_protocol_incompatible: {status:502,error:"Verify that the Worker and Runtime support the same settings protocol."},
 runtime_settings_request_rejected: {status:502,error:"ADT Runtime rejected the settings command."},
 runtime_settings_body_too_large: {status:413,error:"The settings request exceeds the permitted size."},
 runtime_settings_unavailable: {status:503,error:"Runtime settings are temporarily unavailable."},
 runtime_settings_nonce_unavailable: {status:503,error:"ADT Runtime could not verify settings request replay protection."},
 runtime_settings_replay_rejected: {status:503,error:"ADT Runtime rejected a replayed settings request."},
 runtime_settings_storage_unavailable: {status:503,error:"ADT Runtime could not access settings storage."},
 runtime_settings_data_invalid: {status:503,error:"ADT Runtime found settings data it could not validate."},
 advisor_settings_conflict: {status:409,error:"Advisor settings changed. Refresh before saving again."},
 runtime_settings_conflict: {status:409,error:"This submission key belongs to a different settings change."},
} satisfies Record<RuntimeOperationalSettingsError["code"],{status:number;error:string}>;


const managementCauses: Partial<Record<ManagementFailureCause, { status?: number; message: string }>> = {
 runtime_url_missing: {message:"Set the Worker’s ADT Runtime URL."},
 runtime_url_invalid: {message:"Check the Worker’s ADT Runtime URL and HTTPS configuration."},
 runtime_authentication_missing: {message:"Configure the Worker’s ADT Runtime authentication secret."},
 runtime_authentication_invalid: {message:"Check the Worker’s ADT Runtime authentication secret configuration."},
 request_signing_failed: {message:"The Worker could not sign the Runtime request. Check service configuration."},
 request_timeout: {status:504,message:"ADT Runtime did not respond before the deadline. Check Runtime readiness and the operation’s current state."},
 request_aborted: {status:502,message:"The request to ADT Runtime was interrupted."},
 dns_failure: {status:502,message:"The Runtime hostname could not be resolved. Check the configured URL and DNS."},
 connection_refused: {status:502,message:"The connection to ADT Runtime was refused. Check Runtime and ingress readiness."},
 tls_failure: {status:502,message:"The TLS connection to ADT Runtime failed. Check the ingress certificate and hostname."},
 network_connection_lost: {status:502,message:"The connection to ADT Runtime was lost. Check the operation’s current state."},
 cross_request_io: {status:502,message:"The Worker could not send this request from its current request context."},
 invalid_request_context: {status:502,message:"The Worker had no valid request context for the Runtime request."},
 platform_subrequest_limit: {status:502,message:"The Worker reached its subrequest limit before it could contact Runtime."},
 unexpected_redirect: {status:502,message:"Runtime ingress returned a redirect. Check routing and service authentication."},
 unexpected_html: {status:502,message:"Runtime ingress returned an HTML page. Check routing and service authentication."},
 response_too_large: {status:502,message:"ADT Runtime returned a response above the permitted size."},
 response_body_unreadable: {status:502,message:"The Worker could not finish reading the ADT Runtime response."},
 response_json_invalid: {status:502,message:"ADT Runtime returned invalid JSON. Check the Runtime endpoint and ingress."},
 response_schema_invalid: {status:502,message:"The ADT Runtime response did not match the expected format."},
 response_correlation_mismatch: {status:502,message:"The ADT Runtime response could not be matched to this request."},
 response_fields_inconsistent: {status:502,message:"ADT Runtime returned contradictory response fields."},
 response_evidence_invalid: {status:502,message:"ADT Runtime returned invalid management evidence."},
 workflow_history_invalid: {status:502,message:"ADT Runtime returned Workflow history in an invalid format."},
 replay_rejected: {status:502,message:"ADT Runtime rejected the signed request as a replay."},
 postgres_connection_failed: {message:"ADT Runtime could not connect to PostgreSQL. Check database readiness."},
 postgres_permission_denied: {message:"PostgreSQL denied the Runtime storage operation. Check the Runtime database role."},
 postgres_query_failed: {message:"An ADT Runtime storage query failed."},
 postgres_transaction_failed: {message:"An ADT Runtime storage transaction failed. Check the operation’s current state."},
 postgres_timeout: {status:504,message:"The ADT Runtime storage operation exceeded its database deadline."},
 unexpected_dispatch_failure: {status:500,message:"ADT Runtime encountered an unexpected error while processing the request."},
 broker_replay_storage_unavailable: {message:"The GitHub credential broker could not verify replay protection storage."},
 github_app_configuration_invalid: {message:"The GitHub credential broker could not use the GitHub App configuration."},
 github_installation_missing: {message:"GitHub could not find the App installation needed for this repository."},
 github_credential_rejected: {message:"GitHub rejected the scoped installation credential request."},
 github_authentication_rejected: {message:"GitHub rejected the App authentication used by the credential broker."},
 github_rate_limited: {status:429,message:"GitHub rate limited the repository credential request."},
 github_timeout: {status:504,message:"GitHub did not respond to the credential broker before the deadline."},
 github_unavailable: {message:"The GitHub credential broker could not reach a healthy GitHub endpoint."},
 github_dns_failure: {message:"The credential broker could not resolve GitHub."},
 github_tls_failure: {message:"The credential broker could not verify its TLS connection to GitHub."},
 github_connection_refused: {message:"The GitHub connection was refused."},
 github_connection_lost: {message:"The connection to GitHub closed during credential issuance."},
 github_response_json_invalid: {status:502,message:"GitHub returned invalid JSON during credential issuance."},
 github_response_schema_invalid: {status:502,message:"GitHub returned an unexpected credential response."},
 github_response_body_unreadable: {status:502,message:"The broker could not finish reading the GitHub credential response."},
 github_response_too_large: {status:502,message:"The GitHub credential response exceeded the permitted size."},
 github_response_invalid: {status:502,message:"GitHub returned an invalid response to the credential broker."},
};
const managementFailures: Record<string, { status: number; message: string }> = {
 managed_publication_failed: {status:502,message:"Managed pull-request publication failed."},
 provider_publish_ambiguous: {status:409,message:"Managed pull-request publication could not be confirmed. Check the repository before taking another action."},
 runtime_not_configured: {status:503,message:"Configure the Worker’s ADT Runtime connection."},
 runtime_transport_unavailable: {status:503,message:"The Worker could not reach ADT Runtime. Check Runtime readiness."},
 runtime_response_invalid: {status:502,message:"ADT Runtime returned an invalid response."},
 runtime_authentication_failed: {status:502,message:"ADT Runtime rejected the signed request. Check service authentication."},
 protocol_incompatible: {status:502,message:"The Worker and ADT Runtime use incompatible management protocols."},
 runtime_request_rejected: {status:502,message:"The Runtime management endpoint rejected the request."},
 invalid_request: {status:502,message:"ADT Runtime rejected the management request format."},
 permission_denied: {status:403,message:"The operation was denied by repository authority."},
 nonce_persistence_unavailable: {status:503,message:"ADT Runtime could not verify replay protection storage."},
 storage_query_unavailable: {status:503,message:"ADT Runtime could not query operational storage."},
 storage_data_invalid: {status:503,message:"ADT Runtime could not validate the stored Workflow state."},
};
const executionMessages: Partial<Record<import("../adt-runtime/src/provider-execution.ts").ExecutionFailureCause,string>> = {
 mcp_endpoint_invalid:"Check the MCP endpoint URL and its permitted network settings.",
 mcp_destination_denied:"The MCP endpoint resolved to a destination blocked by network policy.",
 mcp_catalogue_invalid:"The MCP server returned an invalid tool catalogue.",
 mcp_initialization_failed:"The MCP session could not be initialized. Check the server’s Streamable HTTP support.",
 mcp_redirect_denied:"The MCP endpoint redirected to an unapproved destination.",
 response_too_large:"The upstream response exceeded the permitted size.",
};
const validationMessages: Record<string,string> = {
 invalid_type:"Use the expected value type.", invalid_value:"Choose a supported value.", too_small:"The value is below the permitted minimum.",
 too_big:"The value exceeds the permitted limit.", invalid_format:"Use the expected format.", unrecognized_keys:"Remove unsupported fields.",
};
const validationFields = new Set([
 "nodes","edges","limits","steps","result","id","name","description","schemaVersion","status","executionPolicy","config",
 "agentId","workflowId","displayName","connectionKey","connectionType","configuration","adapterOptions","securityProfileId",
 "type","path","source","target","sourcePort","targetPort","url","endpointUrl","transport","decisionTimeoutMs","fileSha","workflowFileSha",
 "prompt","masterPrompt","provider","credential","credentials","model","input","inputText","initialInput","requestId","response","layout",
 "body","title","tags","data","definition","enabled","revision","reasoningEffort","idempotencyKey","context","conversation","sourceNodeId",
 "includeNodeOutputs","maxStepExecutions","sourceReference","references","versions","tools","defaultModel",
]);

const json = (body: Record<string,unknown>, status: number) => NextResponse.json(body, {status,headers:noStoreHeaders});
const knownMapping = (code: string) => Object.hasOwn(expected, code) ? expected[code] : undefined;
function unexpectedWorkflowError() {
 const requestId = crypto.randomUUID();
 console.info(JSON.stringify({event:"workflow_api_failure",code:"operation_failed",requestId}));
 return json({error:"The workflow operation could not be completed.",code:"operation_failed",requestId},500);
}

export function workflowError(error:unknown,domain?:"workflow"){
 if(domain==="workflow" && !(error instanceof ZodError)){
  const diagnostic=catalogueDiagnostic(error,undefined,"references");
  if(diagnostic){
   const mapping=knownMapping(diagnostic.code);
   return json({code:diagnostic.code,error:mapping?.error??diagnostic.message,diagnostics:[diagnostic]},mapping?.status??422);
  }
 }
 if(error instanceof CodexRunnerCatalogueError){
  const mapped=knownMapping(error.message)??expected.connection_unavailable;
  const detail=error.diagnostic;
  const cause=detail?.execution?.cause??detail?.runner?.failureCause??detail?.transport;
  const message=!cause&&detail?.runnerCode?`${mapped.error} ${failureCauseLabel(detail.runnerCode)}.`:mapped.error;
  return json({code:error.message,error:message,executionDiagnostic:detail?.execution,
   runnerEvidence:error.diagnostic?.runner,runnerTransport:error.diagnostic?.transport,requestId:error.diagnostic?.requestId},mapped.status);
 }
 if(error instanceof ManagedCodeRepositoryAuthorizationError){
  const mapped=knownMapping(error.code)??expected.runtime_unavailable;
  return json({code:error.code,error:mapped.error,executionDiagnostic:error.executionEvidence},mapped.status);
 }
 if(error instanceof GitHubDefinitionFailure){
  if(error.code==="conversation_historical_reference_unavailable")
   return json({code:error.code,error:"ADT could not verify the historical references in this repository.",executionDiagnostic:error.executionEvidence},503);
  const mapped=knownMapping(error.code)??knownMapping("definition_repository_unavailable")!;
  return json({code:error.code,error:mapped.error,executionDiagnostic:error.executionEvidence},mapped.status);
 }
 if(error instanceof WorkIqAuthenticationFailure){
  const mapped=knownMapping(error.category)??expected.connection_unavailable;
  return json({code:error.category,error:mapped.error,executionDiagnostic:error.executionEvidence},mapped.status);
 }
 if(error instanceof ProviderCredentialVaultServiceError||error instanceof ProviderCredentialVaultError){
  const mapped=knownMapping(error.code)??expected.vault_persistence_failed;
  const executionDiagnostic=executionFailureEvidenceSchema.safeParse(error instanceof ProviderCredentialVaultServiceError&&error.executionEvidence?
   error.executionEvidence:vaultFailureEvidence(error,"vault_write_failed")).data;
  return json({code:error.code,error:mapped.error,executionDiagnostic},mapped.status);
 }
 if(error instanceof RuntimeOperationalSettingsError){
  const {status,error:message}=settingsErrors[error.code];
  return json({code:error.code,error:message,requestId:error.requestId,executionDiagnostic:error.evidence},status);
 }
 if(error instanceof RuntimeManagementError){
  const {code}=error,observation=managementObservationSchema.safeParse(error.observation).data;
  const operation=runtimeControlOperationErrorResponse(code)??knownMapping(code)??expected.runtime_unavailable;
  const mapped=Object.hasOwn(managementFailures,code)?managementFailures[code]:{status:operation.status,message:operation.error};
  const cause=observation?.cause?managementCauses[observation.cause]:undefined;
  const execution=observation?.execution;
  const compensation=code==="vault_persistence_failed"&&execution?.secondaryCause;
  const dependencyMessage=execution?.upstreamStatus===401?"The upstream service rejected its credential.":
   execution?.upstreamStatus===403?"The upstream service denied this operation.":
   execution?.upstreamStatus===429?"The upstream service rate limited this operation.":
   execution?executionMessages[execution.cause]:undefined;
  const status=execution?.upstreamStatus===401||execution?.upstreamStatus===403?502:
   execution?.cause==="timeout"?504:cause?.status??mapped.status;
  return json({code,error:compensation?"Credential operation failed. Restoration could not be confirmed.":dependencyMessage??cause?.message??mapped.message,requestId:observation?.requestId,diagnostic:observation,operation:error.operation},status);
 }
 if(error instanceof ProviderModelCompatibilityError)return json({code:error.code,error:error.message},422);
 if(error instanceof ZodError){
  const diagnostics=domain==="workflow"?workflowDiagnostics(error.issues.map(issue=>issue.path[0]==="definition"?issue:
   {...issue,path:["definition",...issue.path]})):undefined;
  const topology=error.issues.some(issue=>issue.code==="custom"&&["nodes","edges","limits"].includes(String(issue.path[issue.path[0]==="definition"?1:0])));
  const fieldErrors: Record<string,string[]>={};
  for(const issue of error.issues.slice(0,20)){
   const path=issue.path.filter(value=>typeof value==="number"||typeof value==="string"&&validationFields.has(value)).slice(0,5).join(".")||"request";
   const message=issue.code==="custom"&&issue.params?.safeTopology===true?issue.message:
    validationMessages[issue.code]??"Check this field against the supported configuration.";
   (fieldErrors[path]??=[]).push(message);
  }
  return topology?json({code:"unsupported_workflow_topology",error:expected.unsupported_workflow_topology.error,fieldErrors,diagnostics},422):
   json({code:"validation_failed",error:"Request validation failed.",fieldErrors,diagnostics},400);
 }
 if(error instanceof DefinitionLayoutCollisionError)return json({error:"A definition ID exists in both repository layouts.",code:"definition_layout_collision",identity:error.identity,paths:error.paths},409);
 if(error instanceof DefinitionConflictError)return json({error:"The definition changed since it was loaded.",code:"conflict"},409);
 if(error instanceof DefinitionNotFoundError)return json({error:"Definition not found.",code:"not_found"},404);
 const message=error instanceof Error?error.message:"";
 const operation=runtimeControlOperationErrorResponse(message);
 if(operation)return json({code:message,error:operation.error},operation.status);
 const prefix=message.split(":",1)[0],objectCode=error&&typeof error==="object"&&"code" in error&&typeof error.code==="string"?error.code:"";
 for(const code of [message,prefix,objectCode]){
  const mapping=knownMapping(code);
  if(mapping)return json({error:mapping.error,code},mapping.status);
 }
 return unexpectedWorkflowError();
}
