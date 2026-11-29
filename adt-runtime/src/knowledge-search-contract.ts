import { z } from "zod";

const id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const revision = z.string().min(1).max(128);

export const knowledgeQuerySchema = z.object({
  id: id.optional(),
  query: z.string().max(120).optional(),
  type: z.enum(["decision", "principle", "finding", "design"]).optional(),
  status: z.enum(["active", "resolved", "superseded"]).optional(),
  tags: z.array(z.string().min(1).max(40)).max(8).optional(),
  workflowId: id.optional(), agentId: id.optional(),
  workflowRevision: revision.optional(), agentRevision: revision.optional(),
  offset: z.number().int().min(0).max(10_000).optional(),
  limit: z.number().int().min(1).max(20).optional(),
}).strict();

export const KNOWLEDGE_CHUNK_VERSION = 1;
