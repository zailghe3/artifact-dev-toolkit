import { fileId, fileSelections, MAX_TURN_FILES } from "./file-contract.ts";
import { conversationReferencesSchema, MAX_CONVERSATION_REFERENCES } from "./conversation-reference-contract.ts";
import { z } from "zod";
import { executionOverridesSchema } from "./conversation-execution-contract.ts";

const validText = (value: string) => !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
const definitionId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const unique = (values: (string | number)[]) => new Set(values).size === values.length;
export const ADVISOR_WORKFLOW_ID = "advisor";
export const MAX_CONVERSATION_INPUT_BYTES = 65_536;
export const MAX_EXACT_TURNS = 8;
export const conversationIdSchema = z.uuid().transform(value => value.toLowerCase());
export const conversationTitleSchema = z.string().trim().min(1).max(120).refine(validText);
export const conversationTargetSchema = z.object({ kind: z.enum(["agent", "workflow"]), id: definitionId }).strict();
export const conversationHeadSchema = z.object({ id: conversationIdSchema, generation: z.number().int().positive() }).strict();
export const conversationForkSchema = z.object({
  sourceId: conversationIdSchema,
  point: conversationHeadSchema,
  mode: z.enum(["branch", "edit", "regenerate"]),
}).strict();
export const conversationPreferencesSchema = z.object({
  pinned: z.boolean(), archived: z.boolean(), settings: executionOverridesSchema.optional(),
  category: z.string().trim().min(1).max(48).refine(validText).nullable(),
}).strict();
export const conversationFiltersSchema = z.object({
  state: z.enum(["current", "archived", "pinned"]).optional(),
  status: z.enum(["active", "waiting", "finished"]).optional(),
  category: z.string().trim().min(1).max(48).refine(validText).optional(),
}).strict();
export const conversationSubmissionSchema = z.object({
  conversationId: conversationIdSchema,
  turnId: conversationIdSchema,
  after: conversationHeadSchema.nullable(),
  target: conversationTargetSchema,
  message: z.string().max(MAX_CONVERSATION_INPUT_BYTES).refine(value =>
    validText(value) && new TextEncoder().encode(value).length <= MAX_CONVERSATION_INPUT_BYTES),
  exactTurnIds: z.array(conversationIdSchema).max(MAX_EXACT_TURNS).default([]),
  settings: executionOverridesSchema.optional(),
  references: conversationReferencesSchema.optional(),
  files: fileSelections.optional(),
  fileContextAcknowledged: z.literal(true).optional(),
  fork: z.discriminatedUnion("mode", [
    conversationForkSchema.extend({ mode: z.literal("regenerate") }),
    conversationForkSchema.extend({ mode: z.literal("edit"),
      removeFiles: z.array(fileId).max(MAX_TURN_FILES).refine(unique).optional(),
      removeReferences: z.array(z.number().int().min(0).max(MAX_CONVERSATION_REFERENCES - 1)).max(MAX_CONVERSATION_REFERENCES).refine(unique).optional(),
      removeExactTurns: z.array(conversationIdSchema).max(MAX_EXACT_TURNS).refine(unique).optional(),
    }),
  ]).optional(),
}).strict().refine(value => (value.message.trim() || value.files?.length || value.fork) && unique(value.exactTurnIds) && (value.fork?.mode !== "regenerate" ||
  (!value.exactTurnIds.length && !value.references?.length && !value.files?.length)));
export const conversationCursorSchema = z.object({ updatedAt: z.iso.datetime(), id: conversationIdSchema, pinned: z.boolean().optional() }).strict();
export const workflowActionIdSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const knowledgeProposalBlockConfigSchema = z.object({ label: z.string().trim().min(1).max(120).optional() }).strict();
export const executionPolicySchema = z.literal("read-only");
export const workflowExecutionPolicySchema = z.enum(["standard", "read-only"]);

export type ConversationTarget = z.infer<typeof conversationTargetSchema>;
export type ConversationHead = z.infer<typeof conversationHeadSchema>;
export type ConversationSubmission = z.infer<typeof conversationSubmissionSchema>;
export type ConversationCursor = z.infer<typeof conversationCursorSchema>;
export type ConversationFork = z.infer<typeof conversationForkSchema>;
export type ConversationPreferences = z.infer<typeof conversationPreferencesSchema>;
export type ConversationFilters = z.infer<typeof conversationFiltersSchema>;
export type ExecutionPolicy = z.infer<typeof executionPolicySchema>;
export const CONVERSATION_RUN_KEY_PREFIX = "conversation:";
export const conversationRunKey = (submission: ConversationSubmission) =>
  `${CONVERSATION_RUN_KEY_PREFIX}${submission.conversationId}:${submission.turnId}`;
