import { z } from "zod";

export const notificationCursorSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const notificationUpdateSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("mark-all") }).strict(),
  z.object({ action: z.literal("mark"), id: notificationCursorSchema, read: z.boolean() }).strict(),
]);
export type NotificationUpdate = z.infer<typeof notificationUpdateSchema>;
export type ExecutionNotification = {
  id: number; kind: "succeeded" | "failed" | "cancelled" | "rejected" | "human-review" | "tool-review";
  runId: string; generation: number; createdAt: string; read: boolean; resolved: boolean;
  conversationId?: string | null; turnId?: string | null; sectionId?: string | null; advisor?: boolean;
};
export type NotificationPage = { items: ExecutionNotification[]; unread: number; before: number | null };

const identity = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const notificationPageSchema = z.strictObject({
  items: z.array(z.strictObject({
    id: notificationCursorSchema, kind: z.enum(["succeeded", "failed", "cancelled", "rejected", "human-review", "tool-review"]),
    runId: identity, generation: z.int().positive(), createdAt: z.string().min(1).max(64),
    read: z.boolean(), resolved: z.boolean(), conversationId: identity.nullish(), turnId: identity.nullish(),
    sectionId: identity.nullish(), advisor: z.boolean().optional(),
  })).max(100),
  unread: z.int().min(0), before: notificationCursorSchema.nullable(),
});
