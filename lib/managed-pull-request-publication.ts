import type { CodexRunnerTransportConfiguration } from "./codex-runner-transport.ts";
import {executionFailureEvidenceSchema,recordedPostgresFailureCause,type ExecutionFailureEvidence} from "../adt-runtime/src/provider-execution.ts";
import {workflowOperationDiagnosticSchema,type WorkflowOperationDiagnostic} from "./workflow-operation-diagnostics.ts";
import {isRepositoryBrokerError,runtimeControlErrorCodeSchema} from "../adt-runtime/src/runtime-control-contract.ts";
import {assertPublicationPolicy} from "./workflow-execution-policy.ts";
import type {RepositoryAccessContext} from "./repository-authorization.ts";
import type {WorkflowD1Database} from "./workflow-d1-storage.ts";
import type {RunDetail,StepAttempt} from "./workflow-storage.ts";
import {resolveBoundConversationSource} from "./workflow-conversation-continuation.ts";
import {createGitHubAppJwt,mintInstallationToken,type RepositoryCredential} from "./github-app.ts";
import {getGitHubAppIdentityConfig} from "./repository-authorization.ts";
import {CodexRunnerWorkflowGateway,RunnerGatewayError} from "./codex-runner-workflow-gateway.ts";
import {GitHubPullRequestClient,GitHubPullRequestError} from "./github-pull-requests.ts";

const SHA=/^[a-f0-9]{40}$/;
const BRANCH=/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export type ManagedPublicationAssociation={runner_job_id:string;repository_task_id:string;repository_id:number;installation_id:number;owner:string;repository:string;base_branch:string;head_branch:string;commit_sha:string;pull_request_number:number;pull_request_url:string;draft:number;publication_created:number;state:string};
function validatePrior(row:ManagedPublicationAssociation|undefined,context:NonNullable<RunDetail["run"]["managedCodeRepositoryContexts"]>[string],sourceRunnerJobId?:string){if(!row||sourceRunnerJobId&&row.runner_job_id!==sourceRunnerJobId||row.repository_id!==context.repositoryId||row.installation_id!==context.installationId||row.owner.toLowerCase()!==context.owner.toLowerCase()||row.repository.toLowerCase()!==context.repository.toLowerCase()||row.base_branch!==context.baseBranch||!BRANCH.test(row.head_branch)||!SHA.test(row.commit_sha)||!Number.isSafeInteger(row.pull_request_number)||row.pull_request_number<1||row.pull_request_url!==`https://github.com/${context.owner}/${context.repository}/pull/${row.pull_request_number}`||![0,1].includes(row.draft)||![0,1].includes(row.publication_created)||!["open","closed"].includes(row.state))throw new Error("invalid_managed_continuation");return row}
export async function resolvePriorManagedPublication(input:{detail:RunDetail;attempt:StepAttempt;context:NonNullable<RunDetail["run"]["managedCodeRepositoryContexts"]>[string];database:WorkflowD1Database}){
 const agent=input.detail.run.agentSnapshots[input.attempt.agentId],configured=(agent.adapterOptions as {continueFrom?:{runId:string;publishNodeId:string}}|undefined)?.continueFrom;
 if(configured&&input.attempt.conversationSource)throw new Error("conversation_source_incompatible");
 if(configured){const row=await input.database.prepare("SELECT runner_job_id,repository_task_id,repository_id,installation_id,owner,repository,base_branch,head_branch,commit_sha,pull_request_number,pull_request_url,draft,publication_created,state FROM workflow_managed_pull_requests WHERE run_id=? AND step_id=?").bind(configured.runId,configured.publishNodeId).first<ManagedPublicationAssociation>();return validatePrior(row??undefined,input.context)}
 if(input.attempt.conversationSource){const source=resolveBoundConversationSource(input.detail,input.attempt),row=await input.database.prepare("SELECT runner_job_id,repository_task_id,repository_id,installation_id,owner,repository,base_branch,head_branch,commit_sha,pull_request_number,pull_request_url,draft,publication_created,state FROM workflow_managed_pull_requests WHERE run_id=? AND runner_job_id=? ORDER BY created_at DESC LIMIT 1").bind(source.runId,source.providerTaskId).first<ManagedPublicationAssociation>();return validatePrior(row??undefined,input.context,source.providerTaskId)}
 return undefined;
}
export const managedPublicationTaskId=async(runId:string,stepId:string,iteration:number)=>{const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(`${runId}:${stepId}:${iteration}`)));return[...bytes].slice(0,16).map(v=>v.toString(16).padStart(2,"0")).join("")};
export function validateManagedPublishResult(published:Record<string,unknown>,expected:{owner:string;repo:string;baseBranch:string;branch:string}){const repository=published.repository as Record<string,unknown>,branch=String(published.branch??""),baseBranch=String(published.baseBranch??""),commit=String(published.commitSha??published.pushedCommitSha??"");if(published.changed!==true&&published.changed!==false||typeof repository?.owner!=="string"||typeof repository?.repo!=="string"||repository.owner.toLowerCase()!==expected.owner.toLowerCase()||repository.repo.toLowerCase()!==expected.repo.toLowerCase()||baseBranch!==expected.baseBranch||branch!==expected.branch||!/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(branch)||!SHA.test(commit))throw new Error("malformed_response");return{changed:published.changed,branch,baseBranch,commit}}
export class ManagedPublicationFailure extends Error {
 readonly code:string;
 readonly diagnostic:WorkflowOperationDiagnostic;
 readonly executionEvidence:ExecutionFailureEvidence;
 constructor(code:string,diagnostic:WorkflowOperationDiagnostic,executionEvidence:ExecutionFailureEvidence){
  super(code);this.code=code;this.diagnostic=diagnostic;this.executionEvidence=executionEvidence;
 }
}
type PublicationStage="preparation"|"dispatch"|"response"|"persistence";
export function managedPublicationFailure(error:unknown,stage:PublicationStage,branchWriteConfirmed=false):ManagedPublicationFailure {
 if(error instanceof ManagedPublicationFailure)return error;
 const runner=error instanceof RunnerGatewayError?error:undefined,github=error instanceof GitHubPullRequestError?error:undefined;
 const broker=isRepositoryBrokerError(error)?error:undefined;
 const known=error instanceof Error?workflowOperationDiagnosticSchema.shape.cause.safeParse(error.message).data:undefined;
 const cause=known??(error instanceof Error&&error.message==="permission_denied"?"managed_repository_authority_denied":
  stage==="response"?"managed_publication_response_invalid":stage==="persistence"?"managed_publication_persistence_failed":"managed_publication_failed");
 const component=runner?(runner.evidence.origin==="repository_manager"?"repository_manager":"codex_runner"):github?"github":"adt_runtime";
 const outcome=stage==="persistence"?"completed":branchWriteConfirmed?"unconfirmed":github?.executionEvidence?.outcome??
  (stage==="preparation"?"not_started":runner?.ambiguous||github?.category==="malformed_response"||stage==="response"?"unconfirmed":"failed");
 const proposed=github?.executionEvidence?.cause??runner?.evidence.failureCause??broker?.causeCode??recordedPostgresFailureCause(error)??github?.message??cause;
 const secondaryCause=executionFailureEvidenceSchema.shape.cause.safeParse(github?.executionEvidence?.secondaryCause??runner?.evidence.secondaryCause).data;
 const execution=executionFailureEvidenceSchema.safeParse({
  cause:proposed,component,operation:"managed_publication",outcome,secondaryCause,
  upstreamStatus:github?.executionEvidence?.upstreamStatus??runner?.evidence.upstreamHttpStatus??broker?.httpStatus,
 }).data??{cause:"managed_publication_failed",component,operation:"managed_publication",outcome} as const;
 const code=outcome==="unconfirmed"||outcome==="completed"?"provider_publish_ambiguous":
  broker?.code??(cause==="managed_repository_authority_denied"?"permission_denied":
  runtimeControlErrorCodeSchema.safeParse(known).data??"managed_publication_failed");
 return new ManagedPublicationFailure(code,{operation:"managed_publication",component,stage,cause,outcome,execution,
  transport:runner?.transportDiagnostics,runnerRequest:runner?.evidence},execution);
}
export async function publishManagedPullRequest(input:{detail:RunDetail;stepId:string;associationStepId?:string;title:string;body:string;draft:boolean;access:RepositoryAccessContext;database:WorkflowD1Database;runner:CodexRunnerTransportConfiguration;runnerFetcher?:typeof fetch;fetcher?:typeof fetch;credentialProvider?:(capability:"write"|"pull_requests")=>Promise<RepositoryCredential>;beforeDispatch?:()=>Promise<void>;runnerGateway?:Pick<CodexRunnerWorkflowGateway,"publish">;pullRequestClient?:Pick<GitHubPullRequestClient,"createOrUpdate"|"update">}){
 let stage:PublicationStage="preparation",branchWriteConfirmed=false;
 try{
 const {detail}=input,associationStepId=input.associationStepId??input.stepId;
 assertPublicationPolicy(detail.run);
 const attempt=detail.attempts.filter(v=>v.stepId===input.stepId&&v.status==="succeeded").at(-1),agent=attempt&&detail.run.agentSnapshots[attempt.agentId],connection=attempt&&detail.run.connectionSnapshots[attempt.connectionKey];
 if(!attempt?.providerTaskId||!agent||connection?.adapter!=="codex-runner"||(agent.adapterOptions as {managedGit?:boolean}|undefined)?.managedGit!==true)throw new Error("managed_codex_result_required");
 const context=detail.run.managedCodeRepositoryContexts?.[attempt.agentId];if(!context||context.environmentKey!==(agent.adapterOptions as {environmentKey:string}).environmentKey)throw new Error("permission_denied");
 const id=await managedPublicationTaskId(detail.run.id,input.stepId,attempt.iteration),prior=await resolvePriorManagedPublication({detail,attempt,context,database:input.database});
 const config=input.credentialProvider?undefined:getGitHubAppIdentityConfig(),fetcher=input.fetcher??fetch;let appJwt:Promise<string>|undefined;
 const credential=input.credentialProvider??(async(capability:"write"|"pull_requests")=>{appJwt??=createGitHubAppJwt(config!.appId,config!.privateKey);return mintInstallationToken(context.installationId,context.repositoryId,await appJwt,capability,fetcher)});
 const write=await credential("write"),grantedContentsPermission=write.permissions.contents==="write"?"write":write.permissions.contents==="read"?"read":"missing";
 console.info(JSON.stringify({event:"managed_publication_write_credential",grantedContentsPermission}));
 if(grantedContentsPermission!=="write")throw new Error("managed_publication_write_permission_missing");
 await input.beforeDispatch?.();
 stage="dispatch";
 const runner=input.runnerGateway??new CodexRunnerWorkflowGateway(input.runner,input.runnerFetcher??input.fetcher),published=await runner.publish({environmentKey:(agent.adapterOptions as {environmentKey:string}).environmentKey,taskId:id,credential:write.token,message:`ADT: ${input.title.trim().slice(0,180)}`,expectedRepository:{owner:context.owner,repo:context.repository,baseBranch:context.baseBranch}}) as Record<string,unknown>,expectedBranch=prior?.head_branch??`adt/codex/${id}`;
 stage="response";
 const {changed,branch,baseBranch,commit}=validateManagedPublishResult(published,{owner:context.owner,repo:context.repository,baseBranch:context.baseBranch,branch:expectedBranch});
 branchWriteConfirmed=changed;
 if(changed===false&&!prior){stage="preparation";throw new Error("managed_task_has_no_changes")}
 stage="preparation";
 const prCredential=await credential("pull_requests");
 stage="dispatch";
 const client=input.pullRequestClient??new GitHubPullRequestClient(input.fetcher),result=prior?{pullRequest:await client.update({owner:context.owner,repo:context.repository,branch,baseBranch,number:prior.pull_request_number,title:input.title,body:input.body,draft:input.draft,token:prCredential.token}),created:false}:await client.createOrUpdate({owner:context.owner,repo:context.repository,branch,baseBranch,title:input.title,body:input.body,draft:input.draft,token:prCredential.token}),now=new Date().toISOString();
 stage="persistence";
 await input.database.prepare("INSERT INTO workflow_managed_pull_requests (run_id,step_id,runner_job_id,repository_task_id,repository_id,installation_id,owner,repository,base_branch,head_branch,commit_sha,pull_request_number,pull_request_url,draft,publication_created,state,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(run_id,step_id) DO UPDATE SET runner_job_id=excluded.runner_job_id,repository_task_id=excluded.repository_task_id,head_branch=excluded.head_branch,commit_sha=excluded.commit_sha,pull_request_number=excluded.pull_request_number,pull_request_url=excluded.pull_request_url,draft=excluded.draft,publication_created=excluded.publication_created,state=excluded.state,updated_at=excluded.updated_at").bind(detail.run.id,associationStepId,attempt.providerTaskId,id,context.repositoryId,context.installationId,context.owner,context.repository,baseBranch,branch,commit,result.pullRequest.number,result.pullRequest.url,result.pullRequest.draft?1:0,result.created?1:0,result.pullRequest.state,now,now).run();
 return{number:result.pullRequest.number,url:result.pullRequest.url,branch,commitSha:commit,draft:result.pullRequest.draft,created:result.created};
 }catch(error){throw managedPublicationFailure(error,stage,branchWriteConfirmed)}
}
