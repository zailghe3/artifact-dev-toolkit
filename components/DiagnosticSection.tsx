"use client";

import { diagnosticSections, type DiagnosticSectionId } from "@/lib/diagnostic-reports";
import type { DiagnosticStatusPresentation } from "@/lib/diagnostics-presentation";
import { DiagnosticCopyAction, useDiagnosticSectionStatus } from "./DiagnosticCopyActions";
import { DiagnosticStatusBadge } from "./DiagnosticStatusBadge";
import { LocalizedTime } from "./LocalizedTime";
import { Panel } from "./Ui";

export const diagnosticBadges = {
  healthy: { label: "Healthy", tone: "positive" },
  failed: { label: "Needs attention", tone: "negative" },
  degraded: { label: "Degraded", tone: "warning" },
  stale: { label: "Historical evidence", tone: "warning" },
  unknown: { label: "Not verified", tone: "neutral" },
  "not-configured": { label: "Not configured", tone: "neutral" },
  pending: { label: "Checking", tone: "neutral" },
  "refresh-result-pending": { label: "Refresh result pending", tone: "neutral" },
  refreshing: { label: "Refreshing", tone: "neutral" },
} as const;

export function DiagnosticSection({ id, state, badge, description, freshness, children }: {
  id: DiagnosticSectionId;
  state: keyof typeof diagnosticBadges;
  badge?: DiagnosticStatusPresentation;
  description: string;
  freshness?: React.ReactNode;
  children?: React.ReactNode;
}) {
  useDiagnosticSectionStatus(id, state === "refreshing" || state === "refresh-result-pending" ? "pending" : state);
  return <Panel id={id} aria-labelledby={`${id}-heading`} className="min-w-0 scroll-mt-4 sm:p-5">
    <header>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <h2 id={`${id}-heading`} className="min-w-0 break-words text-lg font-semibold tracking-tight">{diagnosticSections[id]}</h2>
        <div className="flex min-w-0 flex-wrap items-start gap-2">
          <span role="status" className="py-1"><DiagnosticStatusBadge presentation={badge ?? diagnosticBadges[state]} /></span>
          <DiagnosticCopyAction section={id} />
        </div>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">{description}</p>
      {freshness && <div className="mt-1 text-xs text-muted-foreground">{freshness}</div>}
    </header>
    {children && <div className="mt-3 grid min-w-0 gap-3 text-sm">{children}</div>}
  </Panel>;
}

export function DiagnosticActions({ title = "On-demand diagnostics", children }: {
  title?: string;
  children: React.ReactNode;
}) {
  return <div className="space-y-2 border-t border-border pt-3">
    <h3 className="text-sm font-semibold">{title}</h3>
    <div className="flex flex-wrap items-start gap-2">{children}</div>
  </div>;
}

export function DiagnosticDetails({ title, children, open, id }: {
  title: string; children: React.ReactNode; open?: boolean; id?: string;
}) {
  return <details id={id} open={open} className="min-w-0 rounded-md border border-border px-3 py-2">
    <summary className="cursor-pointer text-sm font-semibold">{title}</summary>
    <div className="mt-3 grid min-w-0 gap-3 wrap-anywhere">{children}</div>
  </details>;
}

export function DiagnosticFields({ fields }: { fields: readonly (readonly [string, React.ReactNode])[] }) {
  return <dl className="grid min-w-0 gap-2 sm:grid-cols-2">
    {fields.map(([label, value]) => <div key={label} className="grid min-w-0 gap-x-2 wrap-anywhere sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <dt className="text-muted-foreground">{label}</dt><dd>{value}</dd>
    </div>)}
  </dl>;
}

export function DiagnosticResult({ pending, observedAt, error, empty, children }: {
  pending?: boolean; observedAt?: string; error?: string; empty?: string; children?: React.ReactNode;
}) {
  return <div className="grid gap-2">
    <p role={error && !pending ? "alert" : "status"} className="text-xs text-muted-foreground">
      {pending ? "Checking…" : error || (observedAt ? "Observed" : empty)}
      {observedAt && <> {pending || error ? "Last observed " : ""}<LocalizedTime value={observedAt} />.</>}
    </p>
    {children}
  </div>;
}
