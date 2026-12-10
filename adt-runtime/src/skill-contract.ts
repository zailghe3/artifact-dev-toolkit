import { z } from "zod";

export const SKILL_TOOL = "adt_skill";
export const SKILL_GRANT_LIMIT = 12;
export const skillIdSchema = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const skillRevisionSchema = z.string().regex(/^[0-9a-f]{40}$/);
export const skillIdsSchema = z.array(skillIdSchema).max(SKILL_GRANT_LIMIT)
  .refine(ids => new Set(ids).size === ids.length);
export const skillGrantSchema = z.object({
  id: skillIdSchema, revision: skillRevisionSchema, mandatory: z.literal(true).optional(),
}).strict();
export const skillGrantsSchema = z.array(skillGrantSchema).max(SKILL_GRANT_LIMIT)
  .refine(grants => new Set(grants.map(grant => grant.id)).size === grants.length);
export const skillRestrictionsSchema = z.object({ allowlist: skillIdsSchema.optional() }).strict();
export const frozenSkillSchema = skillGrantSchema.extend({
  commit: skillRevisionSchema,
  description: z.string().min(1).max(1024),
}).strict();
export const frozenSkillsSchema = z.record(skillIdSchema.or(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80)),
  z.array(frozenSkillSchema).max(SKILL_GRANT_LIMIT));
export type SkillGrant = z.infer<typeof skillGrantSchema>;
export type FrozenSkill = z.infer<typeof frozenSkillSchema>;
export type SkillUsage = { id: string; revision: string; mode: "mandatory" | "selected" | "autonomous" };

export const SKILL_EXECUTION_VERSION = 1;
const selectedSkillsSchema = z.array(skillGrantSchema.pick({ id: true, revision: true })).max(SKILL_GRANT_LIMIT)
  .refine(skills => new Set(skills.map(skill => skill.id)).size === skills.length);
export const skillSelectionSchema = z.object({ selected: selectedSkillsSchema, allowlist: skillIdsSchema.optional() }).strict();
const nodeId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
export const nodeSkillSelectionSchema = z.object({ nodeId, skills: skillSelectionSchema }).strict();
export const nodeSkillSelectionsSchema = z.array(nodeSkillSelectionSchema).max(16)
  .refine(values => new Set(values.map(value => value.nodeId)).size === values.length);
export const skillSnapshotSchema = z.object({ version: z.literal(SKILL_EXECUTION_VERSION),
  catalogues: frozenSkillsSchema, selections: nodeSkillSelectionsSchema }).strict();
export type SkillSelection = z.infer<typeof skillSelectionSchema>;
export type NodeSkillSelection = z.infer<typeof nodeSkillSelectionSchema>;
export type SkillSnapshot = z.infer<typeof skillSnapshotSchema>;
