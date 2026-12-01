"use client";

import { useCallback, useEffect, useState } from "react";
import { knowledgeIndexStatusSchema, type KnowledgeIndexStatus } from "../adt-runtime/src/knowledge-search-contract";
import {failureCauseLabel} from "@/lib/failure-cause-label";
import {apiRequest,apiErrorMessage,ApiRequestError} from "@/lib/api-request";
import { buttonStyles } from "@/components/Ui";

const guidance: Record<KnowledgeIndexStatus["semantic"], { title: string; detail: string }> = {
  pgvector_binaries_missing: { title: "Semantic search is optional and pgvector is missing",
    detail: "Upgrade to a compatible pgvector-enabled PostgreSQL image to enable semantic search and improve retrieval relevance." },
  pgvector_disabled: { title: "pgvector is available and needs activation",
    detail: "Ask a database administrator to enable pgvector in the ADT database. Runtime uses its existing limited database role." },
  pgvector_inaccessible: { title: "Runtime cannot use the installed pgvector extension",
    detail: "Ask a database administrator to check the public schema, the Runtime role’s access and the installed extension version." },
  embedding_not_configured: { title: "Configure an embedding Connection and model",
    detail: "Set the Runtime embedding Connection, model and vector dimensions, then refresh the index." },
  embedding_unavailable: { title: "Embedding provider is unavailable or incompatible",
    detail: "Check the Connection, model and vector dimensions. Retry timed-out or failed chunks with Refresh index." },
  index_incomplete: { title: "Semantic indexing is incomplete",
    detail: "Each refresh processes a bounded batch. Run Refresh index again to continue from completed chunks." },
  ready: { title: "Semantic search ready", detail: "Search can combine lexical matches with embeddings for the indexed Git revision." },
};

async function readIndexStatus(action?: "refresh" | "rebuild", signal?: AbortSignal): Promise<
  { status: KnowledgeIndexStatus } | { error: string; forbidden?: boolean }
> {
  const unavailable = "Knowledge index status is unavailable.";
  try {
    const status=await apiRequest("/api/advisor/knowledge/index",{
      signal,...(action?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action})}:{}),
    },undefined,{maxBytes:16_384,schema:knowledgeIndexStatusSchema});
    return {status};
  }catch(error){
    return {error:apiErrorMessage(error,unavailable),forbidden:error instanceof ApiRequestError&&error.status===403};
  }
}

export function KnowledgeIndexStatusPanel() {
  const [status, setStatus] = useState<KnowledgeIndexStatus>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const show = useCallback((result: Awaited<ReturnType<typeof readIndexStatus>>) => {
    if ("status" in result) setStatus(result.status);
    else {
      if (result.forbidden) setStatus(previous => previous && { ...previous, canMaintain: false });
      setError(result.error);
    }
    setPending(false);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void readIndexStatus(undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) show(result);
    });
    return () => controller.abort();
  }, [show]);

  function requestStatus(action?: "refresh" | "rebuild") {
    setPending(true);
    setError("");
    void readIndexStatus(action).then(show);
  }

  const message = status && guidance[status.semantic];
  const remaining = status ? Math.max(0, status.chunks - status.embedded - status.failed - status.indexing) : 0;
  return <section id="knowledge-index" aria-label="Knowledge retrieval readiness" className="grid gap-3 rounded-md border border-border p-4" aria-busy={pending}>
    <h2 className="text-lg font-semibold">Knowledge retrieval readiness</h2>
    {pending && <p role="status">Checking knowledge index…</p>}
    {error && <p role="alert">{error}</p>}
    {status && message && <>
      <div role="status" className={`rounded-md border p-3 ${status.semantic === "ready" ? "border-border" : "border-amber-600"}`}>
        <p className="font-semibold">{message.title}</p>
        <p>{message.detail}</p>
        <p>PostgreSQL is operational. Ordinary ADT functionality and lexical knowledge search are available.</p>
        {status.semantic === "pgvector_disabled" && <code className="block break-words">CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;</code>}
        <a href="https://github.com/zailghe3/artifact-dev-toolkit/blob/main/docs/runtime-postgresql.md#enable-semantic-knowledge-search" className="underline" target="_blank" rel="noreferrer">PostgreSQL deployment guidance</a>
      </div>
      <p>{status.documents} documents · {status.chunks} chunks · {status.embedded} embedded · {status.failed} failed · {status.indexing} processing · {remaining} pending</p>
      {status.retryAt && <p>Next eligible retry <time dateTime={status.retryAt}>{new Date(status.retryAt).toLocaleString()}</time></p>}
      <p>{status.configuration ? `Embedding Connection ${status.configuration.connectionId} · ${status.configuration.model} · ${status.configuration.dimensions} dimensions · batches of ${status.configuration.batchSize}${status.configuration.provider ? ` · ${status.configuration.provider}` : ""}` : "No usable embedding configuration reported."}</p>
      {status.indexedRevision && <p className="break-all text-sm">Indexed Git revision {status.indexedRevision}</p>}
      {status.revision !== status.indexedRevision && <p>{status.revision ? "The index is behind the current Git revision." : "The current Git revision could not be checked."}</p>}
    </>}
    {status?.failure&&<p>{failureCauseLabel(status.failure.cause)}
      {status.failure.upstreamStatus!==undefined&&` (HTTP ${status.failure.upstreamStatus})`}.</p>}
    {status?.lastIndexFailure&&!status.failure&&<p>Last indexing failure · {failureCauseLabel(status.lastIndexFailure.cause)}</p>}
    <div className="flex flex-wrap gap-2">
      <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => requestStatus()}>Check readiness</button>
      {status?.canMaintain && <>
        <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => { setConfirmRebuild(false); requestStatus("refresh"); }}>Refresh index</button>
        <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => setConfirmRebuild(!confirmRebuild)}>Rebuild index</button>
      </>}
    </div>
    {status?.canMaintain && confirmRebuild && <div className="flex flex-wrap items-center gap-2">
      <p>Rebuilding replaces cached embeddings. Lexical search stays available while the index is rebuilt.</p>
      <button type="button" className={buttonStyles.primary} disabled={pending} onClick={() => { setConfirmRebuild(false); requestStatus("rebuild"); }}>Confirm rebuild</button>
    </div>}
  </section>;
}
