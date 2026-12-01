import { z } from "zod";
import type { RepositoryAccessContext } from "./repository-authorization.ts";
import { getGitHubAppIdentityConfig } from "./repository-authorization.ts";
import { createGitHubAppJwt, githubHeaders, mintInstallationToken } from "./github-app.ts";
import { resolveManagedCodeRepositoryContext, type ManagedCodeRepositoryContext } from "./managed-code-repository.ts";
import { workflowRuntimeCommand, getWorkflowRunStorage, createWorkflowDefinitionRepository, getRuntimeCodexRunnerClient } from "./workflow-services.ts";
import { workflowRepositoryContext, resolveWorkflowRunSnapshot } from "./workflow-run-admission.ts";
import { createArtifact, updateArtifact } from "./artifacts.ts";
import { createArtifactRepository, ArtifactWriteConflictError, ArtifactDuplicateError, ArtifactNotFoundError,
  ArtifactWritePermissionError, ArtifactSecretRejectedError, ArtifactWriteValidationError, ArtifactRepositoryContentError,
  ArtifactRepositoryUnavailableError, artifactReadDiagnostic, assertNoSecrets } from "./artifact-repository.ts";
import { normalizeArtifactMetadata } from "./artifact-contract.ts";
import { implementationCorrectionSchema, implementationEvidenceChanged, type DefinitionObservation, type ImplementationEvidence, type ImplementationLineage,
  type proposalOperationSchema, type VerificationResult, type WorkflowProposal, type VerificationAdmission } from "../adt-runtime/src/advisor-proposal-contract.ts";
import { evidenceReferenceSchema, type EvidenceSource } from "../adt-runtime/src/evidence-contract.ts";
import type { ImplementationAttempt, ProposalDetail, ProposalSummary, ProposalVerification, WorkflowProposals } from "./workflow-proposals.ts";
import { writeReviewedDefinition } from "./workflow-definition-updates.ts";
import { implementationBrief, verificationBrief } from "./proposal-brief.ts";
import { agentDigest } from "./agent-journal.ts";
import { guidedImplementationPlan, assertVerificationWorkflow, verificationRunKey } from "./guided-implementation.ts";
import { canonicalJson, persistedAgentDefinition, persistedAgentDefinitionSchema, workflowDefinitionSchema, type AgentDefinitionV1 } from "./workflow-definitions.ts";
import { sameRepositoryContext } from "./workflow-execution-policy.ts";
import { GitHubDefinitionFailure, githubDefinitionJson } from "./github-definition-response.ts";
import { GitHubRequestTimeoutError, withGitHubDeadline } from "./github-request.ts";
import { classifyTransportException } from "./safe-transport-exception.ts";
import { executionFailureCauseSchema, executionFailureEvidenceSchema, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution.ts";
import { RuntimeManagementError } from "./runtime-service-client.ts";
import { DefinitionConflictError, DefinitionNotFoundError } from "./workflow-definition-repository.ts";

export function proposalOperation<T>(access: RepositoryAccessContext, request: z.infer<typeof proposalOperationSchema>) {
  const scope = workflowRepositoryContext(access);
  return workflowRuntimeCommand<T>({ operation: "proposals", repositoryId: scope.repositoryId, scope, actorId: access.githubId, request });
}

export async function findImplementationAttempt(access: RepositoryAccessContext, detail: ProposalDetail, requestId: string) {
  return detail.attempts.find(item => item.requestId === requestId) ??
    proposalOperation<ImplementationAttempt>(access, { action: "attempt", id: detail.id, requestId });
}

export async function findVerificationRecord(access: RepositoryAccessContext, detail: ProposalDetail, recordId: string) {
  return detail.verification.find(item => item.id === recordId) ??
    proposalOperation<ProposalVerification>(access, { action: "verification-record", id: detail.id, recordId });
}

export async function artifactPreview(access: RepositoryAccessContext, detail: ProposalDetail) {
  if (detail.document.kind !== "artifact-proposal") return;
  const current = await createArtifactRepository(access).findByIdWithRevision(detail.document.metadata.id);
  if (!current) return null;
  const { id, title, type, description, tags, aliases, body } = current.artifact;
  return { id, title, type, description, tags, aliases, body, revision: current.currentFileSha };
}

const definitionPreconditions = new Set(["connection_unavailable", "security_profile_missing", "prompt_not_found",
  "prompt_not_prompt_artifact", "mcp_grant_unavailable", "workflow_dependency_incompatible"]);

function proposalWriteFailure(error: unknown): ExecutionFailureEvidence {
  const localConflict = error instanceof DefinitionConflictError || error instanceof ArtifactWriteConflictError || error instanceof ArtifactDuplicateError;
  if (localConflict) return {cause: "proposal_revision_conflict", outcome: "failed"};
  if (error instanceof ArtifactWriteValidationError || error instanceof ArtifactSecretRejectedError || error instanceof z.ZodError ||
      error instanceof ArtifactNotFoundError || error instanceof DefinitionNotFoundError ||
      error instanceof Error && definitionPreconditions.has(error.message))
    return {cause: "proposal_validation_rejected", outcome: "not_started"};
  if (error instanceof ArtifactWritePermissionError) return {cause: "managed_publication_write_permission_missing", outcome: "failed"};
  const typed = error instanceof Error && "executionEvidence" in error ? executionFailureEvidenceSchema.safeParse(error.executionEvidence).data : undefined;
  const observed = error instanceof ArtifactRepositoryUnavailableError || error instanceof ArtifactRepositoryContentError ? artifactReadDiagnostic(error) : undefined;
  return typed ?? {...(observed ?? {cause: "proposal_publication_failed"}), outcome: "unconfirmed"};
}

function proposalReceiptFailure(error: unknown, execution: ExecutionFailureEvidence) {
  const observation = error instanceof RuntimeManagementError ? error.observation : undefined;
  const secondaryCause = execution.secondaryCause ?? executionFailureCauseSchema.safeParse(observation?.cause).data ?? "proposal_publication_persistence_failed";
  const evidence = {...execution, ...(secondaryCause===execution.cause?{}:{secondaryCause})};
  return error instanceof RuntimeManagementError ? new RuntimeManagementError(error.code, {...error.observation, execution: evidence}, error.operation)
    : Object.assign(Error("proposal_unavailable"), {executionEvidence: evidence});
}

function rejectedProposalDiagnosticField(error: unknown) {
  const observed = error instanceof RuntimeManagementError ? error.observation : undefined;
  return observed?.authenticated === true && observed.dispatched === false && observed.stage === "validation" &&
    observed.result === "request_rejected" && observed.httpStatus === 400;
}

async function recordProposalWriteFailure(access: RepositoryAccessContext, id: string, requestId: string, error: unknown) {
  const failure = proposalWriteFailure(error);
  const state = failure.outcome === "not_started" || failure.outcome === "failed" ? "conflict" : "uncertain";
  const command = {action: "finish-artifact", id, requestId, state} as const;
  try {
    return await proposalOperation<ProposalDetail>(access, {...command, failure});
  } catch (writeError) {
    // Older Runtime versions can reject the new field while validating the command.
    // Fall back only when the authenticated response confirms the state write was never dispatched.
    if (rejectedProposalDiagnosticField(writeError)) {
      try { return {...await proposalOperation<ProposalDetail>(access, command), publicationFailure: failure}; }
      catch (fallback) { throw proposalReceiptFailure(fallback, failure); }
    }
    throw proposalReceiptFailure(writeError, failure);
  }
}

export async function publishArtifactProposal(access: RepositoryAccessContext, id: string, revision: number, requestId: string) {
  const claim = await proposalOperation<{ claimed: boolean; proposal: ProposalSummary }>(access,
    { action: "claim-artifact", id, revision, requestId });
  if (!claim.claimed) return proposalOperation<ProposalDetail>(access, { action: "get", id });
  const proposal = claim.proposal.document;
  if (proposal.kind !== "artifact-proposal") throw Error("proposal_conflict");
  let result;
  try {
    const metadata = normalizeArtifactMetadata(proposal.metadata);
    const input = { metadata, body: proposal.body, actorLogin: access.login };
    result = proposal.expectedRevision === null ? await createArtifact(access, input)
      : await updateArtifact(access, { ...input, id: metadata.id, currentFileSha: proposal.expectedRevision });
  } catch (error) { return recordProposalWriteFailure(access, id, requestId, error); }
  const { artifactId, fileSha, commitSha, commitUrl } = result;
  try { return await proposalOperation<ProposalDetail>(access, { action: "finish-artifact", id, requestId, state: "published",
    publication: { artifactId, fileSha, commitSha, commitUrl } }); }
  catch (error) { throw proposalReceiptFailure(error, {cause: "proposal_publication_persistence_failed", outcome: "completed"}); }
}

export async function publishDefinitionProposal(access: RepositoryAccessContext, detail: ProposalDetail, revision: number, requestId: string) {
  const proposal = detail.document;
  if (proposal.kind !== "improvement-proposal" || !proposal.target.revision ||
      !proposal.replacementDefinition || proposal.replacementDefinition.id !== proposal.target.id ||
      proposal.target.kind !== "agent" && proposal.target.kind !== "workflow") throw Error("proposal_conflict");
  if (proposal.target.repository && proposal.target.repository.toLowerCase() !== `${access.owner}/${access.repo}`.toLowerCase())
    throw Error("permission_denied");
  const claim = await proposalOperation<{ claimed: boolean }>(access, { action: "claim-definition", id: detail.id, revision, requestId });
  if (!claim.claimed) return proposalOperation<ProposalDetail>(access, { action: "get", id: detail.id });
  const kind = proposal.target.kind;
  let result;
  try {
    result = await writeReviewedDefinition(access, kind, proposal.replacementDefinition, proposal.target.revision, true);
    if (!sha.safeParse(result.fileSha).success) throw Object.assign(Error("definition_mutation_uncertain"), {
      executionEvidence: {component:"github",cause:"response_schema_invalid",outcome:"unconfirmed"},
    });
  } catch (error) {
    return recordProposalWriteFailure(access, detail.id, requestId, error);
  }
  try { return await proposalOperation<ProposalDetail>(access, { action: "finish-artifact", id: detail.id, requestId, state: "published",
    publication: { definitionId: proposal.target.id, definitionKind: kind, fileSha: result.fileSha } }); }
  catch (error) { throw proposalReceiptFailure(error, {cause: "proposal_publication_persistence_failed", outcome: "completed"}); }
}

export async function definitionPreview(access: RepositoryAccessContext, detail: ProposalDetail) {
  return currentDefinition(access, detail.document);
}

async function currentDefinition(access: RepositoryAccessContext, proposal: WorkflowProposal) {
  if (proposal.kind !== "improvement-proposal" || (proposal.target.kind !== "agent" && proposal.target.kind !== "workflow")) return;
  if (proposal.target.repository && proposal.target.repository.toLowerCase() !== `${access.owner}/${access.repo}`.toLowerCase()) throw Error("permission_denied");
  const definitions = createWorkflowDefinitionRepository(access);
  const target = proposal.target;
  const versions = (target.kind === "agent" ? await definitions.listAgents() : await definitions.listWorkflows())
    .filter(version => version.definition.id === target.id);
  if (versions.length > 1) throw Error("proposal_evidence_unavailable");
  return versions[0] ? { revision: sha.parse(versions[0].fileSha), definition: versions[0].definition } : null;
}

export async function reconcileDefinitionProposal(access: RepositoryAccessContext, detail: ProposalDetail, revision: number) {
  const proposal = detail.document;
  if (detail.revision !== revision || detail.acceptedRevision !== revision || !["publishing", "uncertain", "conflict"].includes(detail.state) ||
      proposal.kind !== "improvement-proposal" || !proposal.replacementDefinition || !proposal.target.revision ||
      (proposal.target.kind !== "agent" && proposal.target.kind !== "workflow")) throw Error("proposal_conflict");
  const { id: definitionId, kind: definitionKind, revision: expectedRevision } = proposal.target;
  const observation: DefinitionObservation = { definitionId, definitionKind, expectedRevision, observedRevision: null,
    status: "unavailable", observedAt: new Date().toISOString() };
  try {
    const current = await currentDefinition(access, proposal);
    observation.observedRevision = current?.revision ?? null;
    if (current?.revision === expectedRevision) observation.status = "unchanged";
    else if (current) {
      const accepted = definitionKind === "agent" ? persistedAgentDefinitionSchema.parse(proposal.replacementDefinition) :
        workflowDefinitionSchema.parse(proposal.replacementDefinition);
      const observed = definitionKind === "agent" ? persistedAgentDefinition(current.definition as AgentDefinitionV1) : current.definition;
      observation.status = accepted.id === definitionId && canonicalJson(accepted) === canonicalJson(observed) ? "matching" : "conflict";
    } else observation.status = "conflict";
  } catch (error) {
    if (error instanceof Error && error.message === "permission_denied") throw error;
    observation.status = "unavailable";
    observation.observedRevision = null;
    observation.failure = proposalEvidenceDiagnostic(error);
  }
  observation.observedAt = new Date().toISOString();
  const command = {action: "reconcile-definition", id: detail.id, revision, observation} as const;
  const failure = observation.failure;
  if (!failure) return proposalOperation<ProposalDetail>(access, command);
  try {
    return await proposalOperation<ProposalDetail>(access, command);
  } catch (error) {
    if (!rejectedProposalDiagnosticField(error)) throw proposalReceiptFailure(error, failure);
    const legacy = { ...observation };
    delete legacy.failure;
    try {
      const result = await proposalOperation<ProposalDetail>(access, {...command, observation: legacy});
      return {...result, definitionObservations: result.definitionObservations.map(item =>
        item.proposalRevision === revision && item.status === "unavailable" && item.observedAt === legacy.observedAt ? {...item, failure} : item)};
    } catch (fallback) {
      throw proposalReceiptFailure(fallback, failure);
    }
  }
}

function proposalEvidenceDiagnostic(error: unknown): ExecutionFailureEvidence {
  if (error instanceof ArtifactRepositoryContentError || error instanceof ArtifactRepositoryUnavailableError)
    return artifactReadDiagnostic(error) ?? {cause:"proposal_evidence_unavailable"};
  const evidence = error instanceof Error && "executionEvidence" in error ?
    executionFailureEvidenceSchema.safeParse(error.executionEvidence).data : undefined;
  return evidence ?? {cause: error instanceof z.ZodError ? "response_schema_invalid" : "proposal_evidence_unavailable"};
}

export async function reconcileArtifactProposal(access: RepositoryAccessContext, detail: ProposalDetail, revision: number) {
  const proposal = detail.document;
  if (proposal.kind !== "artifact-proposal" || !["publishing","uncertain"].includes(detail.state) ||
      detail.acceptedRevision !== revision) throw Error("proposal_conflict");
  const repository = createArtifactRepository(access);
  const observedGitRevision = await repository.getBaseRevision();
  const catalogue = await repository.loadCatalogue(observedGitRevision);
  const current = catalogue.artifacts.find(artifact => artifact.id === proposal.metadata.id);
  const fileSha = current && catalogue.fileShas[current.path];
  const metadata = normalizeArtifactMetadata(proposal.metadata);
  if (!current || !fileSha || fileSha === proposal.expectedRevision || current.body.trim() !== proposal.body.trim() ||
      JSON.stringify([current.id,current.type,current.title,current.description,current.tags,current.aliases]) !==
      JSON.stringify([metadata.id,metadata.type,metadata.title,metadata.description,metadata.tags,metadata.aliases]))
    throw Error("proposal_conflict");
  return proposalOperation<ProposalDetail>(access, { action: "reconcile-artifact", id: detail.id, revision,
    artifact: { artifactId: current.id, fileSha, observedGitRevision } });
}

const sha = z.string().regex(/^[a-f0-9]{40,64}$/i);
const gitSide = z.object({ sha, ref: z.string().min(1).max(255), repo: z.object({ id: z.number().int().positive() }) });
const prSchema = z.object({ number: z.number().int().positive(), state: z.enum(["open", "closed"]), merged: z.boolean(),
  head: gitSide, base: gitSide, changed_files: z.number().int().nonnegative().optional() });
const checkSchema = z.object({ total_count: z.number().int().nonnegative().optional(), check_runs: z.array(z.object({ name: z.string().min(1).max(160),
  status: z.string().min(1).max(160), conclusion: z.string().min(1).max(160).nullable(),
  head_sha: sha })).max(25) });
const filesSchema = z.array(z.object({ filename: z.string().min(1).max(512), status: z.string().min(1).max(160),
  additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative() })).max(30);

async function managedRead(target: ManagedCodeRepositoryContext, capability: "read" | "verification") {
  const app = getGitHubAppIdentityConfig();
  const current = await resolveManagedCodeRepositoryContext(target, app);
  if (current.repositoryId !== target.repositoryId || current.installationId !== target.installationId) throw Error("permission_denied");
  const jwt = await createGitHubAppJwt(app.appId, app.privateKey);
  const credential = await mintInstallationToken(target.installationId, target.repositoryId, jwt, capability).catch(error => {
    if (capability !== "verification" || !(error instanceof Error) || !("category" in error) ||
        error.category !== "capability_request_rejected") throw error;
    return mintInstallationToken(target.installationId, target.repositoryId, jwt, "verify-pull-request");
  });
  const base = `https://api.github.com/repos/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.repository)}`;
  return async <T>(path: string, schema: z.ZodType<T>): Promise<T> => {
    let status: number | undefined;
    try {
      return await withGitHubDeadline(async signal => {
        const response = await fetch(base + path, {headers: githubHeaders(credential.token), redirect: "manual", signal, cache: "no-store"});
        status = response.status;
        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw new GitHubDefinitionFailure("proposal_evidence_unavailable",
            status >= 300 && status < 400 ? "unexpected_redirect" : "http_rejected", false, status);
        }
        return githubDefinitionJson(response, schema, "proposal_evidence_unavailable", false, 512_000);
      }, 6_000);
    } catch (error) {
      if (error instanceof GitHubDefinitionFailure) throw error;
      throw new GitHubDefinitionFailure("proposal_evidence_unavailable",
        error instanceof GitHubRequestTimeoutError ? "timeout" : classifyTransportException(error).reason, false, status);
    }
  };
}

export async function launchImplementation(
  access: RepositoryAccessContext, detail: ProposalDetail,
  input: { revision: number; requestId: string; workflowId: string; instructions: string;
    mode?: "initial" | "replacement" | "correction"; correctionId?: string },
) {
  const proposal = detail.document;
  if (detail.state !== "accepted" || detail.acceptedRevision !== input.revision ||
      proposal.kind !== "improvement-proposal" || ["agent","workflow"].includes(proposal.target.kind) ||
      !proposal.target.revision || !proposal.target.repository) throw Error("proposal_conflict");
  const mode = input.mode ?? (input.correctionId ? "correction" : "initial");
  if ((mode === "correction") !== Boolean(input.correctionId)) throw Error("proposal_conflict");
  assertNoSecrets(input.instructions);
  const inputDigest = agentDigest([access.githubId, input.revision, input.workflowId, input.instructions, mode, input.correctionId ?? null]);
  const key = `improvement:${detail.id.slice(0, 32)}:${input.requestId}`;
  const storage = await getWorkflowRunStorage(access.repositoryId);
  const replay = await storage.findRunByIdempotencyKey(key);
  if (replay) {
    if (!detail.attempts.some(attempt => attempt.requestId === input.requestId && attempt.runId === replay.run.id &&
        (attempt.inputDigest === inputDigest || !attempt.inputDigest && mode === "initial" &&
          replay.run.initialInput === implementationBrief(detail.id, input.revision, proposal, detail.evidence, input.instructions))) ||
        replay.run.workflowId !== input.workflowId) throw Error("proposal_conflict");
    return { runId: replay.run.id };
  }

  const run = await resolveWorkflowRunSnapshot(access, { kind: "workflow", id: input.workflowId }, "", key);
  const plan = guidedImplementationPlan(run);
  if (plan.options.continueFrom || run.executionPolicy === "read-only") throw Error("proposal_continuation_unavailable");
  const baseline = await readManagedBaseline(plan.repository, proposal.target.repository);
  if (baseline !== proposal.target.revision) throw Error("proposal_baseline_changed");
  const runner = await getRuntimeCodexRunnerClient(access.repositoryId);
  const capabilities = await runner.capabilities();
  if (capabilities.releaseMetadata !== "current" || capabilities.runnerRevision < 22 || mode === "correction" && !capabilities.conversationContinuation)
    throw Error("proposal_continuation_unavailable");
  let lineage: ImplementationLineage;
  const correction = input.correctionId ? await findVerificationRecord(access, detail, input.correctionId) : undefined;
  if (mode === "correction") {
    const attempt = correction?.requestId && await findImplementationAttempt(access, detail, correction.requestId);
    const publication = attempt && attempt.managedPublication;
    if (!correction || !attempt || !publication || !correction.results.some(item => item.outcome !== "satisfied"))
      throw Error("proposal_continuation_unavailable");
    const { evidence: current, target } = await observeAssociatedImplementation(access, detail, attempt, false);
    if (current.head !== correction.implementationRevision) throw Error("proposal_head_changed");
    if (current.state !== "open" || current.merged || target.environmentKey !== plan.repository.environmentKey ||
        target.repositoryId !== plan.repository.repositoryId || target.installationId !== plan.repository.installationId ||
        target.baseBranch !== plan.repository.baseBranch) throw Error("proposal_continuation_unavailable");
    const prior = implementationCorrectionSchema.parse({ reviewId: correction.id, priorRequestId: attempt.requestId, priorRunId: attempt.runId,
      publishNodeId: publication.step_id, runnerJobId: publication.runner_job_id, repositoryTaskId: publication.repository_task_id,
      headBranch: publication.head_branch, reviewedHead: current.head, pullRequestNumber: current.pullRequestNumber });
    lineage = { mode, baseline, prior };
    run.agentSnapshots[plan.definition.id] = { ...plan.definition, adapterOptions: {
      ...plan.options, continueFrom: { runId: prior.priorRunId, publishNodeId: prior.publishNodeId },
    } };
  } else lineage = { mode, baseline };
  run.initialInput = implementationBrief(detail.id, input.revision, proposal, detail.evidence, input.instructions, correction?.results, lineage,
    correction?.evidence.supportingEvidence);
  assertNoSecrets(run.initialInput);
  const saved = await storage.createImplementationRun(run, access.githubId,
    { proposalId: detail.id, revision: input.revision, requestId: input.requestId, lineage, inputDigest });
  return { runId: saved.run.id };
}

async function readManagedBaseline(target: ManagedCodeRepositoryContext, approved: string) {
  if (`${target.owner}/${target.repository}`.toLowerCase() !== approved.toLowerCase()) throw Error("permission_denied");
  const read = await managedRead(target, "read");
  return (await read(`/git/ref/heads/${encodeURIComponent(target.baseBranch)}`, z.object({object: z.object({sha})}))).object.sha;
}

export async function renewProposalBaseline(access: RepositoryAccessContext, detail: ProposalDetail, revision: number, workflowId?: string) {
  const proposal = detail.document;
  if (proposal.kind !== "improvement-proposal" || detail.acceptedRevision !== revision) throw Error("proposal_conflict");
  let observedRevision: string;
  if (proposal.target.kind === "agent" || proposal.target.kind === "workflow") {
    if (detail.state === "accepted") {
      const current = await currentDefinition(access, proposal);
      if (!current) throw Error("proposal_evidence_unavailable");
      observedRevision = current.revision;
    } else {
      const updated = await reconcileDefinitionProposal(access, detail, revision);
      const observation = updated.definitionObservations.find(item => item.proposalRevision === revision);
      if (!observation?.observedRevision || !["unchanged", "conflict"].includes(observation.status)) return updated;
      observedRevision = observation.observedRevision;
    }
  } else {
    if (!workflowId || !proposal.target.repository) throw Error("proposal_invalid");
    const run = await resolveWorkflowRunSnapshot(access, { kind: "workflow", id: workflowId }, "", "");
    observedRevision = await readManagedBaseline(guidedImplementationPlan(run).repository, proposal.target.repository);
  }
  return proposalOperation<ProposalDetail>(access, { action: "renew-baseline", id: detail.id, revision, observedRevision });
}

async function approvedRevision(access: RepositoryAccessContext, detail: ProposalDetail, revision: number) {
  if (!detail.history.some(item => item.revision === revision && item.decision === "accepted")) throw Error("proposal_conflict");
  const document = revision === detail.revision ? detail.document : await proposalOperation<WorkflowProposal>(access, { action: "revision", id: detail.id, revision });
  if (document.kind !== "improvement-proposal") throw Error("proposal_conflict");
  return document;
}

async function observeAssociatedImplementation(access: RepositoryAccessContext, detail: ProposalDetail, attempt: ImplementationAttempt, includeDetails: boolean) {
  const proposal = await approvedRevision(access, detail, attempt.proposalRevision);
  const association = attempt.managedPublication;
  if (!association || !attempt.pullRequestNumber || !attempt.commitSha || attempt.status !== "succeeded")
    throw Error("proposal_evidence_unavailable");
  const run = await (await getWorkflowRunStorage(access.repositoryId)).getRun(attempt.runId);
  const scope = workflowRepositoryContext(access);
  if (!run || !sameRepositoryContext(run.run.repositoryContext, scope)) throw Error("permission_denied");
  const targets = Object.values(run.run.managedCodeRepositoryContexts ?? {});
  const target = targets[0];
  if (!target || `${target.owner}/${target.repository}`.toLowerCase() !== proposal.target.repository?.toLowerCase() ||
      targets.some(candidate => candidate.repositoryId !== target.repositoryId || candidate.installationId !== target.installationId) ||
      association.repository_id !== target.repositoryId || association.installation_id !== target.installationId ||
      association.base_branch !== target.baseBranch || association.pull_request_number !== attempt.pullRequestNumber ||
      association.owner.toLowerCase() !== target.owner.toLowerCase() || association.repository.toLowerCase() !== target.repository.toLowerCase())
    throw Error("permission_denied");

  const read = await managedRead(target, "verification");
  const path = `/pulls/${attempt.pullRequestNumber}`;
  const readPull = async () => {
    const result = await read(path, prSchema);
    if (result.number !== attempt.pullRequestNumber || result.base.repo.id !== target.repositoryId || result.head.repo.id !== target.repositoryId ||
        result.base.ref !== target.baseBranch || result.head.ref !== association.head_branch) throw Error("permission_denied");
    return result;
  };
  const pull = await readPull();
  const [checkResult, fileResult] = includeDetails ? await Promise.allSettled([
    read(`/commits/${pull.head.sha}/check-runs?per_page=25&filter=latest`, checkSchema),
    read(`${path}/files?per_page=30`, filesSchema),
  ]) : [];
  const checkPage = checkResult?.status === "fulfilled" ? checkResult.value : undefined;
  const filePage = fileResult?.status === "fulfilled" ? fileResult.value : undefined;
  const current = includeDetails ? await readPull() : pull;
  if (current.head.sha !== pull.head.sha || current.base.sha !== pull.base.sha) throw Error("proposal_head_changed");
  const checks = checkPage?.check_runs.filter(check => check.head_sha === current.head.sha).map(({ name, status, conclusion }) => ({ name, status, conclusion })) ?? null;
  const changedFiles = filePage?.map(({ filename, ...file }) => ({ path: filename, ...file }));
  const checkCoverage = !checks ? "unavailable" : checkPage?.total_count === checks.length ? "complete" : "truncated";
  const fileCoverage = !changedFiles ? "unavailable" : current.changed_files === changedFiles.length ? "complete" : "truncated";
  const diagnostic = {
    ...(checkResult?.status === "rejected" ? {checks: proposalEvidenceDiagnostic(checkResult.reason)} : {}),
    ...(fileResult?.status === "rejected" ? {files: proposalEvidenceDiagnostic(fileResult.reason)} : {}),
  };
  return { target, diagnostic, evidence: { head: current.head.sha, base: current.base.sha, pullRequestNumber: current.number,
    state: current.state, merged: current.merged, checks, totalChecks: checkPage?.total_count ?? null, checkCoverage, fileCoverage,
    changedFiles, observedAt: new Date().toISOString(), codeRunStatus: "succeeded" } satisfies ImplementationEvidence };
}

export async function observeImplementation(access: RepositoryAccessContext, detail: ProposalDetail, attempt: ImplementationAttempt, includeDetails = true) {
  return (await observeAssociatedImplementation(access, detail, attempt, includeDetails)).evidence;
}

export async function inspectImplementationEvidence(access: RepositoryAccessContext, detail: ProposalDetail, attempt: ImplementationAttempt) {
  const {evidence, diagnostic} = await observeAssociatedImplementation(access, detail, attempt, true);
  return {...evidence, ...(Object.keys(diagnostic).length ? {observationFailures: diagnostic} : {})};
}

async function observeAcceptedDefinition(access: RepositoryAccessContext, detail: ProposalDetail, revision: number) {
  const proposal = await approvedRevision(access, detail, revision);
  if (!proposal.target.revision || proposal.target.kind !== "agent" && proposal.target.kind !== "workflow")
    throw Error("proposal_evidence_unavailable");
  const current = await currentDefinition(access, proposal);
  if (!current || current.revision === proposal.target.revision) throw Error("proposal_evidence_unavailable");
  return { definition: current.definition, evidence: { head: current.revision, observedAt: new Date().toISOString(),
    definitionId: proposal.target.id, definitionKind: proposal.target.kind, baseline: proposal.target.revision } satisfies ImplementationEvidence };
}

export async function observeDefinition(access: RepositoryAccessContext, detail: ProposalDetail, revision = detail.acceptedRevision) {
  if (!revision) throw Error("proposal_evidence_unavailable");
  return (await observeAcceptedDefinition(access, detail, revision)).evidence;
}

export async function verifyImplementation(access: RepositoryAccessContext, detail: ProposalDetail,
  input: { requestId: string | null; recordId: string; implementationRevision: string; results: VerificationResult[] }) {
  const attempt = input.requestId ? await findImplementationAttempt(access, detail, input.requestId) : undefined;
  const evidence = attempt ? await observeImplementation(access, detail, attempt) : await observeDefinition(access, detail);
  if (input.implementationRevision !== evidence.head) throw Error("proposal_head_changed");
  return proposalOperation<ProposalDetail>(access,
    { action: "verify", id: detail.id, ...input, evidence, proposalRevision: attempt?.proposalRevision ?? detail.acceptedRevision ?? undefined });
}

export async function observeRecordedVerification(access: RepositoryAccessContext, detail: ProposalDetail, requestId: string | null, proposalRevision: number | null, includeDetails = true) {
  if (!requestId) return observeDefinition(access, detail, proposalRevision);
  const attempt = await findImplementationAttempt(access, detail, requestId);
  return observeImplementation(access, detail, attempt, includeDetails);
}

export async function launchVerification(access: RepositoryAccessContext, detail: ProposalDetail,
  input: { verificationId: string; requestId: string | null; workflowId: string; implementationRevision: string; proposalRevision: number }) {
  const proposal = await approvedRevision(access, detail, input.proposalRevision);
  const attempt = input.requestId && await findImplementationAttempt(access, detail, input.requestId);
  if (input.requestId && (!attempt || attempt.proposalRevision !== input.proposalRevision)) throw Error("proposal_conflict");
  const storage = await getWorkflowRunStorage(access.repositoryId);
  const key = verificationRunKey(detail.id, input.verificationId);
  const replay = await storage.findRunByIdempotencyKey(key);
  if (replay) {
    const saved = detail.verificationRuns.find(item => item.id === input.verificationId);
    if (saved?.runId !== replay.run.id || saved.requestId !== input.requestId || saved.proposalRevision !== input.proposalRevision ||
        saved.head !== input.implementationRevision || replay.run.workflowId !== input.workflowId) throw Error("proposal_conflict");
    return { runId: replay.run.id };
  }
  const definition = !attempt ? await observeAcceptedDefinition(access, detail, input.proposalRevision) : undefined;
  const observation = attempt ? await observeImplementation(access, detail, attempt) : definition!.evidence;
  if (observation.head !== input.implementationRevision) throw Error("proposal_head_changed");
  const sources: VerificationAdmission["sources"] = [];
  function add(value: Omit<EvidenceSource, "version" | "observedAt" | "category">) {
    const source = { ...value, version: 1, observedAt: observation.observedAt, category: "observation" };
    sources.push(evidenceReferenceSchema.parse({ ...source, reference: agentDigest([detail.id, input.verificationId, source]) }));
  }
  const limitations = ["A completed Run, check result or merge does not establish deployment or a behavioural improvement.",
    "Use separately observed post-change execution evidence to assess operational outcomes. Repository and execution content can be incomplete."];
  if (attempt && "pullRequestNumber" in observation) {
    add({ kind: "run", id: attempt.runId, runId: attempt.runId, label: `Implementation Run ${attempt.status}`, revision: attempt.commitSha ?? undefined });
    add({ kind: "pull-request", id: String(observation.pullRequestNumber), label: `Pull request #${observation.pullRequestNumber} state`,
      gitRevision: observation.head, runId: attempt.runId });
    if (observation.checks) add({ kind: "commit", id: observation.head, label: `GitHub checks for ${observation.head.slice(0, 12)}`,
      gitRevision: observation.head, runId: attempt.runId });
    if (observation.changedFiles) add({ kind: "commit", id: observation.head,
      label: `Changed files for pull request #${observation.pullRequestNumber}`, gitRevision: observation.head, runId: attempt.runId });
    if (observation.checkCoverage !== "complete") limitations.push(`GitHub check coverage is ${observation.checkCoverage}.`);
    if (observation.fileCoverage !== "complete") limitations.push(`Changed-file coverage is ${observation.fileCoverage}.`);
  } else if (!("pullRequestNumber" in observation)) {
    add({ kind: observation.definitionKind, id: observation.definitionId, label: "Current Git definition", revision: observation.head });
    limitations.push("Definition publication evidence does not include CI or runtime commissioning.");
  }
  const context: VerificationAdmission = { proposalId: detail.id, proposalRevision: input.proposalRevision, id: input.verificationId,
    requestId: input.requestId, observation, sources, limitations };
  let definitionExcerpt = definition?.definition;
  if (definitionExcerpt) {
    try { assertNoSecrets(JSON.stringify(definitionExcerpt)); }
    catch { definitionExcerpt = undefined; limitations.push("The definition excerpt was omitted by the sensitive-content filter."); }
  }
  const brief = verificationBrief(proposal, context, definitionExcerpt);
  assertNoSecrets(brief);
  const run = await resolveWorkflowRunSnapshot(access, { kind: "workflow", id: input.workflowId }, brief, key);
  assertVerificationWorkflow(run);
  const current = await observeRecordedVerification(access, detail, input.requestId, input.proposalRevision, false);
  if (current.head !== observation.head) throw Error("proposal_head_changed");
  return { runId: (await storage.createVerificationRun(run, access.githubId, context)).run.id };
}

export async function acceptVerification(access: RepositoryAccessContext, detail: ProposalDetail, verificationId: string) {
  const draft = await proposalOperation<Awaited<ReturnType<WorkflowProposals["verificationDraft"]>>>(access,
    { action: "verification-draft", id: detail.id, verificationId });
  if (draft.status !== "reviewable" || !("report" in draft)) throw Error("proposal_verification_invalid");
  const membership = detail.verificationRuns.find(item => item.id === verificationId);
  if (!membership || membership.head !== draft.context.observation.head) throw Error("proposal_conflict");
  const attempt = membership.requestId && await findImplementationAttempt(access, detail, membership.requestId);
  const evidence = attempt ? await observeImplementation(access, detail, attempt) : await observeDefinition(access, detail, membership.proposalRevision);
  if (evidence.head !== membership.head) throw Error("proposal_head_changed");
  if (implementationEvidenceChanged(draft.context.observation, evidence)) throw Error("proposal_evidence_changed");
  return proposalOperation<ProposalDetail>(access, { action: "accept-verification", id: detail.id, verificationId, evidence });
}

export async function recheckRetainedVerification(access: RepositoryAccessContext, recordId: string) {
  const id = await proposalOperation<string>(access, { action: "verification-owner", recordId });
  const detail = await proposalOperation<ProposalDetail>(access, { action: "get", id });
  const record = await findVerificationRecord(access, detail, recordId);
  const latest = await observeRecordedVerification(access, detail, record.requestId, record.proposalRevision);
  if (!record.proposalRevision || implementationEvidenceChanged(record.evidence.acceptedObservation ?? record.evidence, latest))
    throw Error("proposal_evidence_changed");
}
