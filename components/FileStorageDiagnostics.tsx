"use client";

import { useState } from "react";
import { fileFailureCodes } from "../adt-runtime/src/file-contract.ts";
import { fileRequest } from "@/lib/file-client";
import { buttonStyles } from "./Ui";

type Readiness = { state: string; metrics: { files: number; bytes: string; pending: number; unconfirmed: number; failed: number; extractionFailures: number; integrityFailures: number; cleanupPending?: number; cleanupFailures?: number };
  settings?: { bucket: string; region: string; pathStyle: boolean; maxFileBytes: number } };
type Validation = { state: string; stage?: string };
const stateLabel = (state: string) => state === "bucket_accessible" ? "Bucket access verified" :
  state === "operational" ? "Authenticated storage operations verified" :
    fileFailureCodes[state as keyof typeof fileFailureCodes]?.[1] ?? "Storage check unavailable.";

export function FileStorageDiagnostics({ operator }: { operator: boolean }) {
  const [readiness, setReadiness] = useState<Readiness>();
  const [validation, setValidation] = useState<Validation>();
  const [recovery, setRecovery] = useState<{ recovered: number; failed: number; deleted: number; deferred?: number; cleaned?: number; cleanupFailed?: number }>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState("");
  async function check(action: "readiness" | "validate" | "reconcile") {
    setBusy(action);
    setError("");
    try {
      if (action === "validate") setValidation(await fileRequest<Validation>("", { action }));
      if (action === "reconcile") setRecovery(await fileRequest("", { action }));
      setReadiness(await fileRequest<Readiness>("?action=readiness"));
    } catch (error) { setError(error instanceof Error ? error.message : "Object storage could not be checked."); }
    finally { setBusy(undefined); }
  }
  return <section id="object-storage" className="adt-panel grid gap-3" aria-labelledby="object-storage-heading">
    <h2 id="object-storage-heading" className="text-lg font-semibold">Object storage</h2>
    <div className="flex flex-wrap gap-2">
      <button className={buttonStyles.secondary} type="button" disabled={Boolean(busy)} onClick={() => void check("readiness")}>Check readiness</button>
      {operator && <>
        <button className={buttonStyles.secondary} type="button" disabled={Boolean(busy)} onClick={() => void check("validate")}>Validate write, read and delete</button>
        <button className={buttonStyles.secondary} type="button" disabled={Boolean(busy)} onClick={() => void check("reconcile")}>Reconcile file operations</button>
      </>}
    </div>
    {busy && <p role="status" className="text-sm">Checking object storage…</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {readiness && <div className="grid gap-2 text-sm">
      <p className="font-semibold">{stateLabel(readiness.state)}</p>
      {readiness.settings && <p className="text-muted-foreground">{readiness.settings.bucket} · {readiness.settings.region} ·
        {" "}{readiness.settings.pathStyle ? "Path-style" : "Virtual-hosted-style"}</p>}
      <dl className="grid max-w-lg grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">{[
        ["Library files", readiness.metrics.files], ["Logical stored bytes", readiness.metrics.bytes],
        ["Pending uploads", readiness.metrics.pending], ["Retired objects awaiting cleanup", readiness.metrics.cleanupPending ?? 0],
        ["Cleanup failures awaiting retry", readiness.metrics.cleanupFailures ?? 0], ["Failed uploads", readiness.metrics.failed],
        ["Extraction failures", readiness.metrics.extractionFailures], ["Integrity failures", readiness.metrics.integrityFailures], ["Unconfirmed operations", readiness.metrics.unconfirmed],
      ].map(([label, value]) => <div className="contents" key={label}><dt>{label}</dt><dd className="text-right">{value}</dd></div>)}</dl>
    </div>}
    {validation && <p className="text-sm">{stateLabel(validation.state)}{validation.stage ? ` (${validation.stage})` : ""}</p>}
    {recovery && <p className="text-sm">{recovery.recovered} uploads recovered, {recovery.failed} incomplete uploads closed, {recovery.deferred ?? 0} recoveries deferred, {recovery.deleted} deletions completed.
      {" "}{recovery.cleaned ?? 0} retired objects cleaned up, {recovery.cleanupFailed ?? 0} cleanup attempts deferred.</p>}
  </section>;
}
