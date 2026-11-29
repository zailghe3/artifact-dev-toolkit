"use client";

import { useEffect, useRef, useState } from "react";
import { reconcileResponseStreams, type ResponseStream, type ResponseStreamBatch } from "../adt-runtime/src/response-stream-contract";
import { conversationRequest } from "@/lib/conversation-client";
import type { RunStatus } from "@/lib/workflow-storage";
import { isTerminalTurn } from "@/lib/conversation-types";

export function WorkflowResponseStream({ runId, generation, status, onAdvanced, committed }: {
  runId: string; generation: number; status: RunStatus; onAdvanced?: () => void; committed?: string[];
}) {
  const presentation = useRef({ revision: 0, entries: {} as Record<string, ResponseStream> });
  const [{ revision, entries }, setPresentation] = useState({ revision: 0, entries: {} as Record<string, ResponseStream> });
  const [reachable, setReachable] = useState(true);
  const terminal = isTerminalTurn(status);

  useEffect(() => {
    if (status === "succeeded" || status === "queued") return;
    const controller = new AbortController();
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polling = false;
    const url = () => `/api/workflow-runs/${runId}/response-stream?after=${presentation.current.revision}`;
    function accept(batch: ResponseStreamBatch) {
      if (controller.signal.aborted) return;
      setReachable(true);
      const next = reconcileResponseStreams(presentation.current, batch, generation);
      if (next !== presentation.current) { presentation.current = next; setPresentation(next); }
    }
    async function poll() {
      timer = undefined;
      if (controller.signal.aborted || document.visibilityState === "hidden" || polling) return;
      polling = true;
      const received = await conversationRequest<ResponseStreamBatch>(url(), { signal: controller.signal }).then(batch => {
        accept(batch);
        return true;
      }, () => {
        if (!controller.signal.aborted) setReachable(false);
        return false;
      });
      polling = false;
      const hasText = Object.values(presentation.current.entries).some(entry => entry.text);
      if (!controller.signal.aborted && (!terminal || hasText || !received))
        timer = setTimeout(() => void poll(), terminal && received ? 60_000 : 900);
    }
    function connect() {
      if (terminal || typeof EventSource === "undefined" || document.visibilityState === "hidden") { void poll(); return; }
      source = new EventSource(url());
      source.onmessage = event => {
        try { accept(JSON.parse(event.data) as ResponseStreamBatch); }
        catch { fallback(); }
      };
      source.onerror = fallback;
    }
    function fallback() {
      if (controller.signal.aborted) return;
      source?.close();
      setReachable(false);
      void poll();
    }
    const visibility = () => {
      if (document.visibilityState === "hidden") { source?.close(); clearTimeout(timer); timer = undefined; }
      else if (!timer && !polling && (typeof EventSource === "undefined" || source?.readyState !== EventSource.OPEN)) connect();
    };
    connect();
    document.addEventListener("visibilitychange", visibility);
    return () => { controller.abort(); source?.close(); clearTimeout(timer); document.removeEventListener("visibilitychange", visibility); };
  }, [runId, generation, status, terminal]);

  useEffect(() => { if (revision) onAdvanced?.(); }, [revision, onAdvanced]);

  if (status === "succeeded" || status === "queued") return null;
  return Object.values(entries).filter(entry => entry.generation === generation && Boolean(entry.text) && !committed?.includes(entry.activationId) &&
    (entry.state === "provisional" || entry.state === "settled" || entry.state === "interrupted")).map(entry =>
    <section key={entry.activationId} aria-label="Provisional response" className="my-2 space-y-1 rounded-lg border border-border p-3">
      <h4 className="text-xs font-medium text-muted-foreground">{entry.state === "interrupted" || terminal || status === "cancelling"
        ? "Interrupted response" : !reachable ? "Response updates unavailable" : entry.state === "settled" ? "Awaiting committed output" : "Response in progress"}</h4>
      <p className="whitespace-pre-wrap wrap-anywhere">{entry.text}</p>
    </section>);
}
