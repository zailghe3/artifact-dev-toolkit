"use client";

import { useEffect, useRef, useState } from "react";
import { reconcileResponseStreams, responseStreamBatchSchema, type ResponseStream, type ResponseStreamBatch } from "../adt-runtime/src/response-stream-contract";
import { apiErrorMessage, apiRequest } from "@/lib/api-request";
import type { RunStatus } from "@/lib/workflow-storage";
import { isTerminalTurn } from "@/lib/conversation-types";

type StreamProps = { runId: string; generation: number; status: RunStatus; onAdvanced?: () => void; committed?: string[] };
const emptyResponse = { revision: 0, entries: {} as Record<string, ResponseStream> };
type StreamPresentation = { runId: string; generation: number; response: typeof emptyResponse; failure: string };

export function WorkflowResponseStream(props: StreamProps) {
  return useWorkflowProvisionalResponse(props);
}

export function useWorkflowProvisionalResponse({ runId, generation, status, onAdvanced, committed }: StreamProps) {
  const cursor = useRef<StreamPresentation>(undefined);
  const [presentation, setPresentation] = useState<StreamPresentation>();
  const terminal = isTerminalTurn(status);

  useEffect(() => {
    if (status === "succeeded" || status === "queued") return;
    const controller = new AbortController();
    const previous = cursor.current;
    const stream = previous?.runId === runId && previous.generation === generation
      ? previous : { runId, generation, response: emptyResponse, failure: "" };
    cursor.current = stream;
    let source: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let polling = false;
    const url = () => `/api/workflow-runs/${runId}/response-stream?after=${stream.response.revision}`;
    function accept(batch: ResponseStreamBatch) {
      if (controller.signal.aborted) return;
      const next = reconcileResponseStreams(stream.response, batch, generation);
      if (next !== stream.response || stream.failure) {
        stream.response = next;
        publish("");
      }
    }
    function publish(failure: string) {
      stream.failure = failure;
      setPresentation({ ...stream });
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
        if (!controller.signal.aborted) publish(apiErrorMessage(error, "Response updates are unavailable."));
        return false;
      });
      polling = false;
      const hasText = Object.values(stream.response.entries).some(entry => entry.text);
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
      publish(message);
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

  const current = presentation?.runId === runId && presentation.generation === generation ? presentation : undefined;
  const { revision, entries } = current?.response ?? emptyResponse;
  const failure = current?.failure;
  useEffect(() => { if (revision) onAdvanced?.(); }, [revision, onAdvanced]);

  if (status === "succeeded" || status === "queued") return null;
  const sections = Object.values(entries).filter(entry => entry.generation === generation && Boolean(entry.text) && !committed?.includes(entry.activationId) &&
    (entry.state === "provisional" || entry.state === "settled" || entry.state === "interrupted")).map(entry =>
    <section key={entry.activationId} aria-label="Provisional response" className="my-2 space-y-1 rounded-lg border border-border p-3">
      <h4 className="text-xs font-medium text-muted-foreground">{entry.state === "interrupted" || terminal || status === "cancelling"
        ? "Interrupted response" : failure ? "Response updates unavailable" : entry.state === "settled" ? "Awaiting committed output" : "Response in progress"}</h4>
      <p className="whitespace-pre-wrap wrap-anywhere">{entry.text}</p>
    </section>);
  const showFailure = failure && (!terminal || sections.length > 0);
  if (!sections.length && !showFailure) return null;
  return <>{sections}{showFailure && <p role="status" className="text-xs text-muted-foreground">{failure}</p>}</>;
}
