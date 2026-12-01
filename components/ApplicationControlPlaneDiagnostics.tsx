"use client";
import { use, useState } from "react";
import { buttonStyles } from "./Ui";
import { PendingButtonContent } from "./PendingButtonContent";
import { DiagnosticCopyActions } from "./DiagnosticCopyActions";
import { infrastructureFreshnessLabel, type InfrastructureFreshnessSnapshot } from "@/lib/infrastructure-freshness";
import { queryInfrastructureFreshness, type InfrastructureFreshnessQueryState } from "./InfrastructureFreshnessIndicator";
import { infrastructureMaintenanceItem, useDiagnosticsMaintenance } from "./DiagnosticsMaintenance";

type Deployment = { revision?: string; pullRequest?: number; deployedAt?: string };
type Props = { deployment: Deployment; observedAt: string; initial?: Promise<InfrastructureFreshnessSnapshot>; queryFreshness?: () => Promise<InfrastructureFreshnessQueryState> };
export function ApplicationControlPlaneDiagnostics({ deployment, observedAt, initial, queryFreshness = () => queryInfrastructureFreshness(true) }: Props) {
  const automatic = initial ? use(initial) : undefined;
  const [pending, setPending] = useState(false), [override, setOverride] = useState<InfrastructureFreshnessSnapshot | null>();
  const snapshot = override === undefined ? automatic : override;
  const unavailable = override === null;
  const { setInfrastructureMaintenance } = useDiagnosticsMaintenance();
  async function query() { setPending(true); const result = await queryFreshness(); if (result.status === "loaded") { setOverride(result.snapshot); setInfrastructureMaintenance(infrastructureMaintenanceItem(result.snapshot) ?? null); } else { setOverride(null); setInfrastructureMaintenance(null); } setPending(false); }
  const freshness = snapshot?.state ?? "unknown";
  return <div className="mt-4"><section className={`rounded-xl border p-4 ${snapshot?.state === "superseded" ? "border-amber-500 bg-amber-50 dark:bg-slate-950" : "border-slate-200 dark:border-slate-700"}`}><div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-black">Infrastructure freshness</h3><strong>{snapshot ? infrastructureFreshnessLabel(snapshot) : unavailable ? "Freshness unavailable" : "Not queried"}</strong></div><p className="mt-2 text-sm">Deployment and release evidence from the Worker, Runtime and Runner.</p><button className={`${buttonStyles.secondary} mt-3`} onClick={() => void query()} disabled={pending} aria-busy={pending}><PendingButtonContent pending={pending}>{pending ? "Querying…" : "Query infrastructure freshness"}</PendingButtonContent></button>{unavailable ? <p role="alert" className="mt-3">Infrastructure freshness could not be verified.</p> : null}{snapshot ? <details className="mt-3"><summary className="cursor-pointer font-bold">Component revisions</summary><div className="mt-2 grid gap-3 sm:grid-cols-3">{(["worker", "runtime", "runner"] as const).map(key => { const component = snapshot.components[key]; return <section key={key} className="rounded border border-slate-200 p-2 dark:border-slate-700"><h4 className="font-bold capitalize">{key}</h4><dl className="grid grid-cols-[auto_1fr] gap-x-2 text-sm"><dt>Deployed</dt><dd className="font-mono">{component.deployedRevision?.slice(0, 12) ?? "unknown"}</dd>{key === "runtime" ? <><dt>Release</dt><dd>{component.deployedReleaseRevision ?? "unknown"}</dd><dt>Expected release</dt><dd>{component.expectedReleaseRevision ?? "unknown"}</dd></> : null}<dt>Freshness</dt><dd>{component.state === "superseded" ? "Update required" : component.state === "current" ? "Current" : "Unavailable"}</dd><dt>Evidence</dt><dd>{component.unknownReason ?? "Established"}</dd></dl></section>; })}</div></details> : null}</section><DiagnosticCopyActions report={{ domain: "application-control-plane", observedAt: snapshot?.checkedAt ?? observedAt, state: snapshot?.state === "superseded" ? "degraded" : snapshot?.state === "current" ? "healthy" : "unknown", deployedRevision: deployment.revision, pullRequest: deployment.pullRequest, deployedAt: deployment.deployedAt, freshness, workerRevision: snapshot?.components.worker.deployedRevision, runtimeRevision: snapshot?.components.runtime.deployedRevision, runnerRevision: snapshot?.components.runner.deployedRevision }} /></div>;
}
