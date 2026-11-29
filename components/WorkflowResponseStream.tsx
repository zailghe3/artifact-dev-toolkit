"use client";

import { useEffect, useRef, useState } from "react";
import { mergeResponseStreams, type ResponseStream, type ResponseStreamBatch } from "../adt-runtime/src/response-stream-contract";
import { conversationRequest } from "@/lib/conversation-client";
import type { RunStatus } from "@/lib/workflow-storage";
import { isTerminalTurn } from "@/lib/conversation-types";

export function WorkflowResponseStream({ runId, generation, status, onAdvanced, committed }: {
  runId: string; generation: number; status: RunStatus; onAdvanced?: () => void; committed?: string[];
}) {
  const [entries, setEntries] = useState<Record<string, ResponseStream>>({});
  const revision = useRef(0);
  const terminal = isTerminalTurn(status);

  useEffect(() => {
    if (status === "succeeded" || status === "queued") return;
    const controller = new AbortController();
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const url = () => `/api/workflow-runs/${runId}/response-stream?after=${revision.current}`;
    function accept(batch: ResponseStreamBatch) {
      if (controller.signal.aborted) return;
      revision.current = Math.max(revision.current, batch.revision);
      setEntries(previous => mergeResponseStreams(previous, batch.entries, generation));
    }
    async function poll() {
      if (controller.signal.aborted) return;
      if (document.visibilityState !== "hidden") await conversationRequest<ResponseStreamBatch>(url(), { signal: controller.signal })
        .then(accept, () => undefined);
      if (!terminal && !controller.signal.aborted) timer = setTimeout(() => void poll(), 900);
    }
    function connect() {
      if (terminal || typeof EventSource === "undefined" || document.visibilityState === "hidden") { void poll(); return; }
      source = new EventSource(url());
      source.onmessage = event => {
        try { accept(JSON.parse(event.data) as ResponseStreamBatch); }
        catch { /* Polling can recover the bounded snapshot. */ }
      };
      source.onerror = () => { source?.close(); void poll(); };
    }
    const visibility = () => {
      if (document.visibilityState === "hidden") source?.close();
      else if (!timer && (typeof EventSource === "undefined" || source?.readyState !== EventSource.OPEN)) connect();
    };
    connect();
    document.addEventListener("visibilitychange", visibility);
    return () => { controller.abort(); source?.close(); clearTimeout(timer); document.removeEventListener("visibilitychange", visibility); };
  }, [runId, generation, status, terminal]);

  useEffect(() => { if (Object.keys(entries).length) onAdvanced?.(); }, [entries, onAdvanced]);

  if (status === "succeeded") return null;
  return Object.values(entries).filter(entry => entry.generation === generation && Boolean(entry.text) && !committed?.includes(entry.activationId) &&
    (entry.state === "provisional" || entry.state === "settled" || entry.state === "interrupted")).map(entry =>
    <section key={entry.activationId} aria-label="Provisional response" className="my-2 space-y-1 rounded-lg border border-border p-3">
      <h4 className="text-xs font-medium text-muted-foreground">{entry.state === "interrupted" || terminal
        ? "Interrupted response" : entry.state === "settled" ? "Awaiting committed output" : "Response in progress"}</h4>
      <p className="whitespace-pre-wrap wrap-anywhere">{entry.text}</p>
    </section>);
}
