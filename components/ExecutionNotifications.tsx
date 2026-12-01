"use client";

import { Bell } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { notificationPageSchema, type ExecutionNotification, type NotificationPage, type NotificationUpdate } from "../adt-runtime/src/execution-notification-contract";
import { conversationHref, jsonTurnRequest } from "@/lib/conversation-client";
import { apiErrorMessage, apiRequest, readApiResponse } from "@/lib/api-request";
import { LocalizedTime } from "./LocalizedTime";
import { buttonStyles } from "./Ui";

const messages: Record<ExecutionNotification["kind"], string> = {
  succeeded: "Run completed", failed: "Run failed", cancelled: "Run cancelled", rejected: "Run rejected",
  "human-review": "Workflow needs a response", "tool-review": "Sensitive tool review requested",
};
const endpoint = "/api/notifications";
const receipt = { schema: notificationPageSchema, maxBytes: 131_072 };

export function ExecutionNotifications() {
  const [page, setPage] = useState<NotificationPage>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const version = useRef<string>(undefined);
  const refresh = useCallback((signal?: AbortSignal) => {
    void (async () => {
      const response = await fetch(endpoint, { cache: "no-store", signal,
        headers: version.current ? { "if-none-match": version.current } : undefined });
      if (response.status === 304) return;
      const data = await readApiResponse(response, receipt);
      if (signal?.aborted) return;
      version.current = response.headers.get("etag") ?? undefined;
      setPage(current => current && current.items.length > data.items.length ?
        { ...data, items: [...data.items, ...current.items.filter(item => item.id < (data.items.at(-1)?.id ?? 0))], before: current.before } : data);
      setError("");
    })().catch(failure => { if (!signal?.aborted) setError(apiErrorMessage(failure, "Notifications could not be loaded.")); });
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    refresh(controller.signal);
    const timer = setInterval(() => { if (document.visibilityState === "visible") refresh(controller.signal); }, 12_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [refresh]);

  async function update(input: NotificationUpdate) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      setPage(await apiRequest(endpoint, jsonTurnRequest(input, "PATCH"), undefined, receipt));
      version.current = undefined;
    }
    catch (failure) { setError(apiErrorMessage(failure, "Notification state could not be saved.")); }
    finally { setBusy(false); }
  }

  async function more() {
    if (!page?.before || busy) return;
    setBusy(true);
    try {
      const next = await apiRequest(`${endpoint}?before=${page.before}`, undefined, undefined, receipt);
      setPage(current => current ? { ...next, items: [...current.items, ...next.items.filter(item => !current.items.some(old => old.id === item.id))] } : next);
    } catch (failure) { setError(apiErrorMessage(failure, "Older notifications could not be loaded.")); }
    finally { setBusy(false); }
  }

  return <details className="relative ml-auto" onToggle={event => { if (event.currentTarget.open) refresh(); }}>
    <summary aria-label={`Notifications${page?.unread ? `, ${page.unread} unread` : ""}`}
      className="flex min-h-10 cursor-pointer list-none items-center gap-1 rounded-md px-2 hover:bg-muted focus-visible:outline-ring">
      <Bell className="size-5" aria-hidden="true" />
      {!!page?.unread && <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground">{page.unread > 999 ? "999+" : page.unread}</span>}
    </summary>
    <section aria-label="Execution notifications" className="absolute inset-e-0 top-full z-40 w-[min(calc(100vw-2rem),24rem)] rounded-lg border border-border bg-background p-3 shadow-lg">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h2 className="font-semibold">Notifications</h2>
        <button type="button" className={buttonStyles.subtle} disabled={busy || !page?.unread}
          onClick={() => void update({ action: "mark-all" })}>Mark all as read</button>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!error && !page && <p className="text-sm text-muted-foreground">Loading notifications…</p>}
      {page && !page.items.length && <p className="text-sm text-muted-foreground">You have no notifications.</p>}
      <ul className="max-h-[65dvh] space-y-1 overflow-auto">
        {page?.items.map(item => {
          const href = item.conversationId && item.turnId ? conversationHref(item.advisor ? "/advisor" : "/conversations",
            item.conversationId, undefined, { turnId: item.turnId, sectionId: item.sectionId ?? undefined }) : `/workflows/runs/${item.runId}`;
          return <li key={item.id} className={`flex items-start justify-between gap-1 rounded-md p-2 ${item.read ? "" : "bg-muted"}`}>
            <Link href={href} className="min-w-0 text-sm underline-offset-2 hover:underline"
              onNavigate={() => { if (!item.read) void update({ action: "mark", id: item.id, read: true }); }}>
              <span className="font-medium">{messages[item.kind]}</span>
              {item.resolved && <span className="ml-1 text-xs text-muted-foreground">Resolved</span>}
              <span className="block text-xs text-muted-foreground"><LocalizedTime value={item.createdAt} /></span>
            </Link>
            <button type="button" className={buttonStyles.subtle} disabled={busy}
              onClick={() => void update({ action: "mark", id: item.id, read: !item.read })}>{item.read ? "Mark unread" : "Mark read"}</button>
          </li>;
        })}
      </ul>
      {page?.before && <button type="button" className={buttonStyles.subtle} disabled={busy} onClick={() => void more()}>Older notifications</button>}
    </section>
  </details>;
}
