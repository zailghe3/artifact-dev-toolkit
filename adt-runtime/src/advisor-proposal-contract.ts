import { z } from "zod";
import { evidenceIdSchema, evidenceReferenceSchema } from "./evidence-contract.ts";
import { executionFailureEvidenceSchema } from "./provider-execution.ts";

export const proposalKinds = ["improvement-proposal", "artifact-proposal"] as const;
export type ProposalKind = typeof proposalKinds[number];
export const isProposalBlock = (type: string): type is ProposalKind => (proposalKinds as readonly string[]).includes(type);
export const ADVISOR_WORKFLOW_VERSION = 1;
export function usesAdvisorBlocks(plan: { nodes: readonly { blockType: string; config?: unknown }[] }) {
  return plan.nodes.some(node => {
    if (isProposalBlock(node.blockType)) return true;
    const config = node.config as { presentation?: { kind?: string } } | undefined;
    return node.blockType === "display-output" && config?.presentation?.kind === "recommendations";
  });
}
export const advisorProposalConfigSchema = z.object({}).strict();

const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const line = z.string().trim().min(1).max(160);
const text = z.string().trim().min(1).max(4_000);
const revision = z.string().regex(/^[a-f0-9]{40,64}$/i);
const evidence = z.array(evidenceIdSchema).max(12).default([]);
const repository = z.string().regex(/^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/);

export const improvementProposalSchema = z.object({
  version: z.literal(1), kind: z.literal("improvement-proposal"), title: line, summary: text,
  target: z.object({
    kind: z.enum(["agent", "workflow", "code", "configuration", "specification", "documentation"]),
    id: z.string().trim().min(1).max(240), revision: revision.optional(), repository: repository.optional(),
  }).strict(),
  problem: text, evidence, proposedChange: text, expectedBenefit: text,
  risks: z.array(text).max(6), dependencies: z.array(text).max(6),
  acceptanceCriteria: z.array(text).min(1).max(12), verificationApproach: text,
  effort: z.enum(["small", "medium", "large", "unknown"]), priority: z.enum(["low", "medium", "high"]),
  implementationBrief: z.string().max(12_000).optional(),
  replacementDefinition: z.record(z.string(), z.unknown()).optional(),
}).strict().refine(value => value.target.kind !== "agent" && value.target.kind !== "workflow" || slug.safeParse(value.target.id).success);

export const artifactProposalSchema = z.object({
  version: z.literal(1), kind: z.literal("artifact-proposal"), title: line,
  metadata: z.object({
    id: slug, title: line, description: z.string().max(2_000), type: slug,
    tags: z.array(z.string().trim().min(1).max(80)).max(20),
    aliases: z.array(z.string().trim().min(1).max(80)).max(20),
  }).strict(),
  body: z.string().min(1).max(49_152), expectedRevision: revision.nullable(), rationale: text, evidence,
}).strict();

export const workflowProposalSchema = z.discriminatedUnion("kind", [improvementProposalSchema, artifactProposalSchema]);
export type WorkflowProposal = z.infer<typeof workflowProposalSchema>;
export const proposalLists = {
  improvementProposals: z.array(improvementProposalSchema).max(6).optional(),
  artifactProposals: z.array(artifactProposalSchema).max(6).optional(),
};
const blocksOnly = z.object({ version: z.literal(1), ...proposalLists }).strict();

export function proposalsFromOutput(raw: string, kind: ProposalKind): WorkflowProposal[] {
  if (new TextEncoder().encode(raw).length > 64_000) throw new Error("proposal_output_invalid");
  const value: unknown = JSON.parse(raw);
  if (typeof value !== "object" || value === null || !("version" in value) || value.version !== 1) throw new Error("proposal_output_invalid");
  if (!("kind" in value) || value.kind !== "recommendations") blocksOnly.parse(value);
  return kind === "improvement-proposal"
    ? proposalLists.improvementProposals.parse("improvementProposals" in value ? value.improvementProposals : undefined) ?? []
    : proposalLists.artifactProposals.parse("artifactProposals" in value ? value.artifactProposals : undefined) ?? [];
}

export function proposalPlanNodes(id: z.ZodString) {
  return [
    z.object({ id, blockType: z.literal("improvement-proposal"), blockVersion: z.literal(1), config: advisorProposalConfigSchema }).strict(),
    z.object({ id, blockType: z.literal("artifact-proposal"), blockVersion: z.literal(1), config: advisorProposalConfigSchema }).strict(),
  ] as const;
}

export const proposalIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const proposalRevisionSchema = z.number().int().min(1).max(100);
export const verificationResultSchema = z.object({
  criterion: z.number().int().min(1).max(12),
  outcome: z.enum(["satisfied", "not-satisfied", "partially-satisfied", "not-verifiable"]),
  findings: text,
  evidence: z.array(evidenceIdSchema).max(12).optional(),
}).strict();
export type VerificationResult = z.infer<typeof verificationResultSchema>;

export const verificationReportSchema = z.object({ version: z.literal(1),
  results: z.array(verificationResultSchema.extend({ evidence: z.array(evidenceIdSchema).max(12) })).min(1).max(12),
  limitations: z.array(z.string().trim().min(1).max(500)).max(8),
}).strict();

export const implementationEvidenceSchema = z.union([
  z.object({ pullRequestNumber: z.number().int().positive(), head: revision, observedAt: z.iso.datetime(),
    state: z.enum(["open","closed"]), merged: z.boolean(),
    checks: z.array(z.object({ name: line, status: line, conclusion: line.nullable() }).strict()).max(25).nullable(),
    checkCoverage: z.enum(["complete", "truncated", "unavailable"]).optional(),
    totalChecks: z.number().int().nonnegative().nullable().optional(), base: revision.optional(),
    changedFiles: z.array(z.object({ path: z.string().min(1).max(512), status: line,
      additions: z.number().int().nonnegative(), deletions: z.number().int().nonnegative() }).strict()).max(30).optional(),
    fileCoverage: z.enum(["complete", "truncated", "unavailable"]).optional(), codeRunStatus: z.literal("succeeded"),
  }).strict(),
  z.object({ head: revision, observedAt: z.iso.datetime(), definitionKind: z.enum(["agent","workflow"]),
    definitionId: slug, baseline: revision }).strict(),
]);
export type ImplementationEvidence = z.infer<typeof implementationEvidenceSchema>;

export function implementationEvidenceChanged(previous: ImplementationEvidence, current: ImplementationEvidence) {
  if (previous.head !== current.head) return true;
  if (!("pullRequestNumber" in previous)) return !("definitionId" in current) || previous.definitionId !== current.definitionId || previous.definitionKind !== current.definitionKind;
  if (!("pullRequestNumber" in current) || previous.pullRequestNumber !== current.pullRequestNumber ||
      previous.state !== current.state || previous.merged !== current.merged || previous.base && previous.base !== current.base) return true;
  const checks = (items: typeof current.checks) => items?.map(item => JSON.stringify([item.name, item.status, item.conclusion])).sort().join("\n");
  return Boolean(previous.checks && (checks(previous.checks) !== checks(current.checks) ||
    previous.checkCoverage && previous.checkCoverage !== current.checkCoverage || previous.totalChecks != null && previous.totalChecks !== current.totalChecks));
}

export const definitionObservationSchema = z.object({
  status: z.enum(["matching", "unchanged", "conflict", "unavailable"]),
  definitionKind: z.enum(["agent","workflow"]), definitionId: slug,
  expectedRevision: revision, observedRevision: revision.nullable(), observedAt: z.iso.datetime(),
  failure: executionFailureEvidenceSchema.optional(),
}).strict().refine(value => !value.failure || value.status === "unavailable" && value.observedRevision === null);
export type DefinitionObservation = z.infer<typeof definitionObservationSchema>;

const proposalStateSchema = z.enum(["generated","under-review","accepted","rejected","superseded","publishing","published","conflict","uncertain"]);
export const implementationCorrectionSchema = z.object({
  reviewId: z.uuid(), priorRequestId: z.uuid(), priorRunId: z.uuid(), publishNodeId: slug,
  runnerJobId: z.string().regex(/^[a-f0-9]{48}$/), repositoryTaskId: slug,
  headBranch: z.string().regex(/^adt\/codex\/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/),
  pullRequestNumber: z.number().int().positive(), reviewedHead: revision,
}).strict();
export const implementationLineageSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.enum(["initial", "replacement"]), baseline: revision }).strict(),
  z.object({ mode: z.literal("correction"), baseline: revision, prior: implementationCorrectionSchema }).strict(),
]);
export type ImplementationLineage = z.infer<typeof implementationLineageSchema>;
export const implementationRequestSchema = z.object({
  proposalId: proposalIdSchema, revision: proposalRevisionSchema, requestId: z.uuid(), lineage: implementationLineageSchema.optional(),
  inputDigest: evidenceIdSchema.optional(),
}).strict();
export type ImplementationRequest = z.infer<typeof implementationRequestSchema>;

export const verificationAdmissionSchema = z.object({
  proposalId: proposalIdSchema, proposalRevision: proposalRevisionSchema, id: z.uuid(), requestId: z.uuid().nullable(),
  observation: implementationEvidenceSchema, sources: z.array(evidenceReferenceSchema).min(1).max(24),
  limitations: z.array(z.string().max(500)).max(12),
}).strict();
export type VerificationAdmission = z.infer<typeof verificationAdmissionSchema>;
export const proposalOperationSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list"), query: z.string().max(120).optional(), state: proposalStateSchema.optional(),
    kind: z.enum(proposalKinds).optional() }).strict(),
  z.object({ action: z.literal("get"), id: proposalIdSchema }).strict(),
  z.object({ action: z.literal("attempt"), id: proposalIdSchema, requestId: z.uuid() }).strict(),
  z.object({ action: z.literal("verification-record"), id: proposalIdSchema, recordId: z.uuid() }).strict(),
  z.object({ action: z.literal("verification-owner"), recordId: z.uuid() }).strict(),
  z.object({ action: z.literal("verification-history"), id: proposalIdSchema, offset: z.number().int().min(0).max(10_000) }).strict(),
  z.object({ action: z.literal("revision"), id: proposalIdSchema, revision: proposalRevisionSchema }).strict(),
  ...(["review", "accept", "reject", "supersede"] as const).map(action =>
    z.object({ action: z.literal(action), id: proposalIdSchema, revision: proposalRevisionSchema }).strict()),
  z.object({ action: z.literal("edit"), id: proposalIdSchema, revision: proposalRevisionSchema, document: workflowProposalSchema }).strict(),
  z.object({ action: z.enum(["claim-artifact","claim-definition"]), id: proposalIdSchema, revision: proposalRevisionSchema, requestId: z.uuid() }).strict(),
  z.object({ action: z.literal("finish-artifact"), id: proposalIdSchema, requestId: z.uuid(),
    state: z.enum(["published","conflict","uncertain"]),
    failure: executionFailureEvidenceSchema.optional(),
    publication: z.union([
      z.object({ artifactId: slug, fileSha: revision, commitSha: revision, commitUrl: z.url().max(512) }).strict(),
      z.object({ definitionId: slug, definitionKind: z.enum(["workflow","agent"]), fileSha: revision }).strict(),
      z.object({ artifactId: slug, fileSha: revision, observedGitRevision: revision }).strict(),
    ]).optional(),
  }).strict(),
  z.object({ action: z.literal("reconcile-artifact"), id: proposalIdSchema, revision: proposalRevisionSchema,
    artifact: z.object({ artifactId: slug, fileSha: revision, observedGitRevision: revision }).strict() }).strict(),
  z.object({ action: z.literal("reconcile-definition"), id: proposalIdSchema, revision: proposalRevisionSchema,
    observation: definitionObservationSchema }).strict(),
  z.object({ action: z.literal("renew-baseline"), id: proposalIdSchema, revision: proposalRevisionSchema,
    observedRevision: revision }).strict(),
  z.object({ action: z.literal("verification-draft"), id: proposalIdSchema, verificationId: z.uuid() }).strict(),
  z.object({ action: z.literal("accept-verification"), id: proposalIdSchema, verificationId: z.uuid(),
    evidence: implementationEvidenceSchema }).strict(),
  z.object({ action: z.literal("verify"), id: proposalIdSchema, recordId: z.uuid(), requestId: z.uuid().nullable(),
    implementationRevision: revision, results: z.array(verificationResultSchema).min(1).max(12),
    evidence: implementationEvidenceSchema, proposalRevision: proposalRevisionSchema.optional(),
  }).strict(),
]);
