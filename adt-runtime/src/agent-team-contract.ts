import { z } from "zod";

const agentId = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const agentIds = z.array(agentId).max(8).refine(ids => new Set(ids).size === ids.length);
const maxDepth = z.number().int().min(0).max(3);
const maxDelegations = z.number().int().min(0).max(12);
const maxPerAgent = z.number().int().min(0).max(4);

export const agentTeamSchema = z.object({
  members: agentIds.min(1),
  maxDepth: maxDepth.default(2),
  maxDelegations: maxDelegations.default(4),
  maxPerAgent: maxPerAgent.default(2),
}).strict();

export const delegationRestrictionsSchema = z.object({
  allowlist: agentIds.optional(),
  maxDepth: maxDepth.optional(),
  maxDelegations: maxDelegations.optional(),
  maxPerAgent: maxPerAgent.optional(),
}).strict();

export const DELEGATION_TOOL = "adt_delegate";
export const PLAN_TOOL = "adt_report_plan";
export const TEAM_EXECUTION_VERSION = 1;
export const MAX_TEAM_DEPENDENCIES = 24;
export const MAX_TEAM_INVOCATIONS_PER_RUN = 24;
export const MAX_PLAN_REVISIONS = 24;
export const DELEGATED_STEP_PREFIX = "~delegate-";
export const delegatedStep = (id: string) => id.startsWith(DELEGATED_STEP_PREFIX);
export const teamTool = (key: string) => key === DELEGATION_TOOL || key === PLAN_TOOL;

export const delegationProposalSchema = z.object({
  agentId,
  objective: z.string().trim().min(1).max(2000),
  context: z.string().max(12000).optional(),
  files: z.array(z.object({id: z.string().uuid(), versionId: z.string().uuid()}).strict()).max(8).optional(),
}).strict().refine(value => new Set(value.files?.map(file => file.versionId)).size === (value.files?.length ?? 0));

export const planItemSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]+$/).max(64),
  title: z.string().trim().min(1).max(300),
  status: z.enum(["pending", "in_progress", "completed", "blocked", "failed"]),
}).strict();

export const agentPlanSchema = z.object({
  items: z.array(planItemSchema).min(1).max(16),
}).strict().refine(value => new Set(value.items.map(item => item.id)).size === value.items.length);

export type AgentPlan = z.infer<typeof agentPlanSchema>;
export type DelegationProposal = z.infer<typeof delegationProposalSchema>;
