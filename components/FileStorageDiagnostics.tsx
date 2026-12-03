"use client";

import { useRef, useState } from "react";
import { fileFailureCodes } from "../adt-runtime/src/file-contract.ts";
import type { z } from "zod";
import { apiRequest } from "@/lib/api-request";
import { storageDiagnosticReceipts } from "@/lib/diagnostic-reports";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { DiagnosticActions, DiagnosticDetails, DiagnosticFields, DiagnosticResult, DiagnosticSection } from "./DiagnosticSection";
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

export function FileStorageDiagnostics({ operator }: { operator: boolean }) {
  const readiness = useDiagnosticRequest<Readiness>();
  const validation = useDiagnosticRequest<Validation>();
  const reconciliation = useDiagnosticRequest<Recovery>();
  const [busy, setBusy] = useState<"readiness" | "validate" | "reconcile">();
  const active = useRef(false);

  async function check(action: "readiness" | "validate" | "reconcile") {
    if (active.current || action !== "readiness" && !operator) return;
    active.current = true;
    setBusy(action);
    try {
      if (action === "validate" && !await validation.run(() => apiRequest(endpoint, storageMutation(action), undefined,
        { schema: storageDiagnosticReceipts.validation, maxBytes: 16_384 }), "Object storage validation could not be verified.")) return;
      if (action === "reconcile" && !await reconciliation.run(() => apiRequest(endpoint, storageMutation(action), undefined,
        { schema: storageDiagnosticReceipts.reconciliation, maxBytes: 16_384 }), "File reconciliation could not be verified.")) return;
      await readiness.run(() => apiRequest(endpoint + "?action=readiness", undefined, undefined,
        { schema: storageDiagnosticReceipts.readiness, maxBytes: 16_384 }), "Object storage readiness could not be checked.");
    } finally {
      setBusy(undefined);
      active.current = false;
    }
  }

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
  return <DiagnosticSection id="object-storage"
    state={busy ? "pending" : readiness.failure ? storage ? "stale" : "unknown" : storage ? storage.state === "bucket_accessible" ? "healthy" : "failed" : "unknown"}
    description="Private file storage readiness, bounded storage metrics, and recovery."
    freshness={<DiagnosticResult pending={readiness.pending} observedAt={readiness.current?.observedAt} error={readiness.failure?.message}
      empty="Storage readiness has not been queried." />}>
    {storage && <p className="font-semibold">{readiness.failure || readiness.pending ? "Last observed: " : ""}{stateLabel(storage.state)}</p>}
    <DiagnosticActions>
      <button className={buttonStyles.secondary} type="button" disabled={Boolean(busy)} aria-busy={busy === "readiness"}
        onClick={() => void check("readiness")}>Check readiness</button>
    </DiagnosticActions>
    {operator && <>
      <DiagnosticActions title="Active storage test">
        <button className={buttonStyles.secondary} type="button" disabled={Boolean(busy)} aria-busy={busy === "validate"}
          onClick={() => void check("validate")}>Validate write, read and delete</button>
      </DiagnosticActions>
      <DiagnosticActions title="Storage maintenance">
        <button className={buttonStyles.secondary} type="button" disabled={Boolean(busy)} aria-busy={busy === "reconcile"}
          onClick={() => void check("reconcile")}>Reconcile file operations</button>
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
