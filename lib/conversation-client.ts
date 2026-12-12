import { ollamaBridgeHeaders } from "./ollama-browser-client.ts";
import { apiRequest } from "./api-request.ts";
export { ApiRequestError as ConversationRequestError } from "./api-request.ts";
import { conversationIdSchema, type ConversationTarget } from "../adt-runtime/src/conversation-contract.ts";
import { z } from "zod";

export type ConversationView = "/conversations" | "/advisor";

export function conversationHref(view: ConversationView, id?: string, target?: ConversationTarget, focus?: { turnId?: string; sectionId?: string }) {
  const query = new URLSearchParams();
  if (id) query.set("conversation", id);
  if (target) query.set(target.kind, target.id);
  if (focus?.turnId) {
    query.set("turn", focus.turnId);
    if (focus.sectionId) query.set("section", focus.sectionId);
  }
  return query.size ? `${view}?${query}` : view;
}

export function conversationRequest<T>(url: string, init?: RequestInit): Promise<T> {
  return apiRequest<T>(url, init);
}

const launchSchema = z.object({ conversationId: conversationIdSchema, turnId: conversationIdSchema,
  runId: z.string().min(1).max(128), replay: z.boolean() }).strict();

export async function submitConversationTurn(submission: { conversationId: string; turnId: string }, fetcher?: typeof fetch, view: ConversationView = "/conversations") {
  const schema = launchSchema.refine(result => result.conversationId === submission.conversationId && result.turnId === submission.turnId);
  return apiRequest(view === "/advisor" ? "/api/conversations?view=advisor" : "/api/conversations", { ...jsonTurnRequest(submission), headers: { ...jsonTurnRequest(submission).headers, ...ollamaBridgeHeaders() } }, fetcher, { maxBytes: 4096, schema });
}

export const jsonTurnRequest = (body: unknown, method = "POST") =>
  ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
