import { TEAM_EXECUTION_VERSION } from "../adt-runtime/src/agent-team-contract.ts";
import { CODEX_INTEGRATION_VERSION, requiresCodexIntegration } from "./codex-integration-admission.ts";
import { SKILL_EXECUTION_VERSION } from "../adt-runtime/src/skill-contract.ts";
import { EVALUATOR_VERSION, usesDeterministicConditions } from "../adt-runtime/src/workflow-condition.ts";
import {executionFailureEvidenceSchema} from "../adt-runtime/src/provider-execution.ts";
import { ADVISOR_WORKFLOW_VERSION, usesAdvisorBlocks, type ImplementationRequest, type VerificationAdmission } from "../adt-runtime/src/advisor-proposal-contract.ts";
import type { GitReference, GitReferences } from "../adt-runtime/src/conversation-reference-contract.ts";
import type {ConversationSubmission} from "../adt-runtime/src/conversation-contract.ts";
import { usesInteractiveBlocks, WORKFLOW_INTERACTION_VERSION } from "../adt-runtime/src/workflow-interaction-contract.ts";
import type {ConversationLaunch} from "./conversation-types.ts";
import { diagnoseRuntimeManagement, isRuntimeServiceFailure, runtimeControl, RuntimeManagementError } from "./runtime-service-client.ts";
import { signManagedRepositoryAuthorities } from "./runtime-repository-authority.ts";
import { vaultOperations, runnerOperations, type RuntimeControlCommand } from "../adt-runtime/src/runtime-control-contract.ts";
import type { RunDetail, WorkflowRun } from "./workflow-storage.ts";
import type {McpPolicyAuthority,McpPolicyContext} from "./mcp-policy-authority.ts";
import { adtRuntimeConfiguration, getWorkflowEnvironment, workflowRuntimeCommand } from "./worker-runtime-service.ts";
export { adtRuntimeConfiguration, getWorkflowEnvironment, workflowRuntimeCommand } from "./worker-runtime-service.ts";
import type { RepositoryAccessContext } from "./repository-authorization.ts";
import { githubContentsRequest, createWorkflowConnectionDefinitionRepository } from "./workflow-definition-access.ts";
export { createWorkflowDefinitionRepository, createWorkflowConnectionDefinitionRepository } from "./workflow-definition-access.ts";
import {listConnectionDescriptors,codexRunnerDescriptor,assertUniqueConnectionDescriptors} from "./workflow-connections.ts";
import {codexEnvironmentInputSchema,selectedAdvisorWorkflowId,type AdvisorSettings,type CodexEnvironmentDescriptor} from "../adt-runtime/src/operational-settings-contract.ts";
import type {RunnerEnvironmentDescriptor,RunnerModelDescriptor} from "./codex-runner-client.ts";
import {runtimeProviderClient,runtimeProviderConnectionStore} from "./runtime-provider-client.ts";
import {diagnosticObservationFailure,type ObservationFailure} from "./diagnostic-observations.ts";
import {readRunnerFailureEvidence} from "../codex-runner/src/runner-failure-contract.ts";
import {RemoteOpenAIAgentsRuntime,requestRuntimeRedeploy,requestRuntimeOperationalSettings} from "./adt-runtime-client.ts";
import type {D1ProviderCredentialVault} from "./provider-credential-vault.ts";

import {GitHubWorkflowLayoutRepository} from "./workflow-layout-repository.ts";
import {DEFAULT_ARTIFACT_ROOT} from "./artifact-contract.ts";
import {resolveManagedCodeRepositoryContext} from "./managed-code-repository.ts";
import {getGitHubAppIdentityConfig} from "./repository-authorization.ts";
import {GitHubToolDefinitionRepository} from "./tool-definition-repository.ts";
import {GitHubSecurityProfileDefinitionRepository} from "./security-profile-definition-repository.ts";

export function createToolDefinitionRepository(access:RepositoryAccessContext){return new GitHubToolDefinitionRepository(githubContentsRequest(access));}
export function createSecurityProfileDefinitionRepository(access:RepositoryAccessContext){return new GitHubSecurityProfileDefinitionRepository(githubContentsRequest(access));}
export async function safeSecurityProfile<T extends {definition:import("./security-profile-definitions.ts").SecurityProfileDefinition}>(
 repositoryId:number,item:T,vault:Pick<D1ProviderCredentialVault,"currentSecurityProfileCredentialBinding">,
){
 let credentialFailure;
 try{await vault.currentSecurityProfileCredentialBinding(repositoryId,item.definition.id,item.definition.endpointUrl)}
 catch(error){
  const observation=error instanceof RuntimeManagementError?error.observation:undefined;
  const evidence=observation?.execution??
   (error instanceof Error&&"executionEvidence" in error?error.executionEvidence:undefined);
  const missing=error instanceof Error&&error.message==="vault_secret_unavailable";
  const cause=executionFailureEvidenceSchema.shape.cause.safeParse(observation?.cause).data;
  credentialFailure=executionFailureEvidenceSchema.safeParse(evidence).data??
   {cause:cause??(missing?"vault_secret_unavailable" as const:"vault_read_failed" as const)};
 }
 return {...item,definition:{...item.definition,credentialConfigured:credentialFailure===undefined,...(credentialFailure?{credentialFailure}:{})}};
}
export async function listSafeSecurityProfiles(access:RepositoryAccessContext){
 const [items,vault]=await Promise.all([
  createSecurityProfileDefinitionRepository(access).list(),getProviderCredentialVault(access.repositoryId),
 ]);
 return Promise.all(items.map(item=>safeSecurityProfile(access.repositoryId,item,vault)));
}
export function createWorkflowLayoutRepository(access:RepositoryAccessContext){return new GitHubWorkflowLayoutRepository(githubContentsRequest(access));}
export async function getWorkflowRunStorage(repositoryId:number){
 const env=await getWorkflowEnvironment(),config=adtRuntimeConfiguration(env as unknown as Record<string,unknown>);
 const launch=async<T>(run:WorkflowRun,conversation?:ConversationSubmission,initiatorId?:number,
  writing?:{id:string;proposal:import("../adt-runtime/src/writing-contract.ts").WritingProposal},gitReferences?:GitReferences,
  historicalGitReferences?:GitReference[],implementation?:ImplementationRequest,verification?:VerificationAdmission,files?:import("../adt-runtime/src/file-contract.ts").AttachmentSelection[],fileContextAcknowledged?:true,advisorShortcut?:true)=>runtimeControl<T>(config,{operation:"runs.launch",repositoryId,
    ...(requiresCodexIntegration(run,[...(files??[]),...(conversation?.files??[])])?{codexIntegrationVersion:CODEX_INTEGRATION_VERSION}:{}),
    ...(Object.values(run.agentSnapshots).some(agent=>agent.team||agent.planning)?{teamVersion:TEAM_EXECUTION_VERSION}:{}),
    ...(run.skillSnapshot ? { skillVersion: SKILL_EXECUTION_VERSION } : {}),
    ...(run.browserOllama ? { browserOllamaVersion: 1 as const } : {}),
  snapshot:run as unknown as Record<string,unknown>,conversation,advisorShortcut,initiatorId,writing,implementation,verification,files,fileContextAcknowledged,gitReferences,historicalGitReferences,publicationAuthorities:await signManagedRepositoryAuthorities(run,env.SESSION_SECRET),
  ...(run.executionPlan && "planVersion" in run.executionPlan && (usesAdvisorBlocks(run.executionPlan) || run.semanticWorkflowSnapshot?.knowledgeQuery)
    ? { advisorVersion: ADVISOR_WORKFLOW_VERSION } : {}),
  ...(run.executionPlan && "planVersion" in run.executionPlan && usesInteractiveBlocks(run.executionPlan)
    ? { interactionVersion: WORKFLOW_INTERACTION_VERSION } : {}),
   ...(run.executionPlan && "planVersion" in run.executionPlan && usesDeterministicConditions(run.executionPlan)
    ? {conditionVersion:EVALUATOR_VERSION} : {})});
 return {
  getRun:async(runId:string)=>await runtimeControl<RunDetail|null>(config,{operation:"runs.detail",runId,repositoryId})??undefined,
  listRuns:async(limit=25,pendingCleanupActorId?:number)=>
    await runtimeControl<WorkflowRun[]>(config,{operation:"runs.list",repositoryId,limit,pendingCleanupActorId}),
  findRunByIdempotencyKey:async(key:string)=>await runtimeControl<RunDetail|null>(config,{operation:"runs.find",repositoryId,key})??undefined,
  createRun:(run:WorkflowRun,initiatorId?:number,files?:import("../adt-runtime/src/file-contract.ts").AttachmentSelection[],fileContextAcknowledged?:true)=>launch<RunDetail>(run,undefined,initiatorId,undefined,undefined,undefined,undefined,undefined,files,fileContextAcknowledged),
  createConversationRun:(run:WorkflowRun,submission:ConversationSubmission,initiatorId?:number,gitReferences?:GitReferences,
    historicalGitReferences?:GitReference[],advisorShortcut?:true)=>launch<ConversationLaunch>(run,submission,initiatorId,undefined,gitReferences,historicalGitReferences,undefined,undefined,undefined,undefined,advisorShortcut),
  createImplementationRun:(run:WorkflowRun,initiatorId:number,implementation:ImplementationRequest)=>
    launch<RunDetail>(run,undefined,initiatorId,undefined,undefined,undefined,implementation),
  createVerificationRun:(run:WorkflowRun,initiatorId:number,verification:VerificationAdmission)=>
    launch<RunDetail>(run,undefined,initiatorId,undefined,undefined,undefined,undefined,verification),
  createWritingRun:(run:WorkflowRun,writing:{id:string;proposal:import("../adt-runtime/src/writing-contract.ts").WritingProposal},initiatorId:number)=>
    launch<{runId:string}>(run,undefined,initiatorId,writing),
 };
}
export async function readWorkflowRunHistory(repositoryId: number, limit: number, pendingCleanupActorId?:number) {
 try {
  const runs = await (await getWorkflowRunStorage(repositoryId)).listRuns(limit,pendingCleanupActorId);
  return { status: "available" as const, runs };
 } catch (error) {
  if (isRuntimeServiceFailure(error)) return { status: "unavailable" as const, observation: error.observation };
  throw error;
 }
}
export async function getProviderCredentialVault(repositoryId:number){
 const config=adtRuntimeConfiguration(await getWorkflowEnvironment() as unknown as Record<string,unknown>);
 return Object.fromEntries(vaultOperations.map(method=>[method,(...parameters:unknown[])=>runtimeControl(config,
  {operation:"vault",method,repositoryId,arguments:parameters})])) as Pick<D1ProviderCredentialVault,(typeof vaultOperations)[number]>;
}
export async function getProviderModelService(repositoryId:number){return runtimeProviderClient(repositoryId,workflowRuntimeCommand)}
export async function getWorkflowProviderConnectionStore(access:RepositoryAccessContext){
 return runtimeProviderConnectionStore(createWorkflowConnectionDefinitionRepository(access),await getProviderModelService(access.repositoryId));
}
export async function getAdvisorSettingsStore(repositoryId: number) {
 const config = adtRuntimeConfiguration(await getWorkflowEnvironment() as unknown as Record<string, unknown>);
 return {
  read: () => requestRuntimeOperationalSettings(config, { operation: "advisor.get", repositoryId }),
  save: (settings: AdvisorSettings, revision: number) =>
   requestRuntimeOperationalSettings(config, { operation: "advisor.save", repositoryId, settings, revision }),
 };
}

export async function getAdvisorTarget(repositoryId: number) {
 const { settings } = await (await getAdvisorSettingsStore(repositoryId)).read();
 return { kind: "workflow" as const, id: selectedAdvisorWorkflowId(settings) };
}

export async function getWorkflowCodexEnvironmentStore(repositoryId:number){
 const config=adtRuntimeConfiguration(await getWorkflowEnvironment() as unknown as Record<string,unknown>);
 return {
  list:()=>requestRuntimeOperationalSettings(config,{operation:"codex.list",repositoryId}),
  upsert:(environment:CodexEnvironmentDescriptor,idempotencyKey:string)=>requestRuntimeOperationalSettings(config,{operation:"codex.save",repositoryId,environment,idempotencyKey}),
  remove:async(key:string,idempotencyKey:string)=>{
   await requestRuntimeOperationalSettings(config,{operation:"codex.delete",repositoryId,idempotencyKey,key:codexEnvironmentInputSchema.shape.key.parse(key)});
  },
 };
}
export async function diagnoseADTRuntime(){const env=await getWorkflowEnvironment();return new RemoteOpenAIAgentsRuntime(adtRuntimeConfiguration(env as unknown as Record<string,unknown>)).diagnose()}
export async function diagnoseADTRuntimeExecutionPath(access:RepositoryAccessContext){
 const config=adtRuntimeConfiguration(await getWorkflowEnvironment() as unknown as Record<string,unknown>);
 return diagnoseRuntimeManagement(config,{
  repositoryId:access.repositoryId,installationId:access.installationId,owner:access.owner,repository:access.repo,
  branch:process.env.GITHUB_ARTIFACT_REPOSITORY_BRANCH??"main",root:DEFAULT_ARTIFACT_ROOT,
 });
}
export async function redeployInfrastructure(target:"runtime"|"runner"){const env=await getWorkflowEnvironment();return requestRuntimeRedeploy(adtRuntimeConfiguration(env as unknown as Record<string,unknown>),target)}

export type CodexCatalogueStage="configuration"|"capabilities"|"environments"|"authentication"|"models";
export type CodexRunnerSnapshot={configured:boolean;reachable:boolean;capabilitiesAvailable:boolean;codexAvailable:boolean;jobExecution:boolean;environmentCatalogAvailable:boolean;authenticated:boolean;authStatusAvailable:boolean;modelCatalogAvailable:boolean;available:boolean;environments:RunnerEnvironmentDescriptor[];models:RunnerModelDescriptor[];observations?:Partial<Record<CodexCatalogueStage,ObservationFailure>>};
export async function readCodexRunnerCatalog(repositoryId:number):Promise<CodexRunnerSnapshot>{
 const empty={configured:false,reachable:false,capabilitiesAvailable:false,codexAvailable:false,jobExecution:false,environmentCatalogAvailable:false,authenticated:false,authStatusAvailable:false,modelCatalogAvailable:false,available:false,environments:[],models:[]};
 const {CodexRunnerError}=await import("./codex-runner-client.ts");
 const failure=(error:unknown):ObservationFailure=>error instanceof CodexRunnerError?
  {runner:readRunnerFailureEvidence(error.details),runnerCode:error.runnerCode??error.category,transport:error.transport}:
  diagnosticObservationFailure(error);
 let client:Awaited<ReturnType<typeof getRuntimeCodexRunnerClient>>;
 try{client=await getRuntimeCodexRunnerClient(repositoryId)}catch(error){return {...empty,observations:{configuration:failure(error)}}}
 const [capabilitiesResult,environmentsResult,authResult]=await Promise.allSettled([client.capabilities(),client.environments(),client.authStatus()]);
 const capabilities=capabilitiesResult.status==="fulfilled"?capabilitiesResult.value:undefined,environments=environmentsResult.status==="fulfilled"?environmentsResult.value:[],auth=authResult.status==="fulfilled"?authResult.value:undefined;
 const observations:NonNullable<CodexRunnerSnapshot["observations"]>={};
 if(capabilitiesResult.status==="rejected")observations.capabilities=failure(capabilitiesResult.reason);
 if(environmentsResult.status==="rejected")observations.environments=failure(environmentsResult.reason);
 if(authResult.status==="rejected")observations.authentication=failure(authResult.reason);
 let models:RunnerModelDescriptor[]=[];let modelCatalogAvailable=false;
 if(auth?.connected)try{models=await client.models();modelCatalogAvailable=true}catch(error){observations.models=failure(error)}
 const reachable=[capabilitiesResult,environmentsResult,authResult].some(result=>result.status==="fulfilled"),capabilitiesAvailable=capabilitiesResult.status==="fulfilled",environmentCatalogAvailable=environmentsResult.status==="fulfilled",authenticated=auth?.connected===true,available=Boolean(reachable&&capabilitiesAvailable&&capabilities?.codexAvailable&&capabilities.jobExecution&&environmentCatalogAvailable&&environments.some(item=>item.enabled&&item.ready)&&authenticated&&modelCatalogAvailable);
 return{configured:true,reachable,capabilitiesAvailable,codexAvailable:capabilities?.codexAvailable===true,jobExecution:capabilities?.jobExecution===true,environmentCatalogAvailable,authenticated,authStatusAvailable:Boolean(auth),modelCatalogAvailable,available,environments,models,...(Object.keys(observations).length?{observations}:{})};
}
export async function resolveManagedCodeRepository(environmentKey:string,repositoryId:number){const client=await getRuntimeCodexRunnerClient(repositoryId),descriptor=await client.managedRepository(environmentKey);return resolveManagedCodeRepositoryContext(descriptor,getGitHubAppIdentityConfig())}
export async function listWorkflowConnectionDescriptors(snapshot:CodexRunnerSnapshot|Promise<CodexRunnerSnapshot>|undefined,access:RepositoryAccessContext){const [catalog,providers]=await Promise.all([snapshot??readCodexRunnerCatalog(access.repositoryId),getWorkflowProviderConnectionStore(access).then(store=>store.listSafeDescriptors())]);return assertUniqueConnectionDescriptors([...listConnectionDescriptors().map(item=>item.key==="codex-primary"?codexRunnerDescriptor(catalog.available):item),...providers]);}
/** Durable connection identities for definition authoring. This never contacts Codex Runner. */
export async function listWorkflowConnectionIdentityDescriptors(access:RepositoryAccessContext){const providers=await getWorkflowProviderConnectionStore(access).then(store=>store.listSafeDescriptors());return assertUniqueConnectionDescriptors([...listConnectionDescriptors(),...providers]);}
export async function validateCodexRunnerAgentOptions(options:unknown,repositoryId:number){const {validateCodexRunnerOptionsAgainstSnapshot}=await import("./codex-runner-agent-options.ts");return validateCodexRunnerOptionsAgainstSnapshot(options,await readCodexRunnerCatalog(repositoryId))}

export async function hasRepositoryPermission(repositoryId: number, actorId: number,
 role: import("../adt-runtime/src/tool-permissions-contract.ts").ToolPermission): Promise<boolean> {
 return (await workflowRuntimeCommand({ operation: "permissions.check", repositoryId, actorId, role })) === true;
}

export async function getMcpPolicyAuthority(repositoryId:number):Promise<McpPolicyAuthority>{
 const command=<T>(method:Extract<RuntimeControlCommand,{operation:"policy"}>["method"],
  args: unknown[], auth?: { actorId?: number; requiresPolicy?: boolean }) =>
  workflowRuntimeCommand<T>({operation:"policy",method,repositoryId,arguments:args,...auth});
 return {
  attestation:async id=>await command<Awaited<ReturnType<McpPolicyAuthority["attestation"]>>|null>("attestation",[id])??undefined,
  head:async(_repo,id)=>await command<Awaited<ReturnType<McpPolicyAuthority["head"]>>|null>("head",[id])??undefined,
  verify:(_repo,definition)=>command("verify",[definition]),
  verifyFrozen:(_repo,item,current)=>command("verifyFrozen",[item,current]),
  begin:(_repo,id,head,recover,actorId,requiresPolicy)=>command("begin",[id,head??null,recover??false],{actorId,requiresPolicy}),
  publish:(_repo,definition,_vault,context,mutationId)=>command("publish",[definition,context.actor,mutationId],{actorId:context.actorId}),
  settle:(_repo,id,mutationId,old,restore)=>command("settle",[id,mutationId,old??null,restore]),
  inspect:(_repo,definition)=>command("inspect",[definition]),
 };
}
export async function getMcpPolicyContext(actor:string,repositoryId:number,actorId:number):Promise<McpPolicyContext>{
 const administrator=await hasRepositoryPermission(repositoryId,actorId,"policy_admin");
 return {authority:await getMcpPolicyAuthority(repositoryId),actor,actorId,administrator};
}
export async function safePolicyMcp(repositoryId:number,value:{definition:import("./tool-definitions.ts").McpServerDefinition;fileSha:string}){
 const {safeVersionedMcp}=await import("./mcp-tool-service.ts");
 return {...safeVersionedMcp(value),policyAuthority:await(await getMcpPolicyAuthority(repositoryId)).inspect(repositoryId,value.definition,await getProviderCredentialVault(repositoryId))};
}

export async function getRuntimeCodexRunnerClient(repositoryId:number){
 const {CodexRunnerError,readRunnerOperationFailure}=await import("./codex-runner-client.ts");
 type Client=import("./codex-runner-client.ts").CodexRunnerClient;
 type RunnerMethod=typeof runnerOperations[number];
 type Wire<T>={ok:true;result:T}|{ok:false;failure:{category:InstanceType<typeof CodexRunnerError>["category"];transport?:InstanceType<typeof CodexRunnerError>["transport"];runnerCode?:InstanceType<typeof CodexRunnerError>["runnerCode"];details:InstanceType<typeof CodexRunnerError>["details"]}};
 const config=adtRuntimeConfiguration(await getWorkflowEnvironment() as unknown as Record<string,unknown>);
 if(!config.baseUrl||!config.authSecret)throw new CodexRunnerError("configuration_missing");
 return Object.fromEntries(runnerOperations.map(method=>[method,async(...args:(string|number)[])=>{
  const value=await runtimeControl<Wire<unknown>>(config,{operation:"runner",repositoryId,method,arguments:args});
  if(value?.ok===false)throw readRunnerOperationFailure(value.failure);
  if(value?.ok!==true)throw new CodexRunnerError("invalid_response");
  return value.result;
 }])) as unknown as Pick<Client,RunnerMethod>;
}
