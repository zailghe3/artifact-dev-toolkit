"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { fileFailureCodes } from "../adt-runtime/src/file-contract.ts";
import type { z } from "zod";
import { apiRequest } from "@/lib/api-request";
import { storageDiagnosticReceipts } from "@/lib/diagnostic-reports";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { DiagnosticActions, DiagnosticDetails, DiagnosticFields, DiagnosticResult, DiagnosticSection } from "./DiagnosticSection";
import { LocalizedTime } from "./LocalizedTime";
import { buttonStyles } from "./Ui";
import { useDiagnosticRequest } from "./useDiagnosticRequest";

type Readiness = z.infer<typeof storageDiagnosticReceipts.readiness>;
type Validation = z.infer<typeof storageDiagnosticReceipts.validation>;
type Recovery = z.infer<typeof storageDiagnosticReceipts.reconciliation>;
const endpoint = "/api/files";

function storageMutation(action: "validate" | "reconcile"): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action }) };
}

const stateLabel = (state: string) => state === "bucket_accessible" ? "Bucket access verified"
  : state === "operational" ? "Authenticated storage operations verified"
    : fileFailureCodes[state as keyof typeof fileFailureCodes]?.[1] ?? "Storage check unavailable.";

const confirmedReadinessFailures = new Set<string>([
  "storage_configuration_invalid", "storage_unreachable", "storage_bucket_missing", "storage_permission_denied",
  "storage_object_missing", "storage_object_corrupt",
]);

export function FileStorageDiagnostics({ operator }: { operator: boolean }) {
  const readiness = useDiagnosticRequest<Readiness>();
  const validation = useDiagnosticRequest<Validation>();
  const reconciliation = useDiagnosticRequest<Recovery>();
  const [busy, setBusy] = useState<"readiness" | "validate" | "reconcile">();
  const lifecycle = useRef<{ controller: AbortController; active: boolean }>(undefined);
  const runReadiness = readiness.run;
  const runValidation = validation.run;
  const runReconciliation = reconciliation.run;

  const check = useCallback(async (action: "readiness" | "validate" | "reconcile", allowMutation = false) => {
    const scope = lifecycle.current;
    if (!scope || scope.active || (action !== "readiness" && !allowMutation)) return;
    const { signal } = scope.controller;
    scope.active = true;
    setBusy(action);
    try {
      if (action === "validate" && !await runValidation(() => apiRequest(endpoint, storageMutation(action), undefined,
        { schema: storageDiagnosticReceipts.validation, maxBytes: 16_384 }), "Object storage validation could not be verified.", { signal })) return;
      if (action === "reconcile" && !await runReconciliation(() => apiRequest(endpoint, storageMutation(action), undefined,
        { schema: storageDiagnosticReceipts.reconciliation, maxBytes: 16_384 }), "File reconciliation could not be verified.", { signal })) return;
      await runReadiness(() => apiRequest(endpoint + "?action=readiness", { signal }, undefined,
        { schema: storageDiagnosticReceipts.readiness, maxBytes: 16_384 }), "Object storage readiness could not be checked.", { signal });
    } finally {
      scope.active = false;
      if (!signal.aborted) setBusy(undefined);
    }
  }, [runReadiness, runValidation, runReconciliation]);

  useEffect(() => {
    const controller = new AbortController();
    lifecycle.current = { controller, active: false };
    // Let Strict Mode's setup and cleanup replay finish before starting the GET.
    queueMicrotask(() => {
      if (!controller.signal.aborted) void check("readiness");
    });
    return () => {
      lifecycle.current = undefined;
      controller.abort();
    };
  }, [check]);

  useDiagnosticEvidence("storageReadiness", readiness.evidence(({ state, metrics, settings }) => ({
    state, metrics: {
      files: metrics.files, bytes: metrics.bytes, pending: metrics.pending, unconfirmed: metrics.unconfirmed, failed: metrics.failed,
      extractionFailures: metrics.extractionFailures, integrityFailures: metrics.integrityFailures,
      cleanupPending: metrics.cleanupPending, cleanupFailures: metrics.cleanupFailures,
    }, pathStyle: settings?.pathStyle, maxFileBytes: settings?.maxFileBytes,
  })));
  useDiagnosticEvidence("storageValidation", validation.evidence(({ state, stage }) => ({ state, stage })));
  useDiagnosticEvidence("storageReconciliation", reconciliation.evidence(({ recovered, failed, deleted, deferred, cleaned, cleanupFailed }) => ({
    recovered, failed, deleted, deferred, cleaned, cleanupFailed,
  })));

  const storage = readiness.current?.value;
  const test = validation.current?.value;
  const recovery = reconciliation.current?.value;
  const cause = readiness.failure?.classification?.cause;
  const confirmedCause = cause && (cause === "storage_not_configured" || confirmedReadinessFailures.has(cause)) ? cause : undefined;
  const observed = readiness.failure ? confirmedCause : storage?.state;
  const optionalSetup = observed === "storage_not_configured";
  const state = busy ? readiness.current ? "refreshing" : "pending"
    : optionalSetup ? "not-configured"
    : observed === "bucket_accessible" || observed === "operational" ? "healthy"
    : observed && confirmedReadinessFailures.has(observed) ? "failed"
    : observed === "storage_busy" ? "degraded"
    : readiness.failure && storage ? "stale" : "unknown";
  const issue = (state === "failed" || state === "degraded") && observed ? stateLabel(observed) : undefined;
  return <DiagnosticSection id="object-storage"
    state={state}
    note={state === "not-configured" ? "Optional private file storage."
      : state === "unknown" && observed ? stateLabel(observed)
      : state === "unknown" && !readiness.failure ? "Readiness has not been checked." : undefined}
    attention={issue ? { message: issue, target: "object-storage-readiness" } : undefined}
    description="Private file storage readiness, bounded storage metrics, and recovery."
    freshness={<DiagnosticResult pending={readiness.pending}
      observedAt={optionalSetup && readiness.failure ? readiness.failure.attemptedAt : readiness.current?.observedAt}
      error={optionalSetup ? undefined : readiness.failure?.message}
      empty="Storage readiness has not been queried." />}>
    {(readiness.current || observed) && <div id="object-storage-readiness" tabIndex={-1} className="grid gap-1">
      {observed && readiness.failure && <p className="font-semibold">{stateLabel(observed)}</p>}
      {readiness.current && <p className="font-semibold">
        {readiness.failure || readiness.pending ? "Last observed: " : ""}{stateLabel(readiness.current.value.state)}
        {optionalSetup && readiness.failure && <> <LocalizedTime value={readiness.current.observedAt} /></>}
      </p>}
    </div>}
    <DiagnosticActions>
      <button className={buttonStyles.secondary} type="button" disabled={Boolean(busy)} aria-busy={busy === "readiness"}
        onClick={() => void check("readiness")}>Check readiness</button>
    </DiagnosticActions>
    {operator && <>
      <DiagnosticActions title="Active storage test">
        <button className={buttonStyles.secondary} type="button" disabled={Boolean(busy)} aria-busy={busy === "validate"}
          onClick={() => void check("validate", operator)}>Validate write, read and delete</button>
      </DiagnosticActions>
      <DiagnosticActions title="Storage maintenance">
        <button className={buttonStyles.secondary} type="button" disabled={Boolean(busy)} aria-busy={busy === "reconcile"}
          onClick={() => void check("reconcile", operator)}>Reconcile file operations</button>
      </DiagnosticActions>
      <DiagnosticResult pending={validation.pending} observedAt={validation.current?.observedAt} error={validation.failure?.message}
        empty="Write, read, and delete validation has not been run.">
        {test && <p>{validation.failure || validation.pending ? "Last validation: " : ""}{stateLabel(test.state)}{test.stage ? ` (${test.stage})` : ""}</p>}
      </DiagnosticResult>
      <DiagnosticResult pending={reconciliation.pending} observedAt={reconciliation.current?.observedAt} error={reconciliation.failure?.message}
        empty="File reconciliation has not been run.">
        {recovery && <p>{reconciliation.failure || reconciliation.pending ? "Last reconciliation: " : ""}
          {recovery.recovered} uploads recovered, {recovery.failed} incomplete uploads closed, {recovery.deferred ?? 0} recoveries deferred, {recovery.deleted} deletions completed.
          {" "}{recovery.cleaned ?? 0} retired objects cleaned up, {recovery.cleanupFailed ?? 0} cleanup attempts deferred.</p>}
      </DiagnosticResult>
    </>}
    {storage && <DiagnosticDetails title="Storage configuration and metrics">
      {storage.settings && <DiagnosticFields fields={[
        ["Bucket", storage.settings.bucket], ["Region", storage.settings.region],
        ["Addressing", storage.settings.pathStyle ? "Path-style" : "Virtual-hosted-style"], ["Maximum file size (bytes)", storage.settings.maxFileBytes],
      ]} />}
      <DiagnosticFields fields={[
        ["Library files", storage.metrics.files], ["Logical stored bytes", storage.metrics.bytes],
        ["Pending uploads", storage.metrics.pending], ["Retired objects awaiting cleanup", storage.metrics.cleanupPending ?? 0],
        ["Cleanup failures awaiting retry", storage.metrics.cleanupFailures ?? 0], ["Failed uploads", storage.metrics.failed],
        ["Extraction failures", storage.metrics.extractionFailures], ["Integrity failures", storage.metrics.integrityFailures],
        ["Unconfirmed operations", storage.metrics.unconfirmed],
      ]} />
    </DiagnosticDetails>}
  </DiagnosticSection>;
}
