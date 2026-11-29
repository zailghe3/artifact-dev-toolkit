"use client";

import { useCallback, useEffect, useState } from "react";
import type { KnowledgeIndexStatus } from "../adt-runtime/src/knowledge-search-contract";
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

export function KnowledgeIndexStatusPanel() {
  const [status, setStatus] = useState<KnowledgeIndexStatus>();
  const [pending, setPending] = useState(true);
  const [error, setError] = useState("");
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const load = useCallback(async (action?: "refresh" | "rebuild", signal?: AbortSignal) => {
    setPending(true);
    setError("");
    try {
      const response = await fetch("/api/advisor/knowledge/index", {
        cache: "no-store", signal, ...(action ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) } : {}),
      });
      if (!response.ok) {
        if (response.status === 403) setStatus(previous => previous && { ...previous, canMaintain: false });
        const failure = await response.json().catch(() => undefined) as { error?: string } | undefined;
        throw new Error(failure?.error);
      }
      setStatus(await response.json());
    } catch (failure) {
      if (!signal?.aborted) setError(failure instanceof Error && failure.message ? failure.message : "Knowledge index status is unavailable.");
    } finally {
      if (!signal?.aborted) setPending(false);
    }
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void load(undefined, controller.signal);
    return () => controller.abort();
  }, [load]);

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
    <div className="flex flex-wrap gap-2">
      <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => void load()}>Check readiness</button>
      {status?.canMaintain && <>
        <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => { setConfirmRebuild(false); void load("refresh"); }}>Refresh index</button>
        <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => setConfirmRebuild(!confirmRebuild)}>Rebuild index</button>
      </>}
    </div>
    {status?.canMaintain && confirmRebuild && <div className="flex flex-wrap items-center gap-2">
      <p>Rebuilding replaces cached embeddings. Lexical search stays available while the index is rebuilt.</p>
      <button type="button" className={buttonStyles.primary} disabled={pending} onClick={() => { setConfirmRebuild(false); void load("rebuild"); }}>Confirm rebuild</button>
    </div>}
  </section>;
}
