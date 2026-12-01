"use client";

import { useEffect, useRef, useState } from "react";
import { reconcileResponseStreams, responseStreamBatchSchema, type ResponseStream, type ResponseStreamBatch } from "../adt-runtime/src/response-stream-contract";
import { apiErrorMessage, apiRequest } from "@/lib/api-request";
import type { RunStatus } from "@/lib/workflow-storage";
import { isTerminalTurn } from "@/lib/conversation-types";

export function WorkflowResponseStream({ runId, generation, status, onAdvanced, committed }: {
  runId: string; generation: number; status: RunStatus; onAdvanced?: () => void; committed?: string[];
}) {
  const presentation = useRef({ revision: 0, entries: {} as Record<string, ResponseStream> });
  const [{ revision, entries }, setPresentation] = useState({ revision: 0, entries: {} as Record<string, ResponseStream> });
  const [failure, setFailure] = useState("");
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
      setFailure("");
      const next = reconcileResponseStreams(presentation.current, batch, generation);
      if (next !== presentation.current) { presentation.current = next; setPresentation(next); }
    }
    async function poll() {
      timer = undefined;
      if (controller.signal.aborted || document.visibilityState === "hidden" || polling) return;
      polling = true;
      const received = await apiRequest(url(), { signal: controller.signal }, undefined, {
        schema: responseStreamBatchSchema, maxBytes: 8 * 1024 * 1024,
      }).then(batch => {
        accept(batch);
        return true;
      }, error => {
        if (!controller.signal.aborted) setFailure(apiErrorMessage(error, "Response updates are unavailable."));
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
        let value: unknown;
        try { value = JSON.parse(event.data); }
        catch { fallback("The response update contained invalid JSON."); return; }
        const parsed = responseStreamBatchSchema.safeParse(value);
        if (parsed.success) accept(parsed.data);
        else fallback("The response update did not match the expected format.");
      };
      source.onerror = () => fallback("The response update connection ended.");
    }
    function fallback(message: string) {
      if (controller.signal.aborted) return;
      source?.close();
      setFailure(message);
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
  const sections = Object.values(entries).filter(entry => entry.generation === generation && Boolean(entry.text) && !committed?.includes(entry.activationId) &&
    (entry.state === "provisional" || entry.state === "settled" || entry.state === "interrupted")).map(entry =>
    <section key={entry.activationId} aria-label="Provisional response" className="my-2 space-y-1 rounded-lg border border-border p-3">
      <h4 className="text-xs font-medium text-muted-foreground">{entry.state === "interrupted" || terminal || status === "cancelling"
        ? "Interrupted response" : failure ? "Response updates unavailable" : entry.state === "settled" ? "Awaiting committed output" : "Response in progress"}</h4>
      <p className="whitespace-pre-wrap wrap-anywhere">{entry.text}</p>
    </section>);
  return <>{sections}{failure && (!terminal || sections.length>0) && <p role="status" className="text-xs text-muted-foreground">{failure}</p>}</>;
}
