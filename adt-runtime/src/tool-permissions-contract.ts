import { z } from "zod";

export const githubUserIdSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const githubLoginSchema = z.string().trim().regex(/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/);
export const toolPermission = z.enum(["approver", "operator", "policy_admin", "knowledge_maintainer", "permission_admin"]);
export type ToolPermission = z.infer<typeof toolPermission>;
export const toolPermissionEditSchema = z.object({
  role: toolPermission,
  granted: z.boolean(),
  subject: z.union([z.object({ login: githubLoginSchema }).strict(), z.object({ githubId: githubUserIdSchema }).strict()]),
}).strict();
export type ToolPermissionEdit = z.infer<typeof toolPermissionEditSchema>;
