import { z } from "zod";
import {
  proposalIdSchema, proposalKinds, proposalOperationSchema, proposalRevisionSchema, verificationResultSchema,
} from "../../../../adt-runtime/src/advisor-proposal-contract";
import { requireApiRepositoryAccess } from "@/lib/auth";
import { noStoreHeaders } from "@/lib/auth-core";
import { readBoundedJson } from "@/lib/bounded-json";
import { createKnowledgeProposalStore } from "@/lib/advisor-knowledge-services";
import { artifactPreview, definitionPreview, publishDefinitionProposal, reconcileArtifactProposal, launchImplementation, observeDefinition, observeImplementation, proposalOperation, publishArtifactProposal, verifyImplementation } from "@/lib/workflow-proposal-services";
import type { ProposalDetail } from "@/lib/workflow-proposals";
import { assertNoSecrets } from "@/lib/artifact-repository";

const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("publish"), id: proposalIdSchema, revision: proposalRevisionSchema, requestId: z.uuid() }).strict(),
  z.object({ action: z.literal("apply-definition"), id: proposalIdSchema, revision: proposalRevisionSchema, requestId: z.uuid() }).strict(),
  z.object({ action: z.literal("implement"), id: proposalIdSchema, revision: proposalRevisionSchema, requestId: z.uuid(),
    workflowId: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80), instructions: z.string().max(12_000), correctionId: z.uuid().optional(),
  }).strict(),
  z.object({ action: z.literal("verify"), id: proposalIdSchema, implementationRevision: z.string().regex(/^[a-f0-9]{40,64}$/i),
    requestId: z.uuid().nullable(), recordId: z.uuid(), results: z.array(verificationResultSchema).min(1).max(12) }).strict(),
  z.object({ action: z.literal("reconcile"), id: proposalIdSchema, revision: proposalRevisionSchema }).strict(),
  z.object({ action: z.literal("retain"), id: proposalIdSchema, recordId: z.uuid() }).strict(),
]);

const safeEdit = proposalOperationSchema.options.filter(option => ["edit","review","accept","reject","supersede"]
  .some(action => option.shape.action.safeParse(action).success));

const json = (value: unknown, status = 200) => Response.json(value, { status, headers: noStoreHeaders });
function failure(error: unknown) {
  const code = error instanceof z.ZodError ? "proposal_invalid" : error && typeof error === "object" && "code" in error
    ? String(error.code) : error instanceof Error ? error.message : "proposal_unavailable";
  switch (code) {
    case "permission_denied": return json({ error: "Current repository authority is required." }, 403);
    case "proposal_not_found": return json({ error: "Proposal or implementation attempt is unavailable." }, 404);
    case "proposal_invalid": return json({ error: "Check the proposal fields and their size limits." }, 400);
    case "proposal_conflict": return json({ error: "The proposal, target revision or reviewed pull request changed. Refresh before continuing." }, 409);
    default: return json({ error: "The proposal operation or its evidence is temporarily unavailable." }, 503);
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
    const detail = await proposalOperation<ProposalDetail>(auth.access, { action: "get", id });
    if (params.has("definitionEvidence")) return json(await observeDefinition(auth.access, detail));
    if (params.has("attempt")) {
      const attempt = detail.attempts.find(item => item.requestId === params.get("attempt"));
      if (!attempt) throw Error("proposal_not_found");
      return json(await observeImplementation(auth.access, detail, attempt));
    }
    const artifact = await artifactPreview(auth.access, detail).catch(() => undefined);
    const definition = await definitionPreview(auth.access, detail).catch(() => undefined);
    return json({ ...detail, artifact, definition });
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
    if (body.action === "reconcile") return json(await reconcileArtifactProposal(auth.access, detail, body.revision));
    if (body.action === "implement") return json(await launchImplementation(auth.access, detail, body), 201);
    if (body.action === "verify") {
      const { requestId, recordId, implementationRevision, results } = body;
      return json(await verifyImplementation(auth.access, detail, { requestId, recordId, implementationRevision, results }));
    }

    const record = detail.verification.find(item => item.id === body.recordId);
    if (!record || detail.document.kind !== "improvement-proposal") throw Error("proposal_not_found");
    const attempt = detail.attempts.find(item => item.requestId === record.requestId);
    if (record.requestId && !attempt) throw Error("proposal_not_found");
    const current = attempt ? await observeImplementation(auth.access, detail, attempt) : await observeDefinition(auth.access, detail);
    const source = "pullRequestNumber" in current ? `pull request #${current.pullRequestNumber}` : `${current.definitionKind} ${current.definitionId}`;
    if (current.head !== record.implementationRevision) throw Error("proposal_conflict");
    const text = [
      detail.document.summary, `Proposal ${detail.id}, revision ${attempt?.proposalRevision ?? detail.acceptedRevision}`,
      `Reviewed ${source} at ${current.head}`,
      ...record.results.map(item => `- Criterion ${item.criterion} (${item.outcome}): ${item.findings}`),
    ].join("\n\n");
    assertNoSecrets(text);
    const now = new Date().toISOString();
    const store = await createKnowledgeProposalStore(auth.access, { githubId: auth.session.githubId, login: auth.session.login, sessionId: auth.session.id });
    return json(await store.save({ expectedSha: null, document: { body: text, metadata: {
      id: `verification-${record.id}`, title: detail.document.title.slice(0, 160), type: "finding",
      status: "resolved", stage: record.results.every(result => result.outcome === "satisfied") ? "verified" : "observation",
      verifiedAt: record.results.every(result => result.outcome === "satisfied") ? record.createdAt : undefined,
      tags: ["verification"], createdAt: now, updatedAt: now,
      runIds: [detail.runId, ...(attempt ? [attempt.runId] : [])], workflowIds: [detail.workflowId], agentIds: [], related: [], supersedes: [],
      evidence: [{ revision: current.head, source }],
    } } }), 201);
  } catch (error) { return failure(error); }
}
