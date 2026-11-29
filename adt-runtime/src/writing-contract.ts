import { z } from "zod";
import { conversationIdSchema, conversationTargetSchema, workflowActionIdSchema } from "./conversation-contract.ts";

export const writingIdSchema = workflowActionIdSchema;
export const writingRevisionSchema = z.number().int().positive().max(2_147_483_646);
const content = (max: number) => z.string().max(max).refine(value => !/[\uD800-\uDFFF\0]/u.test(value) &&
  new TextEncoder().encode(value).length <= max);
export const writingTextSchema = content(262_144);
export const writingTitleSchema = content(160).refine(value => Boolean(value.trim()));
export const writingSelectionSchema = z.object({
  start: z.number().int().nonnegative().max(262_144), end: z.number().int().positive().max(262_144),
  text: content(16_384).refine(value => value.length > 0),
}).strict().refine(value => value.start < value.end && value.end - value.start === value.text.length);
export const writingChangeSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), baseRevision: writingRevisionSchema, title: writingTitleSchema, content: writingTextSchema }).strict(),
  z.object({ action: z.literal("restore"), baseRevision: writingRevisionSchema, revision: writingRevisionSchema }).strict(),
  z.object({ action: z.literal("accept"), baseRevision: writingRevisionSchema, requestId: conversationIdSchema }).strict(),
]);
export const writingProposalSchema = z.object({
  requestId: conversationIdSchema, revision: writingRevisionSchema, selection: writingSelectionSchema.optional(),
  instructions: content(8192).refine(value => Boolean(value.trim())), target: conversationTargetSchema.optional(),
}).strict();
export type WritingChange = z.infer<typeof writingChangeSchema>;
export type WritingProposal = z.infer<typeof writingProposalSchema>;

export type WritingRevision = {
  revision: number; title: string; content: string; source: "generated" | "edit" | "restore" | "assisted"; createdAt: string;
};
export type WritingBlock = {
  id: string; runId: string; conversationId?: string; target: z.infer<typeof conversationTargetSchema>;
  format: "markdown" | "plain"; documentType?: string; head: WritingRevision; selected?: WritingRevision;
  history: Array<Omit<WritingRevision, "content">>; earlier?: number;
  proposals: Array<{ requestId: string; runId: string; baseRevision: number; status: string;
    acceptedRevision?: number; proposedContent?: string }>;
};

export const writingRunKey = (blockId: string, requestId: string) => `writing:${blockId}:${requestId}`;
