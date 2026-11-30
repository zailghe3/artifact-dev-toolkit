import { z } from "zod";

const identity = z.string().min(1).max(160);
export const evidenceIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const evidenceSourceSchema = z.object({
  version: z.literal(1),
  kind: z.enum(["run", "activation", "workflow", "agent", "model", "tool", "knowledge", "artifact",
    "conversation", "response", "commit", "pull-request", "verification", "metrics"]),
  id: identity,
  label: identity,
  category: z.enum(["observation", "calculation", "interpretation", "hypothesis", "recommendation", "human-decision", "verified-outcome"]),
  revision: identity.optional(),
  gitRevision: z.string().regex(/^[a-f0-9]{40,64}$/i).optional(),
  runId: z.uuid().optional(),
  generation: z.number().int().positive().optional(),
  activationId: identity.optional(),
  attempt: z.number().int().positive().optional(),
  observedAt: z.iso.datetime(),
}).strict();
export const evidenceReferenceSchema = evidenceSourceSchema.extend({ reference: evidenceIdSchema }).strict();
export type EvidenceSource = z.infer<typeof evidenceSourceSchema>;
export type EvidenceReference = z.infer<typeof evidenceReferenceSchema>;
export type ResolvedEvidence = { reference: string; status: "verified"; source: EvidenceSource; href?: string } |
  { reference: string; status: "unverifiable" };

const short = z.string().trim().min(1).max(160);
const text = z.string().trim().min(1).max(2_000);
export const recommendationSchema = z.object({
  title: short, summary: text, problem: text, evidence: z.array(evidenceIdSchema).max(12),
  reasoning: text, assumptions: z.array(text).max(4).optional(), expectedBenefit: text,
  effort: z.enum(["small", "medium", "large", "unknown"]),
  priority: z.enum(["low", "medium", "high"]),
  confidence: z.enum(["low", "medium", "high"]), uncertainty: text,
  risks: z.array(text).max(4), nextAction: text, appliesTo: short,
}).strict();
export const recommendationsVisualSchema = z.object({
  version: z.literal(1), kind: z.literal("recommendations"), title: short.optional(),
  answer: z.string().max(12_000), recommendations: z.array(recommendationSchema).max(6),
}).strict();

export const ADVISOR_EVIDENCE_CAPABILITY = "advisor:evidence-v1";
