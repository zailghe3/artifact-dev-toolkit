import { z } from "zod";

const id = z.uuid().transform(value => value.toLowerCase());
const slug = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const revision = z.string().regex(/^[0-9a-f]{40,64}$/i);
const content = (limit: number) => z.string().max(limit).refine(value => !/[\uD800-\uDFFF\0]/u.test(value) &&
  new TextEncoder().encode(value).length <= limit);
const quote = content(4096).refine(value => Boolean(value.trim())).optional();
export const referencePartSchema = z.enum(["assistant", "display", "question", "explanation", "reviewed", "answer",
  "decision-title", "decision-description", "decision-value", "guidance", "outcome", "form-fields",
  "form-field-label", "form-field-description", "form-answer"]);
export const gitReferenceSchema = z.object({
  kind: z.enum(["agent", "workflow", "artifact", "knowledge"]),
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,199}$/).refine(value => !value.includes("..")),
  revision: revision.optional(),
}).strict().refine(value => value.kind === "artifact" || slug.safeParse(value.id).success);
export const conversationReferenceSchema = z.discriminatedUnion("kind", [
  gitReferenceSchema,
  z.object({ kind: z.literal("conversation"), id }).strict(),
  z.object({ kind: z.literal("turn"), conversationId: id, turnId: id }).strict(),
  z.object({ kind: z.literal("section"), conversationId: id, turnId: id, sectionId: z.string().min(1).max(256),
    part: referencePartSchema, itemId: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(64).optional(), revision: revision.optional(), quote }).strict()
    .refine(({ part, itemId }) => itemId === undefined
      ? !["form-field-label", "form-field-description", "form-answer"].includes(part)
      : ["decision-title", "decision-description", "decision-value", "form-field-label", "form-field-description", "form-answer"].includes(part)),
  z.object({ kind: z.literal("writing"), id: z.string().regex(/^[0-9a-f]{64}$/),
    revision: z.number().int().positive().max(2_147_483_646), quote }).strict(),
]);
export const MAX_CONVERSATION_REFERENCES = 8;
export const conversationReferencesSchema = z.array(conversationReferenceSchema).max(MAX_CONVERSATION_REFERENCES);
export const historicalGitReferencesSchema = z.array(gitReferenceSchema).max(MAX_CONVERSATION_REFERENCES);
export const resolvedGitReferencesSchema = z.array(z.object({
  reference: gitReferenceSchema,
  revision,
  label: content(160),
  text: content(16_384),
  shortened: z.boolean(),
}).strict()).max(MAX_CONVERSATION_REFERENCES);
export const referenceKinds = ["agent", "workflow", "artifact", "knowledge", "conversation", "turn", "section", "writing"] as const;

export type ConversationReference = z.infer<typeof conversationReferenceSchema>;
export type GitReference = z.infer<typeof gitReferenceSchema>;
export type ReferencePart = z.infer<typeof referencePartSchema>;
export type ReferenceOption = { reference: ConversationReference; label: string; excerpt?: string };
export type ResolvedReference = ReferenceOption & { revision: string; text: string; shortened: boolean; sourceTurnId?: string };
export type GitReferences = z.infer<typeof resolvedGitReferencesSchema>;
