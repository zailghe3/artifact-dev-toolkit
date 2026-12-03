"use client";

import { ArrowDown, CircleAlert, CircleCheck, CircleHelp, CircleMinus, Clock, LoaderCircle, TriangleAlert } from "lucide-react";
import { diagnosticSections, type DiagnosticSectionId } from "@/lib/diagnostic-reports";
import { diagnosticBadges, type DiagnosticSectionState } from "@/lib/diagnostics-presentation";
import { diagnosticDomainTitles } from "@/lib/operational-diagnostics";
import { useDiagnosticSectionStatuses } from "./DiagnosticCopyActions";
import { DiagnosticStatusBadge } from "./DiagnosticStatusBadge";
import { Panel } from "./Ui";

const core = Object.keys(diagnosticDomainTitles) as (keyof typeof diagnosticDomainTitles)[];
const additional = ["knowledge-index", "object-storage"] as const;
const sections = [...core, ...additional, "maintenance"] as const;

const icons = {
  healthy: CircleCheck,
  failed: CircleAlert,
  degraded: TriangleAlert,
  stale: Clock,
  unknown: CircleHelp,
  "not-configured": CircleMinus,
  pending: LoaderCircle,
  refreshing: LoaderCircle,
  "refresh-result-pending": LoaderCircle,
} satisfies Record<DiagnosticSectionState, typeof CircleCheck>;

const unverifiedStates = new Set<DiagnosticSectionState>(["pending", "refreshing", "refresh-result-pending", "stale", "unknown"]);

const notes: Partial<Record<DiagnosticSectionState, string>> = {
  failed: "Readiness check failed.",
  degraded: "Readiness is limited or unverified.",
  stale: "Latest check failed. Previous evidence is available.",
  unknown: "Current readiness has not been verified.",
  pending: "Waiting for an observation.",
  refreshing: "Updating the observation.",
  "refresh-result-pending": "Waiting for the catalogue refresh result.",
};

const focus = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const tileTones = {
  positive: "border-s-emerald-600/60 dark:border-s-emerald-400/60",
  warning: "border-s-amber-600/70 dark:border-s-amber-400/70",
  negative: "border-s-red-600/70 dark:border-s-red-400/70",
  neutral: "border-s-slate-400/60 dark:border-s-slate-500/60",
};

// Reveal evidence before the browser follows the fragment. Modified clicks keep native link behavior.
function revealEvidence(event: React.MouseEvent<HTMLAnchorElement>, id: string) {
  if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  let details = document.getElementById(id)?.parentElement?.closest<HTMLDetailsElement>("details");
  while (details) {
    details.open = true;
    details = details.parentElement?.closest<HTMLDetailsElement>("details");
  }
}

export function DiagnosticsOverview() {
  const statuses = useDiagnosticSectionStatuses();
  const getStatus = (id: DiagnosticSectionId) => {
    const initial: DiagnosticSectionState = id === "object-storage" ? "unknown" : "pending";
    return statuses.get(id) ?? {
      state: initial, badge: diagnosticBadges[initial],
      note: id === "object-storage" ? "Readiness has not been checked." : undefined,
      attention: undefined,
    };
  };
  const attention = sections.flatMap(id => {
    const issue = getStatus(id).attention;
    return issue ? [{ id, message: issue.message, target: issue.target ?? id }] : [];
  });
  const hasUnverified = sections.some(id => unverifiedStates.has(getStatus(id).state));

  function tile(id: DiagnosticSectionId) {
    const { state, badge, note, attention: issue } = getStatus(id);
    const Icon = icons[state];
    const name = id === "maintenance" ? "Infrastructure updates" : diagnosticSections[id];
    const explanation = note ?? issue?.message ?? notes[state];
    return <li key={id} className="min-w-0">
      <a href={`#${id}`} aria-label={`${name}, ${badge.label}`} aria-describedby={explanation ? `overview-${id}-note` : undefined}
        className={`grid h-full content-start gap-1.5 rounded-md border border-s-2 border-border bg-background px-3 py-2.5 transition-colors hover:bg-muted/60 ${tileTones[badge.tone]} ${focus}`}>
        <span className="flex items-start justify-between gap-2 text-sm font-semibold leading-snug">
          <span className="min-w-0 wrap-anywhere">{name}</span><ArrowDown aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
        </span>
        <span><DiagnosticStatusBadge presentation={badge} icon={<Icon className="size-3 shrink-0" aria-hidden="true" />} /></span>
        {explanation && <span id={`overview-${id}-note`} className="text-xs leading-snug text-muted-foreground">{explanation}</span>}
      </a>
    </li>;
  }

  const overall = getStatus("overall");
  const OverallIcon = icons[overall.state];
  return <Panel className="mb-5 sm:p-5">
    <nav aria-labelledby="diagnostics-overview-heading" className="grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 id="diagnostics-overview-heading" className="text-lg font-semibold tracking-tight">System overview</h2>
        <a href="#overall" aria-label={`${diagnosticSections.overall}, ${overall.badge.label}`}
          className={`inline-flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-1 text-sm font-semibold hover:bg-muted/60 ${focus}`}>
          {diagnosticSections.overall}
          <DiagnosticStatusBadge presentation={overall.badge} icon={<OverallIcon className="size-3 shrink-0" aria-hidden="true" />} />
          <ArrowDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
        </a>
      </div>
      <div className="grid gap-2">
        <h3 className="text-sm font-semibold">Core services</h3>
        <ul className="grid gap-2 min-[360px]:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">{core.map(tile)}</ul>
      </div>
      <div className="grid gap-4 sm:grid-cols-3 sm:gap-2">
        <div className="grid content-start gap-2 sm:col-span-2">
          <h3 className="text-sm font-semibold">Additional capabilities</h3>
          <ul className="grid gap-2 min-[360px]:grid-cols-2">{additional.map(tile)}</ul>
        </div>
        <div className="grid content-start gap-2">
          <h3 className="text-sm font-semibold">Maintenance</h3>
          <ul>{tile("maintenance")}</ul>
        </div>
      </div>
      <div className="border-t border-border pt-3 text-sm" aria-live="polite">
        {attention.length ? <>
          <h3 className="font-semibold">Needs attention</h3>
          <ul className="mt-1.5 grid gap-x-4 gap-y-1.5 lg:grid-cols-2">
            {attention.map(({ id, message, target }) => <li key={id}>
              <a href={`#${target}`} onClick={event => revealEvidence(event, target)}
                className={`rounded-sm underline decoration-border underline-offset-3 hover:decoration-current ${focus}`}>
                <span className="font-medium">{diagnosticSections[id]}</span> <span className="text-muted-foreground">· {message}</span>
              </a>
            </li>)}
          </ul>
        </> : <p className="text-muted-foreground">{hasUnverified ? "No confirmed issues. Some checks are still unverified." : "No confirmed issues."}</p>}
      </div>
    </nav>
  </Panel>;
}
