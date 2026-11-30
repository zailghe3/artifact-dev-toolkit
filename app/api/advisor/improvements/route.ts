import { z } from "zod";
import {
  proposalIdSchema, proposalKinds, proposalOperationSchema, proposalRevisionSchema, verificationResultSchema, implementationEvidenceChanged,
} from "../../../../adt-runtime/src/advisor-proposal-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson } from "@/lib/bounded-json";
import { createKnowledgeProposalStore } from "@/lib/advisor-knowledge-services";
import { artifactPreview, definitionPreview, publishDefinitionProposal, reconcileArtifactProposal, reconcileDefinitionProposal,
  renewProposalBaseline, launchImplementation, observeDefinition, inspectImplementationEvidence, observeRecordedVerification,
  proposalOperation, publishArtifactProposal, verifyImplementation, launchVerification, acceptVerification, findVerificationRecord,
  findImplementationAttempt } from "@/lib/workflow-proposal-services";
import type { WorkflowProposal } from "../../../../adt-runtime/src/advisor-proposal-contract";
import type { ProposalDetail } from "@/lib/workflow-proposals";
import { ArtifactRepositoryContentError, ArtifactRepositoryUnavailableError, artifactReadDiagnostic, assertNoSecrets } from "@/lib/artifact-repository";
import { executionFailureEvidenceSchema } from "../../../../adt-runtime/src/provider-execution";
import { managementObservationSchema } from "../../../../adt-runtime/src/runtime-control-contract";
import { RuntimeManagementError } from "@/lib/runtime-service-client";

const workflowId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const revisionSha = z.string().regex(/^[a-f0-9]{40,64}$/i);
const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("publish"), id: proposalIdSchema, revision: proposalRevisionSchema, requestId: z.uuid() }).strict(),
  z.object({ action: z.literal("apply-definition"), id: proposalIdSchema, revision: proposalRevisionSchema, requestId: z.uuid() }).strict(),
  z.object({ action: z.literal("implement"), id: proposalIdSchema, revision: proposalRevisionSchema, requestId: z.uuid(),
    workflowId, instructions: z.string().max(12_000), mode: z.enum(["initial", "replacement", "correction"]).optional(), correctionId: z.uuid().optional(),
  }).strict(),
  z.object({ action: z.literal("verify"), id: proposalIdSchema, implementationRevision: revisionSha,
    requestId: z.uuid().nullable(), recordId: z.uuid(), results: z.array(verificationResultSchema).min(1).max(12) }).strict(),
  z.object({ action: z.literal("launch-verification"), id: proposalIdSchema, verificationId: z.uuid(), requestId: z.uuid().nullable(),
    workflowId, implementationRevision: revisionSha, proposalRevision: proposalRevisionSchema }).strict(),
  z.object({ action: z.literal("accept-verification"), id: proposalIdSchema, verificationId: z.uuid() }).strict(),
  z.object({ action: z.literal("reconcile"), id: proposalIdSchema, revision: proposalRevisionSchema }).strict(),
  z.object({ action: z.literal("renew-baseline"), id: proposalIdSchema, revision: proposalRevisionSchema, workflowId: workflowId.optional() }).strict(),
  z.object({ action: z.literal("retain"), id: proposalIdSchema, recordId: z.uuid() }).strict(),
]);

const safeEdit = proposalOperationSchema.options.filter(option => ["edit","review","accept","reject","supersede"]
  .some(action => option.shape.action.safeParse(action).success));

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStoreHeaders });
function proposalObservation(error: unknown) {
  if (error instanceof ArtifactRepositoryUnavailableError || error instanceof ArtifactRepositoryContentError) return artifactReadDiagnostic(error);
  return error instanceof Error && "executionEvidence" in error ? executionFailureEvidenceSchema.safeParse(error.executionEvidence).data : undefined;
}

function failure(error: unknown) {
  const code = error instanceof z.ZodError ? "proposal_invalid" : error && typeof error === "object" && "code" in error
    ? String(error.code) : error instanceof Error ? error.message : "proposal_unavailable";
  const runtime = error instanceof RuntimeManagementError ? error : undefined;
  const diagnostic = runtime ? managementObservationSchema.safeParse(runtime.observation).data : undefined;
  const execution = diagnostic?.execution ?? proposalObservation(error);
  const reply = (message: string, status: number, publicCode = code) => json({error: message, code: publicCode,
    requestId: diagnostic?.requestId, diagnostic, operation: runtime?.operation, executionDiagnostic: execution}, status);
  switch (code) {
    case "permission_denied": return reply("Current repository authority is required.", 403);
    case "proposal_not_found": return reply("Proposal or implementation attempt is unavailable.", 404);
    case "proposal_invalid": return reply("Check the proposal fields and their size limits.", 400);
    case "proposal_conflict": return reply("The proposal state changed or another attempt already holds this operation. Refresh before continuing.", 409);
    case "proposal_baseline_changed": return reply("The managed base branch changed. Prepare a new baseline and review it before launching.", 409);
    case "proposal_head_changed": return reply("The implementation revision changed. Inspect the current head and review new evidence before continuing.", 409);
    case "proposal_evidence_changed": return reply("The recorded checks or repository state changed. Refresh the evidence and review the findings again.", 409);
    case "proposal_continuation_unavailable": return reply("The Workflow or Runner cannot carry out this managed attempt. Continuation requires a supported Runner and the original open managed pull request. An authorised replacement can start a new attempt.", 409);
    case "execution_read_only_required":
    case "execution_read_only_provider":
    case "proposal_verifier_incompatible": return reply("Select a read-only Workflow with one verifier Agent. The Workflow must use an approved evidence-capable Connection.", 409);
    case "proposal_verification_invalid": return reply("The verification Run did not return a complete assessment with valid evidence references.", 409);
    default: return reply(execution?.outcome === "completed" ? "Git accepted the publication. ADT could not verify the saved proposal state." :
      "The proposal operation or its evidence is temporarily unavailable.", 503, "proposal_unavailable");
  }
}

export async function GET(request: Request) {
  const auth = await requireApiRepositoryAccess(request);
  if (auth instanceof Response) return auth;
  try {
    const params = new URL(request.url).searchParams;
    if (!params.has("id")) {
      const input = proposalOperationSchema.parse({ action: "list", query: params.get("q") ?? undefined,
        state: params.get("state") ?? undefined, kind: params.has("kind") ? z.enum(proposalKinds).parse(params.get("kind")) : undefined });
      return json(await proposalOperation(auth.access, input));
    }
    const id = proposalIdSchema.parse(params.get("id"));
    if (params.has("revision")) return json(await proposalOperation(auth.access, { action: "revision", id,
      revision: proposalRevisionSchema.parse(Number(params.get("revision"))) }));
    if (params.has("verificationDraft")) return json(await proposalOperation(auth.access, { action: "verification-draft", id,
      verificationId: z.uuid().parse(params.get("verificationDraft")) }));
    if (params.has("verificationOffset")) return json(await proposalOperation(auth.access, { action: "verification-history", id,
      offset: z.number().int().min(0).max(10_000).parse(Number(params.get("verificationOffset"))) }));
    const detail = await proposalOperation<ProposalDetail>(auth.access, { action: "get", id });
    if (params.has("definitionEvidence")) return json(await observeDefinition(auth.access, detail));
    if (params.has("attempt")) {
      const attempt = await findImplementationAttempt(auth.access, detail, z.uuid().parse(params.get("attempt")));
      return json(await inspectImplementationEvidence(auth.access, detail, attempt));
    }
    if (params.has("verificationHead")) {
      const record = await findVerificationRecord(auth.access, detail, z.uuid().parse(params.get("verificationHead")));
      return json(await observeRecordedVerification(auth.access, detail, record.requestId, record.proposalRevision));
    }
    const [artifact, definition] = await Promise.allSettled([artifactPreview(auth.access, detail), definitionPreview(auth.access, detail)]);
    const preview = artifact.status === "rejected" ? artifact : definition.status === "rejected" ? definition : undefined;
    return json({ ...detail, artifact: artifact.status === "fulfilled" ? artifact.value : undefined,
      definition: definition.status === "fulfilled" ? definition.value : undefined,
      previewFailure: preview ? proposalObservation(preview.reason) ?? {cause: "proposal_evidence_unavailable"} : undefined });
  } catch (error) { return failure(error); }
}

export async function POST(request: Request) {
  const auth = await requireApiRepositoryAccess(request, { fresh: true });
  if (auth instanceof Response) return auth;
  try {
    const input: unknown = await readBoundedJson(request, 72_000);
    const edit = safeEdit.map(option => option.safeParse(input)).find(result => result.success);
    if (edit?.success) return json(await proposalOperation(auth.access, edit.data));
    const body = requestSchema.parse(input);
    if (body.action === "publish") return json(await publishArtifactProposal(auth.access, body.id, body.revision, body.requestId));
    const detail = await proposalOperation<ProposalDetail>(auth.access, { action: "get", id: body.id });
    if (body.action === "apply-definition") return json(await publishDefinitionProposal(auth.access, detail, body.revision, body.requestId));
    if (body.action === "reconcile") return json(await (detail.kind === "artifact-proposal"
      ? reconcileArtifactProposal(auth.access, detail, body.revision) : reconcileDefinitionProposal(auth.access, detail, body.revision)));
    if (body.action === "renew-baseline") return json(await renewProposalBaseline(auth.access, detail, body.revision, body.workflowId));
    if (body.action === "implement") return json(await launchImplementation(auth.access, detail, body), 201);
    if (body.action === "launch-verification") return json(await launchVerification(auth.access, detail, body), 201);
    if (body.action === "accept-verification") return json(await acceptVerification(auth.access, detail, body.verificationId));
    if (body.action === "verify") {
      const { requestId, recordId, implementationRevision, results } = body;
      return json(await verifyImplementation(auth.access, detail, { requestId, recordId, implementationRevision, results }));
    }

    const record = await findVerificationRecord(auth.access, detail, body.recordId);
    if (!record?.proposalRevision || detail.document.kind !== "improvement-proposal") throw Error("proposal_not_found");
    const attempt = record.requestId ? await findImplementationAttempt(auth.access, detail, record.requestId) : undefined;
    const current = await observeRecordedVerification(auth.access, detail, record.requestId, record.proposalRevision);
    const source = "pullRequestNumber" in current ? `pull request #${current.pullRequestNumber}` : `${current.definitionKind} ${current.definitionId}`;
    if (current.head !== record.implementationRevision) throw Error("proposal_head_changed");
    if (implementationEvidenceChanged(record.evidence.acceptedObservation ?? record.evidence, current)) throw Error("proposal_evidence_changed");
    const approved = await proposalOperation<WorkflowProposal>(auth.access, { action: "revision", id: detail.id, revision: record.proposalRevision });
    if (approved.kind !== "improvement-proposal") throw Error("proposal_conflict");
    const text = [
      approved.summary, `Proposal ${detail.id}, revision ${record.proposalRevision}`,
      `Reviewed ${source} at ${current.head}`,
      ...record.results.map(item => `- Criterion ${item.criterion} (${item.outcome}): ${item.findings}`),
      ...(record.evidence.limitations ?? []).map(limitation => `- Limitation: ${limitation}`),
    ].join("\n\n");
    assertNoSecrets(text);
    const now = new Date().toISOString();
    const store = await createKnowledgeProposalStore(auth.access, { githubId: auth.session.githubId, login: auth.session.login, sessionId: auth.session.id });
    return json(await store.save({ expectedSha: null, document: { body: text, metadata: {
      id: `verification-${record.id}`, title: approved.title, type: "finding",
      status: "resolved", stage: record.results.every(result => result.outcome === "satisfied") ? "verified" : "observation",
      verifiedAt: record.results.every(result => result.outcome === "satisfied") ? record.createdAt : undefined,
      tags: ["verification"], createdAt: now, updatedAt: now,
      runIds: [detail.runId, ...(attempt ? [attempt.runId] : []), ...(record.evidence.verificationRunId ? [record.evidence.verificationRunId] : [])],
      workflowIds: [...new Set([detail.workflowId, ...("definitionId" in current && current.definitionKind === "workflow" ? [current.definitionId] : [])])],
      agentIds: "definitionId" in current && current.definitionKind === "agent" ? [current.definitionId] : [], related: [], supersedes: [],
      evidence: [{ revision: current.head, source }],
      evidenceSources: record.evidence.supportingEvidence?.flatMap(item => item.status === "verified" ? [item.source] : []).slice(0, 16),
      applicableRevisions: "definitionId" in current ? [{ kind: current.definitionKind, id: current.definitionId, revision: current.head }] : undefined,
    } } }), 201);
  } catch (error) { return failure(error); }
}
