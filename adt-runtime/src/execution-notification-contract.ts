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
  conversationId?: string; turnId?: string; sectionId?: string; advisor?: boolean;
};
export type NotificationPage = { items: ExecutionNotification[]; unread: number; before: number | null };
