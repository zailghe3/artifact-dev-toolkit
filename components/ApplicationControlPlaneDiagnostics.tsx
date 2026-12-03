"use client";

import { use, useRef, useState } from "react";
import { diagnosticEvidence } from "@/lib/diagnostic-reports";
import { infrastructureFreshnessLabel, type InfrastructureFreshnessSnapshot } from "@/lib/infrastructure-freshness";
import { DiagnosticCopyAction, useDiagnosticEvidence } from "./DiagnosticCopyActions";
import { DiagnosticActions, DiagnosticDetails, DiagnosticFields, DiagnosticResult } from "./DiagnosticSection";
import { queryInfrastructureFreshness, type InfrastructureFreshnessQueryState } from "./InfrastructureFreshnessIndicator";
import { useDiagnosticsMaintenance } from "./DiagnosticsMaintenance";
import { PendingButtonContent } from "./PendingButtonContent";
import { buttonStyles } from "./Ui";

const componentNames = { worker: "Worker", runtime: "Runtime", runner: "Runner" } as const;

export function ApplicationControlPlaneDiagnostics({ initial, queryFreshness = () => queryInfrastructureFreshness(true) }: {
  initial?: Promise<InfrastructureFreshnessSnapshot>;
  queryFreshness?: () => Promise<InfrastructureFreshnessQueryState>;
}) {
  const automatic = initial ? use(initial) : undefined;
  const [pending, setPending] = useState(false);
  const [manual, setManual] = useState<InfrastructureFreshnessSnapshot>();
  const [failure, setFailure] = useState<{ message: string; attemptedAt: string }>();
  const active = useRef(false);
  const { setInfrastructure } = useDiagnosticsMaintenance();
  const snapshot = manual ?? automatic;

  async function query() {
    if (active.current) return;
    active.current = true;
    setPending(true);
    setFailure(undefined);
    setInfrastructure({ snapshot, pending: true });
    try {
      const result = await queryFreshness().catch((): InfrastructureFreshnessQueryState => ({ status: "unavailable" }));
      if (result.status === "loaded") {
        const next = snapshot && Date.parse(snapshot.checkedAt) > Date.parse(result.snapshot.checkedAt) ? snapshot : result.snapshot;
        setManual(next);
        setInfrastructure({ snapshot: next });
        return;
      }
      const unavailable = { message: result.status === "unavailable" && result.failure
        ? result.failure : "Freshness unavailable. Infrastructure could not be verified.", attemptedAt: new Date().toISOString() };
      setFailure(unavailable);
      setInfrastructure({ snapshot, attemptedAt: unavailable.attemptedAt });
    } finally {
      active.current = false;
      setPending(false);
    }
  }

  useDiagnosticEvidence("freshness", diagnosticEvidence(snapshot && {
    state: snapshot.state, components: snapshot.components,
  }, snapshot?.checkedAt, { pending, attemptedAt: failure?.attemptedAt }));
  return <>
    <DiagnosticActions>
      <button type="button" className={buttonStyles.secondary} onClick={() => void query()} disabled={pending} aria-busy={pending}>
        <PendingButtonContent pending={pending}>{pending ? "Querying…" : "Query infrastructure freshness"}</PendingButtonContent>
      </button>
    </DiagnosticActions>
    <DiagnosticResult pending={pending} error={failure?.message} observedAt={snapshot?.checkedAt} empty="Infrastructure freshness has not been queried.">
      {snapshot && <p id="infrastructure-freshness" tabIndex={-1} role="status">{failure || pending ? "Last observed: " : ""}{infrastructureFreshnessLabel(snapshot)}</p>}
    </DiagnosticResult>
    {snapshot && <DiagnosticDetails title="Component revisions">
      {(Object.keys(componentNames) as (keyof typeof componentNames)[]).map(key => {
        const component = snapshot.components[key];
        return <div key={key}>
          <h3 className="mb-1 font-semibold">{componentNames[key]}</h3>
          <DiagnosticFields fields={[
            ["Deployed revision", <code key="revision">{component.deployedRevision ?? "Unknown"}</code>],
            ["Freshness", component.state === "superseded" ? "Update required" : component.state === "current" ? "Current" : "Unavailable"],
            ...(key === "runtime" ? [
              ["Deployed release", component.deployedReleaseRevision ?? "Unknown"],
              ["Expected release", component.expectedReleaseRevision ?? "Unknown"],
            ] as const : []),
            ...(component.unknownReason ? [["Evidence", component.unknownReason.replaceAll("_", " ")]] as const : []),
          ]} />
        </div>;
      })}
      <DiagnosticCopyAction section="application-control-plane" summary />
    </DiagnosticDetails>}
  </>;
}
