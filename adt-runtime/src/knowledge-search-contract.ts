import { z } from "zod";
import { executionFailureEvidenceSchema, recordedPostgresFailureCause, type ExecutionFailureEvidence } from "./provider-execution.ts";

const id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const revision = z.string().min(1).max(128);

export const embeddingConfigurationSchema = z.object({
  connectionId: id,
  model: z.string().trim().min(1).max(160).regex(/^[^\s\x00-\x1f\x7f]+$/),
  dimensions: z.number().int().min(1).max(4096),
  protocol: z.enum(["native", "openai-compatible"]),
}).strict();
export const knowledgeSettingsInputSchema = z.object({
  enabled: z.boolean(),
  settings: embeddingConfigurationSchema.nullable(),
}).strict().refine(value => !value.enabled || value.settings !== null);
export const knowledgeSettingsRecordSchema = z.object({
  enabled: z.boolean(), settings: embeddingConfigurationSchema.nullable(),
  revision: z.number().int().positive(), migrationInvalid: z.boolean(),
}).strict();
export type EmbeddingConfiguration = z.infer<typeof embeddingConfigurationSchema>;
export type KnowledgeSettingsInput = z.infer<typeof knowledgeSettingsInputSchema>;

export const knowledgeQuerySchema = z.object({
  id: id.optional(),
  query: z.string().max(120).optional(),
  type: z.enum(["decision", "principle", "finding", "design"]).optional(),
  status: z.enum(["active", "resolved", "superseded", "review_required"]).optional(),
  includeHistorical: z.boolean().optional(),
  tags: z.array(z.string().min(1).max(40)).max(8).optional(),
  workflowId: id.optional(), agentId: id.optional(),
  workflowRevision: revision.optional(), agentRevision: revision.optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
  limit: z.number().int().min(1).max(20).optional(),
}).strict();

export const knowledgeFailureSchema=executionFailureEvidenceSchema.extend({
 stage:z.enum(["repository","refresh","embedding_configuration","secret_check","embedding","index_write","query","vector_readiness"]),
}).strict();
export type KnowledgeFailure=z.infer<typeof knowledgeFailureSchema>;

export function knowledgeExecutionEvidence(failure:KnowledgeFailure):ExecutionFailureEvidence {
 const evidence:ExecutionFailureEvidence&{stage?:KnowledgeFailure["stage"]}={...failure};
 delete evidence.stage;
 return evidence;
}

export function classifyKnowledgeFailure(error:unknown,stage:KnowledgeFailure["stage"],fallback:KnowledgeFailure["cause"]):KnowledgeFailure{
 const observed=error instanceof Error&&"evidence" in error?error.evidence:
  error instanceof Error&&"executionEvidence" in error?error.executionEvidence:undefined;
 const evidence=executionFailureEvidenceSchema.safeParse(observed).data;
 const code=error instanceof Error?error.message:undefined;
 const postgres=recordedPostgresFailureCause(error);
 const cause=postgres??(code==="knowledge_index_head_changed"?"knowledge_index_head_changed":
  code==="embedding_response_invalid"||error instanceof z.ZodError?"response_schema_invalid":
  code==="embedding_connection_unavailable"?"embedding_connection_unavailable":fallback);
 return {...(evidence??{cause}),stage};
}

export const knowledgeIndexStatusSchema = z.object({
  revision: z.string().nullable(), indexedRevision: z.string().nullable(), lexical: z.literal("available"),
  semantic: z.enum(["pgvector_binaries_missing", "pgvector_disabled", "pgvector_inaccessible",
    "embedding_not_configured", "embedding_disabled", "embedding_unavailable", "index_incomplete", "ready"]),
  documents: z.number(), chunks: z.number(), embedded: z.number(), failed: z.number(), indexing: z.number(),
  retryAt: z.iso.datetime().nullable(), canMaintain: z.boolean().optional(),
  failure: knowledgeFailureSchema.optional(), lastIndexFailure: knowledgeFailureSchema.optional(),
  configuration: z.object({ connectionId: z.string(), model: z.string(), provider: z.string().optional(),
    dimensions: z.number(), batchSize: z.number(), protocol: z.string() }).nullable(),
});
export type KnowledgeIndexStatus = z.infer<typeof knowledgeIndexStatusSchema>;

export const KNOWLEDGE_CHUNK_VERSION = 1;
