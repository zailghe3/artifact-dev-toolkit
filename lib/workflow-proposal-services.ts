import { z } from "zod";
import type { RepositoryAccessContext } from "./repository-authorization.ts";
import { getGitHubAppIdentityConfig } from "./repository-authorization.ts";
import { createGitHubAppJwt, githubHeaders, mintInstallationToken } from "./github-app.ts";
import { resolveManagedCodeRepositoryContext, type ManagedCodeRepositoryContext } from "./managed-code-repository.ts";
import { workflowRuntimeCommand, getWorkflowRunStorage, createWorkflowDefinitionRepository } from "./workflow-services.ts";
import { workflowRepositoryContext, resolveWorkflowRunSnapshot } from "./workflow-run-admission.ts";
import { createArtifact, updateArtifact } from "./artifacts.ts";
import { createArtifactRepository, ArtifactWriteConflictError, ArtifactDuplicateError, ArtifactNotFoundError,
  ArtifactWritePermissionError, ArtifactSecretRejectedError, ArtifactWriteValidationError } from "./artifact-repository.ts";
import { normalizeArtifactMetadata } from "./artifact-contract.ts";
import type { proposalOperationSchema, VerificationResult } from "../adt-runtime/src/advisor-proposal-contract.ts";
import type { ImplementationAttempt, ProposalDetail, ProposalSummary } from "./workflow-proposals.ts";
import { writeReviewedDefinition } from "./workflow-definition-updates.ts";
import { implementationBrief } from "./proposal-brief.ts";
import { readBoundedJson } from "./bounded-json.ts";

export function proposalOperation<T>(access: RepositoryAccessContext, request: z.infer<typeof proposalOperationSchema>) {
  const scope = workflowRepositoryContext(access);
  return workflowRuntimeCommand<T>({ operation: "proposals", repositoryId: scope.repositoryId, scope, actorId: access.githubId, request });
}

export async function artifactPreview(access: RepositoryAccessContext, detail: ProposalDetail) {
  if (detail.document.kind !== "artifact-proposal") return;
  const current = await createArtifactRepository(access).findByIdWithRevision(detail.document.metadata.id);
  if (!current) return null;
  const { id, title, type, description, tags, aliases, body } = current.artifact;
  return { id, title, type, description, tags, aliases, body, revision: current.currentFileSha };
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
  } catch (error) {
    const known = error instanceof ArtifactWriteConflictError || error instanceof ArtifactDuplicateError ||
      error instanceof ArtifactNotFoundError || error instanceof ArtifactWritePermissionError ||
      error instanceof ArtifactSecretRejectedError || error instanceof ArtifactWriteValidationError;
    return proposalOperation<ProposalDetail>(access, { action: "finish-artifact", id, requestId, state: known ? "conflict" : "uncertain" });
  }
  const { artifactId, fileSha, commitSha, commitUrl } = result;
  return proposalOperation<ProposalDetail>(access, { action: "finish-artifact", id, requestId, state: "published",
    publication: { artifactId, fileSha, commitSha, commitUrl } });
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
    result = await writeReviewedDefinition(access, kind, proposal.replacementDefinition, proposal.target.revision);
  } catch (error) {
    const state = error instanceof z.ZodError ||
      error instanceof Error && /invalid|conflict|missing|not_found|incompatible|unavailable|policy/.test(error.message) &&
      !/repository_unavailable|mutation_uncertain|response_invalid/.test(error.message) ? "conflict" : "uncertain";
    return proposalOperation<ProposalDetail>(access, { action: "finish-artifact", id: detail.id, requestId, state });
  }
  return proposalOperation<ProposalDetail>(access, { action: "finish-artifact", id: detail.id, requestId, state: "published",
    publication: { definitionId: proposal.target.id, definitionKind: kind, fileSha: result.fileSha } });
}

export async function definitionPreview(access: RepositoryAccessContext, detail: ProposalDetail) {
  const proposal = detail.document;
  if (proposal.kind !== "improvement-proposal" || (proposal.target.kind !== "agent" && proposal.target.kind !== "workflow")) return;
  const definitions = createWorkflowDefinitionRepository(access);
  const target = proposal.target;
  const version = target.kind === "agent" ? await definitions.getAgent(target.id) : await definitions.getWorkflow(target.id);
  return version ? { revision: version.fileSha, definition: version.definition } : null;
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
const prSchema = z.object({ number: z.number().int().positive(), state: z.enum(["open", "closed"]), merged: z.boolean(),
  head: z.object({ sha }), base: z.object({ repo: z.object({ id: z.number().int().positive() }) }) });
const checkSchema = z.object({ check_runs: z.array(z.object({ name: z.string().min(1).max(160),
  status: z.string().min(1).max(160), conclusion: z.string().min(1).max(160).nullable(),
  head_sha: sha })).max(25) });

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
  return async (path: string) => {
    const result = await fetch(base + path, { headers: githubHeaders(credential.token), redirect: "error",
      signal: AbortSignal.timeout(6_000), cache: "no-store" });
    if (!result.ok) throw Error("proposal_evidence_unavailable");
    return readBoundedJson(result, 512_000);
  };
}

export async function launchImplementation(
  access: RepositoryAccessContext, detail: ProposalDetail,
  input: { revision: number; requestId: string; workflowId: string; instructions: string; correctionId?: string },
) {
  const proposal = detail.document;
  if (detail.state !== "accepted" || detail.acceptedRevision !== input.revision ||
      proposal.kind !== "improvement-proposal" || ["agent","workflow"].includes(proposal.target.kind) ||
      !proposal.target.revision || !proposal.target.repository) throw Error("proposal_conflict");
  const correction = input.correctionId && detail.verification.find(item => item.id === input.correctionId);
  if (input.correctionId && !correction) throw Error("proposal_conflict");
  const brief = implementationBrief(detail.id, input.revision, proposal, detail.evidence, input.instructions, correction ? correction.results : []);
  const key = `improvement:${detail.id.slice(0, 32)}:${input.requestId}`;
  const storage = await getWorkflowRunStorage(access.repositoryId);
  const replay = await storage.findRunByIdempotencyKey(key);
  if (replay) {
    if (!detail.attempts.some(attempt => attempt.requestId === input.requestId && attempt.runId === replay.run.id) ||
        replay.run.initialInput !== brief || replay.run.workflowId !== input.workflowId) throw Error("proposal_conflict");
    return { runId: replay.run.id };
  }

  const run = await resolveWorkflowRunSnapshot(access, { kind: "workflow", id: input.workflowId }, brief, key);
  const managed = Object.values(run.managedCodeRepositoryContexts ?? {});
  const approved = proposal.target.repository.toLowerCase();
  if (!managed.length || run.executionPolicy === "read-only" ||
      managed.some(repo => `${repo.owner}/${repo.repository}`.toLowerCase() !== approved || repo.repositoryId !== managed[0].repositoryId ||
        repo.installationId !== managed[0].installationId || repo.baseBranch !== managed[0].baseBranch)) throw Error("permission_denied");
  const read = await managedRead(managed[0], "read");
  const ref = z.object({ object: z.object({ sha }) }).parse(await read(`/git/ref/heads/${encodeURIComponent(managed[0].baseBranch)}`));
  if (ref.object.sha !== proposal.target.revision) throw Error("proposal_conflict");

  const saved = await storage.createImplementationRun(run, access.githubId,
    { proposalId: detail.id, revision: input.revision, requestId: input.requestId });
  return { runId: saved.run.id };
}

export async function observeImplementation(access: RepositoryAccessContext, detail: ProposalDetail, attempt: ImplementationAttempt) {
  const proposal = detail.document;
  if (proposal.kind !== "improvement-proposal" || !attempt.pullRequestNumber || !attempt.commitSha || attempt.status !== "succeeded")
    throw Error("proposal_evidence_unavailable");
  const run = await (await getWorkflowRunStorage(access.repositoryId)).getRun(attempt.runId);
  const scope = workflowRepositoryContext(access);
  if (!run?.run.repositoryContext || run.run.repositoryContext.repositoryId !== scope.repositoryId ||
      run.run.repositoryContext.branch !== scope.branch || run.run.repositoryContext.installationId !== scope.installationId)
    throw Error("permission_denied");
  const targets = Object.values(run.run.managedCodeRepositoryContexts ?? {});
  const target = targets[0];
  if (!target || `${target.owner}/${target.repository}`.toLowerCase() !== proposal.target.repository?.toLowerCase() ||
      targets.some(candidate => candidate.repositoryId !== target.repositoryId || candidate.installationId !== target.installationId))
    throw Error("permission_denied");

  const read = await managedRead(target, "verification");
  const path = `/pulls/${attempt.pullRequestNumber}`;
  const pull = prSchema.parse(await read(path));
  if (pull.number !== attempt.pullRequestNumber || pull.base.repo.id !== target.repositoryId) throw Error("permission_denied");
  let checks = null;
  try {
    checks = checkSchema.parse(await read(`/commits/${pull.head.sha}/check-runs?per_page=25`)).check_runs
      .filter(check => check.head_sha === pull.head.sha).map(({ name, status, conclusion }) => ({ name, status, conclusion }));
  } catch { /* Missing check permission or observations is represented explicitly. */ }
  const current = prSchema.parse(await read(path));
  if (current.head.sha !== pull.head.sha || current.base.repo.id !== target.repositoryId) throw Error("proposal_conflict");
  return { head: current.head.sha, pullRequestNumber: current.number, state: current.state, merged: current.merged,
    checks, observedAt: new Date().toISOString(), codeRunStatus: "succeeded" as const };
}

export async function observeDefinition(access: RepositoryAccessContext, detail: ProposalDetail) {
  const proposal = detail.document;
  if (proposal.kind !== "improvement-proposal" || !proposal.target.revision ||
      !detail.acceptedRevision || proposal.target.kind !== "agent" && proposal.target.kind !== "workflow")
    throw Error("proposal_evidence_unavailable");
  const current = await definitionPreview(access, detail);
  if (!current || current.revision === proposal.target.revision) throw Error("proposal_evidence_unavailable");
  return { head: current.revision, observedAt: new Date().toISOString(),
    definitionId: proposal.target.id, definitionKind: proposal.target.kind, baseline: proposal.target.revision };
}

export async function verifyImplementation(access: RepositoryAccessContext, detail: ProposalDetail,
  input: { requestId: string | null; recordId: string; implementationRevision: string; results: VerificationResult[] }) {
  const attempt = detail.attempts.find(item => item.requestId === input.requestId);
  if (input.requestId !== null && !attempt) throw Error("proposal_not_found");
  const evidence = attempt ? await observeImplementation(access, detail, attempt) : await observeDefinition(access, detail);
  if (input.implementationRevision !== evidence.head) throw Error("proposal_conflict");
  return proposalOperation<ProposalDetail>(access,
    { action: "verify", id: detail.id, ...input, evidence });
}
