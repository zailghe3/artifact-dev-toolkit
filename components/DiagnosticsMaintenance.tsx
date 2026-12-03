"use client";

import { createContext, use, useContext, useMemo, useState } from "react";
import { diagnosticEvidence } from "@/lib/diagnostic-reports";
import { infrastructureFreshnessLabel, type InfrastructureFreshnessSnapshot } from "@/lib/infrastructure-freshness";
import { useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { DiagnosticSection } from "./DiagnosticSection";
import { LocalizedTime } from "./LocalizedTime";

export type MaintenanceItem = { id: string; message: string; href: string };
type InfrastructureObservation = { snapshot?: InfrastructureFreshnessSnapshot; attemptedAt?: string; pending?: boolean };
type ContextValue = { infrastructure?: InfrastructureObservation; setInfrastructure: (value: InfrastructureObservation) => void };
const Context = createContext<ContextValue | undefined>(undefined);

export function infrastructureMaintenanceItem(snapshot?: InfrastructureFreshnessSnapshot): MaintenanceItem | undefined {
  return snapshot?.state === "superseded" ? { id: "infrastructure-freshness", message: infrastructureFreshnessLabel(snapshot), href: "#application-control-plane" } : undefined;
}

export function DiagnosticsMaintenanceProvider({ children }: { children: React.ReactNode }) {
  const [infrastructure, setInfrastructure] = useState<InfrastructureObservation>();
  const value = useMemo(() => ({ infrastructure, setInfrastructure }), [infrastructure]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function MaintenanceDuePanel({ initial }: { initial?: Promise<InfrastructureFreshnessSnapshot> } = {}) {
  const automatic = initial ? use(initial) : undefined;
  const { infrastructure } = useDiagnosticsMaintenance();
  const { snapshot, attemptedAt, pending } = infrastructure ?? { snapshot: automatic, pending: !initial };
  const item = pending || attemptedAt ? undefined : infrastructureMaintenanceItem(snapshot);
  const targets = (["worker", "runtime", "runner"] as const).filter(key => snapshot?.components[key].state === "superseded");
  useDiagnosticEvidence("maintenance", diagnosticEvidence(snapshot && { freshness: snapshot.state, targets }, snapshot?.checkedAt, { pending, attemptedAt }));
  return <DiagnosticSection id="maintenance"
    state={pending ? "pending" : attemptedAt ? snapshot ? "stale" : "unknown" : item ? "degraded" : snapshot?.state === "current" ? "healthy" : "unknown"}
    badge={item ? { label: "Update required", tone: "warning" } : snapshot?.state === "current" && !pending && !attemptedAt ? { label: "Up to date", tone: "positive" } : undefined}
    attention={item && { message: item.message, target: item.id }}
    description="Component updates identified by verified infrastructure freshness."
    freshness={snapshot ? <>{pending || attemptedAt ? "Last observed" : "Observed"} <LocalizedTime value={snapshot.checkedAt} />.</> : "Waiting for infrastructure freshness."}>
    {item ? <p><a className="font-semibold underline underline-offset-2" href={item.href}>{item.message}</a></p>
      : <p>{attemptedAt ? "Current maintenance needs could not be verified. " : ""}
        <a className="underline underline-offset-2" href="#application-control-plane">Check infrastructure freshness</a> for available component updates.</p>}
  </DiagnosticSection>;
}

export function useDiagnosticsMaintenance() {
  const value = useContext(Context);
  if (!value) throw new Error("Diagnostics maintenance context is unavailable.");
  return value;
}
