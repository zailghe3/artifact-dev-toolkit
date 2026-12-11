import { delegationRestrictionsSchema } from "./agent-team-contract.ts";
import { skillSelectionSchema } from "./skill-contract.ts";
import { z } from "zod";
import { openAIReasoningEfforts, openAIVerbosities } from "./openai-model-policy.ts";

export const executionOverrideFields = ["model", "reasoningEffort", "verbosity", "tools", "skills", "delegation"] as const;
export const executionOverrideEligibilitySchema = z.array(z.enum(executionOverrideFields)).max(executionOverrideFields.length)
  .refine(values => new Set(values).size === values.length);
export const responseVisibilitySchema = z.enum(["visible", "hidden"]);

const nodeId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
export const executionOverrideSchema = z.object({
  nodeId,
  model: z.string().trim().min(1).max(120).regex(/^[^\s\x00-\x1f\x7f]+$/u).optional(),
  reasoningEffort: z.enum(openAIReasoningEfforts).optional(),
  verbosity: z.enum(openAIVerbosities).optional(),
  skills: skillSelectionSchema.optional(),
  delegation: delegationRestrictionsSchema.optional(),
  tools: z.array(z.string().min(1).max(256)).max(130).refine(keys => new Set(keys).size === keys.length).optional(),
}).strict();

export const executionOverridesSchema = z.array(executionOverrideSchema).max(16)
  .refine(values => new Set(values.map(value => value.nodeId)).size === values.length);

export type ExecutionOverride = z.infer<typeof executionOverrideSchema>;
export type ExecutionOverrideField = typeof executionOverrideFields[number];
