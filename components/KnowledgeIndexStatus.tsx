"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { knowledgeIndexStatusSchema, type KnowledgeIndexStatus } from "../adt-runtime/src/knowledge-search-contract";
import {failureCauseLabel} from "@/lib/failure-cause-label";
import {apiRequest,apiErrorMessage,ApiRequestError} from "@/lib/api-request";
import { buttonStyles } from "@/components/Ui";
import { diagnosticEvidence } from "@/lib/diagnostic-reports";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { DiagnosticActions, DiagnosticDetails, DiagnosticFields, DiagnosticResult, DiagnosticSection } from "./DiagnosticSection";
import { diagnosticApiFailure } from "./useDiagnosticRequest";
import { LocalizedTime } from "./LocalizedTime";

const guidance: Record<KnowledgeIndexStatus["semantic"], { title: string; detail: string }> = {
  pgvector_binaries_missing: { title: "Semantic search is optional and pgvector is missing",
    detail: "Upgrade to a compatible pgvector-enabled PostgreSQL image to enable semantic search and improve retrieval relevance." },
  pgvector_disabled: { title: "pgvector is available and needs activation",
    detail: "Ask a database administrator to enable pgvector in the ADT database. Runtime uses its existing limited database role." },
  pgvector_inaccessible: { title: "Runtime cannot use the installed pgvector extension",
    detail: "Ask a database administrator to check the public schema, the Runtime role’s access and the installed extension version." },
  embedding_not_configured: { title: "Configure an embedding Connection and model",
    detail: "Choose an embedding Connection, model and dimensions in Settings, then refresh the index." },
  embedding_disabled: { title: "Semantic indexing is disabled", detail: "A knowledge index maintainer can enable it in Settings." },
  embedding_unavailable: { title: "Embedding provider is unavailable or incompatible",
    detail: "Check the Connection, model and vector dimensions. Retry timed-out or failed chunks with Refresh index." },
  index_incomplete: { title: "Semantic indexing is incomplete",
    detail: "Refresh the index to build embeddings for the current configuration. Each refresh processes a bounded batch." },
  ready: { title: "Semantic search ready", detail: "Search can combine lexical matches with embeddings for the indexed Git revision." },
};

async function readIndexStatus(action?: "refresh" | "rebuild", signal?: AbortSignal): Promise<
  { status: KnowledgeIndexStatus } | { error: string; forbidden?: boolean; evidence?: ReturnType<typeof diagnosticApiFailure> }
> {
  const unavailable = "Knowledge index status is unavailable.";
  try {
    const status=await apiRequest("/api/advisor/knowledge/index",{
      signal,...(action?{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action})}:{}),
    },undefined,{maxBytes:16_384,schema:knowledgeIndexStatusSchema});
    return {status};
  }catch(error){
    return {error:apiErrorMessage(error,unavailable),forbidden:error instanceof ApiRequestError&&error.status===403,evidence:diagnosticApiFailure(error)};
  }
}

type IndexAction = "refresh" | "rebuild";
export function KnowledgeIndexStatusPanel({ diagnostics = false }: { diagnostics?: boolean } = {}) {
  const [status, setStatus] = useState<KnowledgeIndexStatus>();
  const [observedAt, setObservedAt] = useState<string>();
  const [pending, setPending] = useState(true);
  const [failure, setFailure] = useState<{ error: string; at: string; evidence?: ReturnType<typeof diagnosticApiFailure> }>();
  const [maintenance, setMaintenance] = useState<{ action: IndexAction; result?: KnowledgeIndexStatus["semantic"]; at?: string; failed?: boolean }>();
  const [confirmRebuild, setConfirmRebuild] = useState(false);
  const active = useRef(true);
  const show = useCallback((result: Awaited<ReturnType<typeof readIndexStatus>>, action?: IndexAction) => {
    const at = new Date().toISOString();
    if ("status" in result) {
      setStatus(result.status);
      setObservedAt(at);
      if (action) setMaintenance({ action, result: result.status.semantic, at });
    } else {
      if (result.forbidden) setStatus(previous => previous && { ...previous, canMaintain: false });
      setFailure({ error: result.error, at, evidence: result.evidence });
      if (action) setMaintenance({ action, at, failed: true });
    }
    active.current = false;
    setPending(false);
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    void readIndexStatus(undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) show(result);
    });
    return () => controller.abort();
  }, [show]);

  function requestStatus(action?: IndexAction) {
    if (active.current || action && !status?.canMaintain) return;
    active.current = true;
    setPending(true);
    setFailure(undefined);
    if (action) setMaintenance({ action });
    void readIndexStatus(action).then(result => show(result, action));
  }

  useDiagnosticEvidence("knowledge", diagnosticEvidence(status && {
    revision: status.revision ?? undefined, indexedRevision: status.indexedRevision ?? undefined,
    lexical: status.lexical, semantic: status.semantic, documents: status.documents, chunks: status.chunks,
    embedded: status.embedded, failed: status.failed, indexing: status.indexing, retryAt: status.retryAt,
    canMaintain: status.canMaintain, failure: status.failure, lastIndexFailure: status.lastIndexFailure,
    configuration: status.configuration && { dimensions: status.configuration.dimensions, batchSize: status.configuration.batchSize },
  }, observedAt, { pending, attemptedAt: failure?.at, failure: failure?.evidence }));
  useDiagnosticEvidence("knowledgeMaintenance", diagnosticEvidence(maintenance?.result && {
    action: maintenance.action, semantic: maintenance.result,
  }, maintenance?.result ? maintenance.at : undefined, {
    pending: pending && Boolean(maintenance && !maintenance.at),
    attemptedAt: maintenance?.failed ? maintenance.at : undefined,
    failure: maintenance?.failed ? failure?.evidence : undefined,
  }));

  const message = status && guidance[status.semantic];
  const remaining = status ? Math.max(0, status.chunks - status.embedded - status.failed - status.indexing) : 0;
  const main = status && message && <div id="knowledge-index-readiness" tabIndex={-1} className="grid gap-1">
    <p className="font-semibold">{message.title}</p>
    <p>{message.detail}</p>
    {status.canMaintain && <Link className="underline" href="/settings#knowledge">Knowledge settings</Link>}
    <p>PostgreSQL is operational. Ordinary ADT functionality and lexical knowledge search are available.</p>
    {status.semantic === "pgvector_disabled" && <code className="block wrap-anywhere">CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;</code>}
  </div>;
  const check = <button type="button" className={buttonStyles.secondary} disabled={pending} aria-busy={pending && !maintenance} onClick={() => requestStatus()}>Check readiness</button>;
  const controls = status?.canMaintain && <>
    <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => { setConfirmRebuild(false); requestStatus("refresh"); }}>Refresh index</button>
    <button type="button" className={buttonStyles.secondary} disabled={pending} aria-expanded={confirmRebuild} onClick={() => setConfirmRebuild(!confirmRebuild)}>Rebuild index</button>
  </>;
  const confirmation = status?.canMaintain && confirmRebuild && <div className="flex flex-wrap items-center gap-2">
    <p>Rebuilding replaces cached embeddings. Lexical search stays available while the index is rebuilt.</p>
    <button type="button" className={buttonStyles.primary} disabled={pending} onClick={() => { setConfirmRebuild(false); requestStatus("rebuild"); }}>Confirm rebuild</button>
  </div>;
  const detail = status && <>
    <DiagnosticFields fields={[
      ["Documents", status.documents], ["Chunks", status.chunks], ["Embedded", status.embedded],
      ["Failed", status.failed], ["Processing", status.indexing], ["Pending", remaining],
      ["Indexed Git revision", <code key="indexed">{status.indexedRevision ?? "Unknown"}</code>],
      ["Current Git revision", <code key="current">{status.revision ?? "Unknown"}</code>],
      ["Embedding configuration", status.configuration ? `${status.configuration.connectionId} · ${status.configuration.model} · ${status.configuration.dimensions} dimensions · batches of ${status.configuration.batchSize}${status.configuration.provider ? ` · ${status.configuration.provider}` : ""}` : "No usable embedding configuration reported."],
    ]} />
    {status.retryAt && <p>Next eligible retry <LocalizedTime value={status.retryAt} /></p>}
    {status.revision !== status.indexedRevision && <p>{status.revision ? "The index is behind the current Git revision." : "The current Git revision could not be checked."}</p>}
    {status.failure && <p>{failureCauseLabel(status.failure.cause)}{status.failure.upstreamStatus !== undefined && ` (HTTP ${status.failure.upstreamStatus})`}.</p>}
    {status.lastIndexFailure && !status.failure && <p>Last indexing failure · {failureCauseLabel(status.lastIndexFailure.cause)}</p>}
    <a href="https://github.com/zailghe3/artifact-dev-toolkit/blob/main/docs/runtime-postgresql.md#enable-semantic-knowledge-search" className="underline" target="_blank" rel="noreferrer">PostgreSQL deployment guidance</a>
  </>;
  const feedback = <DiagnosticResult pending={pending} observedAt={observedAt} error={failure?.error} empty="No index readiness observation is available.">
    {maintenance?.at && <p role="status">{maintenance.action === "refresh" ? "Index refresh" : "Index rebuild"} {maintenance.failed ? "could not be verified at" : "returned at"} <LocalizedTime value={maintenance.at} />.</p>}
  </DiagnosticResult>;

  if (!diagnostics) return <section id="knowledge-index" aria-label="Knowledge retrieval readiness" className="grid gap-3 rounded-md border border-border p-4" aria-busy={pending}>
    <h2 className="text-lg font-semibold">Knowledge retrieval readiness</h2>
    {feedback}{main}
    {status && <p>{status.documents} documents · {status.chunks} chunks · {status.embedded} embedded · {status.failed} failed · {status.indexing} processing · {remaining} pending</p>}
    {detail}
    <div className="flex flex-wrap gap-2">{check}{controls}</div>
    {confirmation}
  </section>;

  const state = pending ? status ? "refreshing" : "pending"
    : failure || !status ? status ? "stale" : "unknown" : status.semantic === "ready" ? "healthy" : "degraded";
  const setup = status?.semantic === "pgvector_binaries_missing" || status?.semantic === "embedding_not_configured" || status?.semantic === "embedding_disabled";
  return <DiagnosticSection id="knowledge-index" state={state}
    note={state === "degraded" && message ? `Lexical search available. ${setup ? "Semantic search needs setup." : `${message.title}.`}` : undefined}
    attention={state === "degraded" && !setup && message ? { message: `${message.title}.`, target: "knowledge-index-readiness" } : undefined}
    description="PostgreSQL, lexical search, and semantic index readiness."
    freshness={feedback}>
    {main}
    <DiagnosticActions>{check}</DiagnosticActions>
    {controls && <DiagnosticActions title="Index maintenance">{controls}</DiagnosticActions>}
    {confirmation}
    {detail && <DiagnosticDetails title="Index progress and configuration">{detail}</DiagnosticDetails>}
  </DiagnosticSection>;
}
