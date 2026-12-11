"use client";

import { ChevronDown, ChevronRight, GitBranch } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { buttonStyles } from "@/components/Ui";
import { LocalizedTime } from "@/components/LocalizedTime";
import { useWorkflowEvidence } from "@/components/useWorkflowEvidence";
import { conversationRequest } from "@/lib/conversation-client";
import { isTerminalTurn } from "@/lib/conversation-types";
import { compareActivityPosition } from "@/lib/workflow-evidence-window";
import type { ActivityCursor, RunActivity, RunActivityPage } from "@/lib/workflow-run-activity";
import type { RunStatus } from "@/lib/workflow-storage";

const waits: Record<string, string> = {
  decision: "Waiting for a decision", input: "Waiting for an answer", edit: "Waiting for confirmed text",
  approval: "Waiting for Workflow approval", tool: "Waiting for sensitive tool approval",
};
const stateLabels: Record<string, string> = {
  queued: "Queued", running: "Running", completed: "Completed", failed: "Failed", cancelled: "Cancelled",
  abandoned: "Stopped before completion", superseded: "Superseded", resuming: "Response recorded",
  approved: "Tool call approved", rejected: "Tool call rejected", expired: "Tool approval expired",
};

function duration(from?: string, to?: string) {
  if (!from || !to) return;
  const ms = Math.max(0, Date.parse(to) - Date.parse(from));
  if (ms < 1_000) return "<1 s";
  const seconds = Math.floor(ms / 1_000);
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

function ActivityRow({ entry }: { entry: RunActivity }) {
  const label = entry.state === "waiting" ? waits[entry.interactionKind ?? ""] ?? "Waiting for a human response"
    : stateLabels[entry.state] ?? entry.state;
  const elapsed = duration(entry.startedAt, entry.interactionKind ? entry.respondedAt ?? entry.completedAt : entry.completedAt);
  const route = entry.route && (entry.blockType === "approval" ? { approve: "Approve", revise: "Request revision", reject: "Reject" }[entry.route]
    : entry.route);
  const meta = [entry.iteration && entry.iteration > 1 ? `Visit ${entry.iteration}` : undefined,
    entry.attempt && entry.attempt > 1 ? `Attempt ${entry.attempt}` : undefined,
    entry.parallel ? "Parallel branch" : undefined,
    route ? `Route ${route}` : undefined,
    entry.providerState ? codexActivityLabels[entry.providerState] : undefined,
    entry.conditionError ? entry.conditionError.replaceAll("_"," ") : undefined,
    elapsed ? `${entry.interactionKind ? "Waited " : ""}${elapsed}` : undefined].filter(Boolean);
  return <li className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1 border-b border-border py-2 last:border-0">
    <div className="min-w-0">
      <p className="break-words text-sm font-medium">{entry.name}</p>
      <p className="text-xs text-muted-foreground">{[label, ...meta].join(" · ")}</p>
      {!!entry.skills?.length && <ul className="mt-1 text-xs text-muted-foreground" aria-label="Skill activity">{entry.skills.map(skill => <li key={skill.id}>
        {skill.id} <code title={skill.revision}>{skill.revision.slice(0, 12)}</code> · {skill.required ? "Required" : skill.selected ? "Selected" : "Available"}
        {skill.observations.includes("discovered") && " · Discovered"}
        {skill.observations.some(mode => mode !== "resource" && mode !== "discovered") && " · Instructions loaded"}{skill.observations.includes("resource") && " · Resource read"}
      </li>)}</ul>}
    </div>
    <span className="text-xs text-muted-foreground"><LocalizedTime value={entry.at} /></span>
  </li>;
}

const codexActivityLabels:Record<string,string> = {
  codex_resources_prepared:"ADT resources prepared",
  codex_tool_waiting:"Waiting for a tool decision",
  codex_tool_proposed:"Governed tool proposed",
  codex_tool_result_submitted:"Tool result submitted",
  codex_tool_status_unavailable:"Checking tool status",
  codex_collection_pending:"Collecting deliverables",
  codex_collection_failed:"Deliverable registration incomplete",
  codex_collection_recoverable:"Deliverables available for recovery if retained",
  codex_collection_lost:"Original deliverables unavailable",
  codex_collection_complete:"Deliverable collection complete",
};

const activityUrl = (runId: string, before?: ActivityCursor) => {
  const query = new URLSearchParams({ view: "activity" });
  if (before) { query.set("beforeAt", before.at); query.set("beforeId", before.id); }
  return `/api/workflow-runs/${runId}/evidence?${query}`;
};
const activityPosition = (entry: RunActivity): ActivityCursor => ({ at: entry.at, id: entry.id });

export function WorkflowRunActivity({ runId, status, showRunLink }: { runId: string; status: RunStatus; showRunLink?: boolean }) {
  const panel = useId();
  const active = !isTerminalTurn(status);
  const [expanded, setExpanded] = useState<boolean>();
  const open = expanded ?? active;
  const viewed = useRef(false);
  const load = useCallback((before: ActivityCursor | undefined, signal: AbortSignal) =>
    conversationRequest<RunActivityPage>(activityUrl(runId, before), { signal }), [runId]);
  const { window, pending, error, loadEarlier, refresh } = useWorkflowEvidence(undefined, load, activityPosition, compareActivityPosition);
  const entries = [...(window?.entries ?? [])].sort((a,b) => compareActivityPosition(b,a));

  useEffect(() => {
    if (!open) {
      if (!active && viewed.current) refresh();
      return;
    }
    viewed.current = true;
    refresh();
    if (active) {
      const timer = setInterval(() => { if (document.visibilityState !== "hidden") refresh(); }, 2_000);
      return () => clearInterval(timer);
    }
  }, [active, open, refresh]);

  const Chevron = open ? ChevronDown : ChevronRight;
  return <div className="rounded-lg border border-border px-2">
    <div className="flex flex-wrap items-center justify-between gap-x-2">
      <button type="button" aria-controls={panel} aria-expanded={open} onClick={() => setExpanded(!open)}
        className={`${buttonStyles.subtle} min-w-0 shrink justify-start px-1.5 text-left text-sm`}>
        <Chevron className="size-4 shrink-0" aria-hidden="true" />
        <span>Workflow activity{window?.head.completed ? ` · ${window.head.completed} completed` : ""}</span>
      </button>
      {showRunLink && <Link href={`/workflows/runs/${runId}`} className={`${buttonStyles.subtle} ml-auto gap-1.5 px-2 text-xs`}>
        <GitBranch className="size-3.5" aria-hidden="true" />Run details
      </Link>}
    </div>
    <div id={panel} hidden={!open} className="px-1.5 pb-2">
      {error && <p role="alert" className="text-sm text-destructive">{error}
        <button type="button" className={buttonStyles.subtle} onClick={() => refresh()}>Refresh</button></p>}
      {!entries.length && !error && <p className="py-2 text-xs text-muted-foreground">
        {window ? "No block activity has been recorded." : "Loading activity…"}
      </p>}
      <ol>{entries.map(entry => <ActivityRow key={entry.id} entry={entry} />)}</ol>
      {window?.before && <button type="button" className={buttonStyles.subtle} disabled={pending} onClick={loadEarlier}>
        {pending ? "Loading…" : "Load earlier activity"}
      </button>}
    </div>
  </div>;
}
