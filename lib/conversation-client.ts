import { apiRequest } from "./api-request.ts";
export { ApiRequestError as ConversationRequestError } from "./api-request.ts";
import type { ConversationTarget } from "../adt-runtime/src/conversation-contract.ts";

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

export const jsonTurnRequest = (body: unknown, method = "POST") =>
  ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
