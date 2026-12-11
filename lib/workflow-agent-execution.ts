import { browserOllamaModel } from "./ollama-browser-runtime.ts";
import { runFileInputs } from "./file-execution.ts";
import { orchestrationTools, progressTeamTool, teamBudget, type DelegatedExecution } from "./agent-team-execution.ts";
import { DELEGATION_TOOL, PLAN_TOOL, teamTool } from "../adt-runtime/src/agent-team-contract.ts";
import type { CodexInvocationIdentity } from "../codex-runner/src/agent-resources-contract.ts";
import { executeSkillRead, loadInitialSkills, skillInvocationProvenance, skillPreloads, skillTool, SKILL_TOOL } from "./skill-execution.ts";
import { skillInitialPolicyMessages } from "../adt-runtime/src/skill-contract.ts";
import { assertInitialSkillPolicy, skillsForDelegation, skillsForNode } from "./skill-admission.ts";
import { GitHubSkillRepository } from "./skill-repository.ts";
import { SkillError } from "./skill-package.ts";
import { agentOutputFailure, InvalidWorkflowAgentPlan, withAgentOutputInstructions, workflowAgentOutput } from "./workflow-agent-output.ts";
import { ToolPermissionStore } from "./tool-permission-store.ts";
import type { PostgresWorkflowDatabase } from "../adt-runtime/src/workflow-database.ts";
import { executionSettings, narrowedRunTools } from "./conversation-execution.ts";
import {withObservedEvidence} from "./adt-evidence.ts";
import {requireSensitiveReadApproval} from "./adt-sensitive-approval.ts";
import {nativeAdtToolDefinitions,authorizeNativeAdtTool} from "./adt-data-authority.ts";
import {isAdtDataTool,isSensitiveAdtTool} from "./adt-data-contract.ts";
import {createNativeAdtDataAccess,type NativeAdtDataAccess} from "./adt-data-services.ts";
import {assertRunExecutionPolicy} from "./workflow-execution-policy.ts";
import {D1McpPolicyAuthority,type McpAdmissionAuthority} from "./mcp-policy-authority.ts";
import {AgentJournal,agentDigest} from "./agent-journal.ts";
import {initializeAgentJournal,progressDurableAgent,builtinSearchTool,defaultToolPolicy,type AgentTool,type AgentProgressOutcome} from "./agent-execution.ts";
import type {FailureCategory} from "./workflow-adapter.ts";
import {agentFailureEvidence,parseJournaledAgentFailure,readCompletedAgentResult,type AgentFailureEvidence,type JournaledAgentFailure} from "./workflow-agent-diagnostics.ts";
import {executionFailureEvidenceSchema,recordedPostgresFailureCause} from "../adt-runtime/src/provider-execution.ts";
import {RemoteOpenAIAgentsRuntime,type ADTRuntimeConfiguration} from "./adt-runtime-client.ts";
import {resolveFrozenMcpTools} from "./mcp-tool-authority.ts";
import {resolveFrozenSecurityProfile} from "./security-profile-authority.ts";
import {D1ProviderCredentialVault,type ProviderCredentialVaultDatabase} from "./provider-credential-vault.ts";
import {providerCredentialVaultV1KeyResolver} from "./provider-credential-vault-crypto.ts";
import {hasArtifactSearchGrant,type AgentDefinitionV1} from "./workflow-definitions.ts";
import type {RunDetail,RunRepositoryContext,StepAttempt,WorkflowRunStorage} from "./workflow-storage.ts";
import type {WorkflowD1Database} from "./workflow-d1-storage.ts";
import type {GraphNodeAuthorityScope} from "./langgraph-checkpoints.ts";
import type {ConnectionDescriptor,ResolvedConnection} from "./workflow-connections.ts";
import {providerExecutionTimeoutMs} from "./provider-execution-timeouts.ts";
import {GitHubArtifactRepository} from "./artifact-repository.ts";
import {boundedArtifactSearch} from "./artifact-search-tool.ts";
import {createGitHubAppJwt,mintInstallationToken,type RepositoryCredential} from "./github-app.ts";
import type {RepositoryAccessContext} from "./repository-authorization.ts";
import {blockToolsSchema,grantKey,type ModelProgress} from "../adt-runtime/src/agent-contract.ts";

export type WorkflowAgentContext = {env:import("./workflow-worker-runtime.ts").WorkflowExecutionEnvironment;scope:GraphNodeAuthorityScope;inputText:string;fileInputAuthority?:import("../adt-runtime/src/file-contract.ts").RunFileAuthority;detail:RunDetail;attempt:StepAttempt;agent:AgentDefinitionV1;restrictions?:unknown;delegation?:DelegatedExecution;delegatedSkillAllowlist?:string[];advanceDelegation?:(child:DelegatedExecution)=>Promise<void>;storage:WorkflowRunStorage;configuration:ADTRuntimeConfiguration;vault?:D1ProviderCredentialVault;nativeData?:NativeAdtDataAccess;database?:WorkflowD1Database;repositoryCredential?:(context:RunRepositoryContext)=>Promise<RepositoryCredential>;skillRepository?:Pick<GitHubSkillRepository,"manifest"|"resource">;toolRepository?:Pick<import("./tool-definition-repository.ts").ToolDefinitionRepository,"get">;runtime?:Pick<RemoteOpenAIAgentsRuntime,"agentOperation">;resolveConnection:(key:string,snapshot?:ConnectionDescriptor)=>Promise<ResolvedConnection>};
function workflowBrowserModel(input:WorkflowAgentContext,journal:AgentJournal,continuationId:string) {
 const {detail,env,scope,storage}=input;
 const binding=detail.run.browserOllama;
 if(!binding||binding.repositoryId!==detail.run.repositoryContext?.repositoryId||input.fileInputAuthority)
  throw new Error("ollama_browser_required");
 return browserOllamaModel(env,{binding,runId:scope.runId,continuationId,generation:scope.workflowGeneration,stillActive:async()=>{
  const current=await storage.getRun(scope.runId);
  return Boolean(current&&current.run.workflowGeneration===scope.workflowGeneration&&current.run.browserOllama?.id===binding.id&&
   !current.run.cancelRequestedAt&&!current.run.failureCode&&["running","waiting_approval"].includes(current.run.status));
 }},journal);
}

export async function executeJournaledWorkflowAgent(input:WorkflowAgentContext){
 const {env,scope,storage,agent:baseAgent}=input,values=env as unknown as Record<string,string>,database=input.database??env.AUTH_SESSIONS_DB as unknown as WorkflowD1Database,detail=input.detail;
 const repositoryId=detail.run.repositoryContext?.repositoryId;
 const permissions=database.dialect==="postgres"&&repositoryId?new ToolPermissionStore(database as PostgresWorkflowDatabase,values,repositoryId):undefined;
 const journal=new AgentJournal(database,undefined,values,permissions);
 assertRunExecutionPolicy(detail.run);
 if(detail.run.cancelRequestedAt||["cancelled","cancelling"].includes(detail.run.status))return{state:"cancelled" as const};
 if(input.attempt.status==="succeeded")return{state:"completed" as const,outputText:input.attempt.outputText??""};
 if(!detail.run.executionPlan||!("planVersion" in detail.run.executionPlan)||detail.run.executionPlan.planVersion!==2||detail.run.executionPlan.agentExecutionContract!==1){await storage.recordGraphFailure(scope.runId,"configuration_invalid","This historical tool execution contract requires cutover. Cancel the old run and launch a new frozen run.");return{state:"failed" as const,safeMessage:"Historical tool execution requires explicit cutover."}}
 let attempt=input.attempt,initialize=false;
 if(attempt.status==="pending"){const claim=await storage.claimGraphNode(scope.runId,scope.nodeId,input.inputText,scope.activationId);attempt=claim.attempt;initialize=claim.claimed}
 if(attempt.status==="succeeded")return{state:"completed" as const,outputText:attempt.outputText??""};
 const reportFailure=async(category:FailureCategory,safeMessage:string,agentFailure?:AgentFailureEvidence)=>{
  if (input.delegation) return {state:"failed" as const,safeMessage,agentFailure};
  if(!detail.run.failureCode)await storage.recordGraphFailure(scope.runId,category,safeMessage,scope.workflowGeneration);
  const remaining=await storage.getRun(scope.runId);
  return remaining?.attempts.some(item=>["starting","waiting_provider"].includes(item.status))?
   {state:"pending" as const,retryAfterMs:1000}:{state:"failed" as const,safeMessage,agentFailure};
 };
 if(attempt.status==="failed")return reportFailure(attempt.failureCategory??"internal_error",attempt.safeFailureMessage??"Agent activation cannot progress.",attempt.agentFailure);
 if(attempt.status!=="starting")return{state:"failed" as const,safeMessage:"Agent activation cannot progress."};
 const failAttempt=async({category,safeMessage,...evidence}:JournaledAgentFailure,journaled=true)=>{
  const recovery=evidence.cause==="agent_final_state_invalid";
  await storage.failStep(scope.runId,scope.nodeId,scope.iteration,scope.attempt,{category,safeMessage,retryable:false,
   ...((!journaled||recovery)&&evidence.cause?{diagnostic:{operation:recovery?"agent_result_recovery":"agent_preparation",
    component:"adt_runtime",stage:recovery?"persistence":"preparation",cause:evidence.cause,
    outcome:recovery?"unconfirmed":"not_started",execution:evidence.execution}}:{})});
  return reportFailure(category,safeMessage,agentFailureEvidence({category,safeMessage,...evidence}));
 };
 let outputContract: ReturnType<typeof workflowAgentOutput>;
 try { outputContract=workflowAgentOutput(detail.run,scope.nodeId); }
 catch (error) {
  if (!(error instanceof InvalidWorkflowAgentPlan)) throw error;
  return failAttempt({category:error.category,safeMessage:error.safeMessage,cause:"agent_snapshot_invalid"},false);
 }
 const finishOutput=async(outputText:string)=>{
  const failure=agentOutputFailure(outputContract,outputText);
  if(failure){
   await storage.failStep(scope.runId,scope.nodeId,scope.iteration,scope.attempt,failure);
   return reportFailure(failure.category,failure.safeMessage);
  }
  await storage.completeStep(scope.runId,scope.nodeId,scope.iteration,scope.attempt,outputText);
  return detail.run.failureCode?{state:"pending" as const,retryAfterMs:1000}:{state:"completed" as const,outputText};
 };
 const id=agentDigest([scope.runId,scope.workflowGeneration,scope.nodeId,scope.activationId,scope.iteration,scope.attempt]);
 // Contract 1 cannot enter a model before creating its journal. A lost node-claim
 // response with no journal is therefore safe to initialise from persisted input.
 const existingContinuation=await journal.get(id);
 if(!existingContinuation)initialize=true;
 const recordedFailure=parseJournaledAgentFailure(existingContinuation?.failure_json);
 if(existingContinuation?.state==="failed"&&recordedFailure)return failAttempt(recordedFailure);
 if(existingContinuation?.state==="completed"){
  if(existingContinuation.browser_result_receipt)await workflowBrowserModel(input,journal,id).acknowledge();
  const result=readCompletedAgentResult(existingContinuation.conversation_json);
  if(result.state==="failed")return failAttempt(result.failure);
  return finishOutput(result.outputText);
 }
 if(detail.run.failureCode){
  if(existingContinuation){const outstanding=(await journal.calls(id)).find(call=>call.state==="admitted"||call.state==="unknown");if(outstanding){if(outstanding.state==="admitted")await journal.markUnknown(outstanding,"execution_deadline",true);return{state:"pending" as const,retryAfterMs:1000}}await journal.transition(existingContinuation,existingContinuation.state,"failed")}
  return failAttempt({category:detail.run.failureCode,safeMessage:detail.run.failureMessage??"Another Workflow branch failed."});
 }
 if(existingContinuation?.state==="reconciliation"&&(await journal.calls(id)).some(call=>call.state==="unknown"))return{state:"pending" as const,retryAfterMs:1000};
 let outcome:AgentProgressOutcome;
 try{
  outcome=await (await workflowAgentToolContext({...input,attempt},{journal,id,initialize,existingContinuation,outputContract})).execute();
 }catch(error){
  const current=await journal.get(id),recorded=parseJournaledAgentFailure(current?.failure_json);
  if(current?.state==="failed"&&recorded)return failAttempt(recorded);
  if(current?.state==="completed")return{state:"pending" as const,retryAfterMs:1000};
  const outstanding=current&&(await journal.calls(id)).find(call=>call.state==="admitted"||call.state==="unknown");
  if(outstanding){
   if (teamTool(outstanding.tool_key)) return {state:"pending" as const,retryAfterMs:1000};
   if(outstanding.state==="admitted")await journal.markUnknown(outstanding,"execution_deadline",true);
   return{state:"pending" as const,retryAfterMs:1000};
  }
  const stageError=error instanceof Error?error.message:undefined;
  const postgres=recordedPostgresFailureCause(error);
  const execution=error instanceof Error&&"executionEvidence" in error?executionFailureEvidenceSchema.safeParse(error.executionEvidence).data:
   postgres?{component:"adt_runtime" as const,cause:postgres}:undefined;
  let failure:JournaledAgentFailure;
  if(current?.state==="model_running"){
   const adapter=detail.run.connectionSnapshots[baseAgent.connectionKey]?.adapter;
   const timeoutMs=adapter?providerExecutionTimeoutMs(adapter,baseAgent.adapterOptions)??30_000:30_000;
   if(journal.now()-(current.operation_started_at??0)<=timeoutMs+30_000)return{state:"pending" as const,retryAfterMs:1000};
   failure={category:"provider_start_ambiguous",cause:"model_outcome_unknown",outcome:"unknown",
    safeMessage:"The model request outcome is uncertain. Check provider activity before retrying."};
  }else if(stageError==="connection_unavailable"){
   failure={category:"connection_unavailable",cause:"agent_connection_unavailable",safeMessage:"The frozen Agent connection is unavailable.",
    execution,outcome:"not_started"};
  }else if(error instanceof SkillError){
   const policyMessage = error.code === "skill_initial_tool_disabled" || error.code === "skill_initial_review_required"
    ? skillInitialPolicyMessages[error.code] : undefined;
   failure={category:"configuration_invalid",cause:"agent_snapshot_invalid",safeMessage:policyMessage??(error.code==="skill_configuration"
    ?"Mandatory or selected Skills exceed the context budget or conflict with frozen grants."
    :"ADT could not load the exact admitted Skill revision from the authorised repository.")};
  }else if(stageError==="tool_repository_context_missing"||stageError==="mcp_run_snapshot_missing"||stageError==="workflow_tool_expansion"){
   failure={category:"configuration_invalid",cause:"agent_snapshot_invalid",safeMessage:"The frozen Agent configuration or tool grants could not be validated."};
  }else{
   failure={category:"internal_error",cause:"agent_progression_failed",safeMessage:"ADT could not progress the Agent.",execution};
  }
  if(current&&current.state!=="failed"&&!await journal.transition(current,current.state,"failed",undefined,failure))return{state:"pending" as const,retryAfterMs:1000};
  return failAttempt(failure,Boolean(current));
 }
 if(outcome.state==="completed")return finishOutput(outcome.outputText);
 if(outcome.state==="failed")return failAttempt(outcome.failure);
 return{state:"pending" as const,retryAfterMs:1000};
}


export async function workflowAgentToolContext(input:WorkflowAgentContext, journalContext:{
 journal:AgentJournal;id:string;initialize:boolean;existingContinuation?:Awaited<ReturnType<AgentJournal["get"]>>;
 outputContract?:ReturnType<typeof workflowAgentOutput>;
 recordToolResult?:AgentJournal["finish"];
},codex?:{identity?:CodexInvocationIdentity;proposal?:import("../adt-runtime/src/agent-contract.ts").ToolProposal;verify:()=>Promise<void>}){
 const {journal,id,initialize,existingContinuation,outputContract}=journalContext;
 const {env,scope,storage,agent:baseAgent,detail,attempt}=input;
 const values=env as unknown as Record<string,string>,database=input.database??env.AUTH_SESSIONS_DB as unknown as WorkflowD1Database;
  const snapshot=detail.run.connectionSnapshots[baseAgent.connectionKey],live=await input.resolveConnection(baseAgent.connectionKey,snapshot);
  if(!snapshot||!live.enabled||live.adapter!==snapshot.adapter)throw Error("connection_unavailable");
  const effective=executionSettings(detail.run,scope.nodeId,baseAgent,live),{agent}=effective;
  const connection={...live,defaultModel:effective.connection.defaultModel};
  const repository=detail.run.repositoryContext;if(!repository&&(agent.tools?.length||agent.skills?.length))throw Error("tool_repository_context_missing");
  const vault=input.vault??new D1ProviderCredentialVault(database as unknown as ProviderCredentialVaultDatabase,providerCredentialVaultV1KeyResolver(env.WORKFLOW_PROVIDER_SECRET_ENCRYPTION_KEY)),remote=input.runtime??new RemoteOpenAIAgentsRuntime(input.configuration),restrictions=narrowedRunTools(effective.tools,blockToolsSchema.parse(input.restrictions??{}))!,grantKeys=[...(agent.tools??[]).map(grantKey),...(agent.skills?.length?[SKILL_TOOL]:[])],frozen=detail.run.mcpToolSnapshots?.[agent.id]??[];
  const expected=(agent.tools??[]).filter(grant=>typeof grant!=="string"&&grant.type==="mcp");if(expected.length!==frozen.length||expected.some(grant=>typeof grant!=="string"&&grant.type==="mcp"&&!frozen.some(tool=>tool.serverId===grant.serverId&&tool.tool.name===grant.toolName)))throw Error("mcp_run_snapshot_missing");
  const nativeData=input.nativeData??createNativeAdtDataAccess(database,values,input.repositoryCredential);
  const shareable=agent.team&&database.dialect==="postgres"?
    input.delegation?.file_refs??(await runFileInputs(database as PostgresWorkflowDatabase,scope.runId,scope.nodeId))
      .map(({id,versionId})=>({id,versionId})):[];
  const tools:AgentTool[]=[...orchestrationTools(detail.run,scope.nodeId,agent,shareable),...nativeAdtToolDefinitions(agent.tools),...(hasArtifactSearchGrant(agent.tools)?[builtinSearchTool]:[]),...frozen.map(tool=>({key:`mcp:${tool.serverId}:${tool.tool.name}`,alias:tool.alias,description:tool.tool.description??tool.tool.name,schema:tool.tool.inputSchema,target:tool.server.url,policy:tool.policy??defaultToolPolicy(),frozen:tool}))];
  if(input.delegation && restrictions.allowlist)
    restrictions.allowlist = restrictions.allowlist.filter(key => grantKeys.includes(key));
  if(restrictions.allowlist?.some(key=>!grantKeys.includes(key)))throw Error("workflow_tool_expansion");
  const access=():RepositoryAccessContext=>{if(!repository)throw Error("repository_missing");return{ok:true,owner:repository.owner,repo:repository.repository,login:"agent-tool",githubId:0,repositoryId:repository.repositoryId,installationId:repository.installationId,checkedAt:Date.now(),installationCredentialProvider:async capability=>{if(input.repositoryCredential){if(capability!=="read")throw Error("permission_denied");return input.repositoryCredential(repository)}return mintInstallationToken(repository.installationId,repository.repositoryId,await createGitHubAppJwt(values.GITHUB_APP_ID,values.GITHUB_APP_PRIVATE_KEY),capability)}}};
  const skills=codex?{catalogue:[],selected:[]}:input.delegation?skillsForDelegation(detail.run,agent.id,input.delegatedSkillAllowlist):skillsForNode(detail.run,scope.nodeId);
  if (agent.skills?.length && !detail.run.skillSnapshot) throw new SkillError("skill_configuration");
  const skillRepository=repository&&skills.catalogue.length?input.skillRepository??new GitHubSkillRepository({owner:repository.owner,repo:repository.repository,branch:repository.branch},
    capability=>access().installationCredentialProvider(capability)):undefined;
  if(skillRepository) tools.push(skillTool(skills.catalogue));
  else if (!codex && agent.skills?.length && restrictions.allowlist?.includes(SKILL_TOOL))
    restrictions.allowlist = restrictions.allowlist.filter(key => key !== SKILL_TOOL);
  const turnInput=attempt.inputText??input.inputText;
  const delegatedLimits=input.delegation?Object.fromEntries(Object.entries(input.delegation.limits)
    .map(([key,value])=>[key,Math.min(value,restrictions.limits?.[key as keyof typeof input.delegation.limits]??Infinity)])):restrictions.limits;
  const budget=teamBudget(agent,delegatedLimits,tools.some(tool=>tool.key===DELEGATION_TOOL));
  const limits=budget.personal;
  const initialSkills=skillPreloads(skills);
  assertInitialSkillPolicy(agent,initialSkills.length>0,restrictions);
  const withSkills=skillRepository&&!existingContinuation
    ? await loadInitialSkills(turnInput,skills,skillRepository,Math.min(limits.toolResultBytes,limits.totalTokens))
    : turnInput;
  const policyAuthority=new D1McpPolicyAuthority(database),admissionAuthorities=new Map<string,McpAdmissionAuthority>();
  const {GitHubToolDefinitionRepository}=await import("./tool-definition-repository.ts");
  const toolRepository=input.toolRepository??new GitHubToolDefinitionRepository(async(path,init)=>{const credential=await access().installationCredentialProvider("read"),url=new URL(`https://api.github.com/repos/${repository!.owner}/${repository!.repository}${path}`);url.searchParams.set("ref",repository!.branch);return fetch(url,{...init,headers:{accept:"application/vnd.github+json",authorization:`Bearer ${credential.token}`,"user-agent":"artifact-dev-toolkit"}})});
  const journalRestrictions=codex&&restrictions.allowlist?
    {...restrictions,allowlist:restrictions.allowlist.filter(key=>key!==SKILL_TOOL)}:restrictions;
  const continuation = {journal,id,runId:scope.runId,generation:scope.workflowGeneration,nodeId:scope.nodeId,
    activationId:scope.activationId??scope.nodeId,iteration:scope.iteration,attempt:scope.attempt,
    agent:{...agent,executionLimits:limits,...(outputContract?.mode==="json"?{masterPrompt:withAgentOutputInstructions(agent.masterPrompt,outputContract)}:{})},
    provider:codex?"codex-runner" as const:connection.adapter as ModelProgress["provider"],
    model:codex?String((agent.adapterOptions as {model?:string}).model??"codex-default"):connection.defaultModel!,
    input:withSkills,restrictions:journalRestrictions,initialize};
  const modelRequest = (request:ModelProgress) =>
    outputContract?.mode==="json"&&!request.tools.length?{...request,outputSchema:outputContract.schema}:request;
  const browserModel = connection.adapter==="ollama-browser" ? workflowBrowserModel(input,journal,id) : undefined;
  return {tools,restrictions,limits,initializeJournal:()=>initializeAgentJournal(continuation),execute:()=>progressDurableAgent({
    ...continuation,externalProposal:codex?.proposal,codexInvocation:codex?.identity,beforeAdmission:codex?.verify,recordToolResult:journalContext.recordToolResult,
    initialSkills,configuration:connection.providerConfiguration,presentation:connection.adapter!=="ollama-browser"&&database.dialect==="postgres"&&!input.delegation,
    timeoutMs:providerExecutionTimeoutMs(connection.adapter,agent.adapterOptions)??30000,tools,
   internal:database.dialect==="postgres"?call=>progressTeamTool({db:database as PostgresWorkflowDatabase,journal,call,
     detail,parentAttempt:attempt,agent,budget,verifyAuthority:()=>access().installationCredentialProvider("read"),advance:input.advanceDelegation??(async()=>{throw Error("delegation_runtime_unavailable")})}):undefined,
   admissionAuthority:tool=>{if(teamTool(tool.key)||tool.key===SKILL_TOOL||tool.key==="artifact_search"||isAdtDataTool(tool.key))return undefined;const proof=admissionAuthorities.get(tool.alias);if(!proof)throw Error("mcp_policy_unverified");return proof},
   progress:request=>remote.agentOperation("/v1/agents/progress",{request: modelRequest(request),
     ...(input.fileInputAuthority?{fileInputAuthority:input.fileInputAuthority}:{})},connection.credential),
   ...(browserModel?{browserModel:{...browserModel,progress:(request:ModelProgress)=>browserModel.progress(modelRequest(request))}}:{}),
   authorize:async(tool,proposal)=>{
    await codex?.verify();
    const current=await storage.getRun(scope.runId);if(!current||current.run.workflowGeneration!==scope.workflowGeneration||current.run.cancelRequestedAt||current.run.failureCode||["succeeded","failed","cancelled","cancelling"].includes(current.run.status))throw Error("run_not_active");
    assertRunExecutionPolicy(current.run);
    if(tool.key===PLAN_TOOL)return[];
    if(tool.key===DELEGATION_TOOL){await access().installationCredentialProvider("read");return[]}
    if(isAdtDataTool(tool.key)){const context=authorizeNativeAdtTool(current,scope,tool.key,repository);await nativeData.authorize(context);return[]}
    // Read authority again after a human wait. Git edits never expand frozen grants.
    if(tool.key===SKILL_TOOL&&!skillInvocationProvenance(tool.frozen,proposal.arguments))throw Error("permission_denied");
    if(tool.key===SKILL_TOOL||tool.key==="artifact_search"){await access().installationCredentialProvider("read");return[]}
    const selected=(await resolveFrozenMcpTools(repository!.repositoryId,agent,detail.run.mcpToolSnapshots,vault,{repository:toolRepository,policies:policyAuthority})).find(value=>value.alias===tool.alias);if(!selected)throw Error("tool_revoked");
    admissionAuthorities.set(tool.alias,selected.authorityGuard);return[selected.livePolicy];
   },
   security:async(conversation,call,identity)=>{const security=await resolveFrozenSecurityProfile(repository!.repositoryId,agent,detail.run.securityProfileSnapshots,vault);if(!security)return{outcome:"not_configured"};return remote.agentOperation("/v1/agents/security",{profile:{profileId:security.profileId,endpointUrl:security.endpointUrl,decisionTimeoutMs:security.decisionTimeoutMs},context:{id:identity,model:connection.defaultModel??"codex-default",instructions:agent.masterPrompt,conversation,call}},security.credential)},
   execute:async(tool,call,admissionId)=>{
    await codex?.verify();
    const current=await storage.getRun(scope.runId);if(!current||!await journal.canDispatch(call))throw Error("run_not_active");assertRunExecutionPolicy(current.run);
    if(isAdtDataTool(tool.key)){const context=authorizeNativeAdtTool(current,scope,tool.key,repository);if(Date.now()>=call.execution_deadline_at!)throw Error("tool_dispatch_deadline");if(isSensitiveAdtTool(tool.key))await requireSensitiveReadApproval(journal,call,admissionId);const result=await nativeData.execute(tool.key,JSON.parse(call.arguments_json),context);return database.dialect==="postgres"?withObservedEvidence(tool.key,result,call.id):result}
    if(tool.key===SKILL_TOOL && skillRepository)return executeSkillRead(JSON.parse(call.arguments_json),skills.catalogue,skillRepository,call.execution_deadline_at!);
    if(tool.key==="artifact_search"){const selected=access(),artifacts=await new GitHubArtifactRepository({owner:selected.owner,repo:selected.repo,branch:repository!.branch,rootPath:repository!.root,credentialProvider:selected.installationCredentialProvider}).list();if(Date.now()>=call.execution_deadline_at!)throw Error("tool_dispatch_deadline");return boundedArtifactSearch(artifacts,JSON.parse(call.arguments_json))}
    const grants=await resolveFrozenMcpTools(repository!.repositoryId,agent,detail.run.mcpToolSnapshots,vault,{repository:toolRepository,policies:policyAuthority}),grant=grants.find(value=>value.alias===tool.alias);if(!grant||JSON.stringify(grant.authorityGuard)!==JSON.stringify(admissionAuthorities.get(tool.alias)))throw Error("tool_revoked");
    if(!await journal.canDispatch(call))throw Error("run_not_active");
    return remote.agentOperation("/v1/agents/tool",{admissionId,executionDeadlineAt:call.execution_deadline_at,invocationId:call.id,fingerprint:call.fingerprint,server:grant.server,tool:grant.tool,arguments:JSON.parse(call.arguments_json)},grant.credential);
   }
  })};
}
