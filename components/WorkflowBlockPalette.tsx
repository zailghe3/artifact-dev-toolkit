"use client";

import { useId, useState } from "react";
import { ChevronDown, PanelLeftClose, PanelLeftOpen, Plus, Search } from "lucide-react";
import { Sheet, SheetContent, SheetTrigger } from "@/components/ui/sheet";
import { buttonStyles } from "@/components/Ui";
import { workflowBlockPresentation, workflowPaletteBlocks, workflowPaletteCategories } from "@/components/WorkflowGraphNodeStyles";
import type { ReusableWorkflow } from "@/lib/workflow-editor-state";

const blocks = workflowPaletteBlocks();
export const workflowBlockDragType = "application/x-adt-workflow-block";

export type PaletteBlock = { type: string; version: number; managed?: boolean };
type PaletteProps = {
  add: (block: PaletteBlock) => boolean;
  unavailable: (block: PaletteBlock) => string | undefined;
  offerManagedAgent: boolean;
  reusableWorkflows: readonly ReusableWorkflow[];
  reusableWorkflowId: string;
  setReusableWorkflowId: (id: string) => void;
};

export function WorkflowBlockPalette({ children, ...props }: PaletteProps & { children: React.ReactNode }) {
  const [expanded, setExpanded] = useState(true);
  const [mobileOpen, setMobileOpen] = useState(false);
  const paletteId = useId();
  return <>
    <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
      <SheetTrigger className={`${buttonStyles.secondary} w-fit lg:hidden`}><Plus aria-hidden="true" /> Add block</SheetTrigger>
      <SheetContent title="Add Workflow block" closeLabel="Close block palette">
        <h2 className="border-b border-border px-4 py-4 pr-14 text-sm font-semibold">Add block</h2>
        <PaletteContents {...props} add={block => {
          const added = props.add(block);
          if (added) setMobileOpen(false);
          return added;
        }} />
      </SheetContent>
    </Sheet>
    <div className="workflow-graph-scroll-gutter flex h-[clamp(23rem,64dvh,52rem)] min-w-0 gap-2">
      <aside className={`hidden shrink-0 flex-col overflow-hidden rounded-lg border border-border bg-muted/30 lg:flex ${expanded ? "w-52" : "w-11"}`}
        aria-label="Workflow block palette">
        <div className="flex shrink-0 items-center justify-between border-b border-border">
          {expanded && <h2 className="px-3 text-sm font-semibold">Add block</h2>}
          <button type="button" className={`${buttonStyles.subtle} size-10 justify-center p-0`}
            aria-label={expanded ? "Collapse block palette" : "Expand block palette"} aria-expanded={expanded} aria-controls={paletteId}
            onClick={() => setExpanded(value => !value)}>
            {expanded ? <PanelLeftClose aria-hidden="true" /> : <PanelLeftOpen aria-hidden="true" />}
          </button>
        </div>
        <div id={paletteId} className={`min-h-0 flex-1 ${expanded ? "flex" : "hidden"}`}>
          <PaletteContents {...props} draggable />
        </div>
      </aside>
      {children}
    </div>
  </>;
}

function PaletteContents({ add, unavailable, offerManagedAgent, reusableWorkflows, reusableWorkflowId, setReusableWorkflowId, draggable = false }:
  PaletteProps & { draggable?: boolean }) {
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const entries = blocks.flatMap(block => block.type === "agent" && offerManagedAgent
    ? [block, { ...block, label: "Managed Agent", managed: true, description: "Add a publish-eligible Codex Runner Agent." }]
    : [block]);
  const matches = entries.filter(entry => `${entry.label} ${entry.description} ${entry.category}`.toLowerCase().includes(query));
  const prefix = useId();
  return <div className="min-h-0 w-full overflow-y-auto overscroll-contain p-2">
    <label className="relative mb-2 block">
      <span className="sr-only">Search blocks</span>
      <Search className="pointer-events-none absolute top-1/2 left-2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
      <input type="search" className="adt-field pl-7 text-sm" value={search} placeholder="Search blocks" onChange={event => setSearch(event.target.value)} />
    </label>
    {matches.length === 0 && <p className="px-1 text-sm text-muted-foreground">No matching blocks.</p>}
    {workflowPaletteCategories.map(category => {
      const group = matches.filter(entry => entry.category === category);
      if (!group.length) return null;
      return <details key={`${category}:${Boolean(query)}`} open className="group mb-1.5">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded px-1 py-1 text-sm font-medium focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
          <ChevronDown className="size-3.5 -rotate-90 group-open:rotate-0" aria-hidden="true" />{category}
        </summary>
        <ul className="mt-1 grid gap-1">
          {group.map(entry => {
            const managed = "managed" in entry && entry.managed;
            const block = { type: entry.type, version: entry.version, ...(managed ? { managed: true } : {}) };
            const reason = unavailable(block);
            const key = `${entry.type}-${entry.version}${managed ? "-managed" : ""}`;
            const reasonId = `${prefix}-${key}`;
            const { icon: Icon, color } = workflowBlockPresentation(entry.type);
            return <li key={key}>
              {entry.type === "subworkflow" && reusableWorkflows.length > 0 && <label className="mb-1 block text-xs text-muted-foreground">
                Reusable Workflow
                <select className="adt-field" value={reusableWorkflowId} onChange={event => setReusableWorkflowId(event.target.value)}>
                  {reusableWorkflows.map(workflow => <option key={workflow.id} value={workflow.id}>{workflow.name}</option>)}
                </select>
              </label>}
              <button type="button" aria-label={`Add ${entry.label} block`} aria-describedby={reason ? reasonId : undefined}
                title={entry.description} disabled={Boolean(reason)} draggable={draggable && !reason}
                onClick={() => add(block)}
                onDragStart={event => {
                  if (!draggable || reason) return;
                  event.dataTransfer.setData(workflowBlockDragType, key);
                  event.dataTransfer.effectAllowed = "copy";
                }}
                className={`adt-workflow-tile flex min-h-11 w-full items-center lg:min-h-9 gap-2 rounded-md border px-2 py-1.5 text-left text-xs font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:opacity-55 ${color}`}>
                <Icon className="size-4 shrink-0" aria-hidden="true" />{entry.label}
              </button>
              {reason && <p id={reasonId} className="px-1 pt-1 text-xs text-muted-foreground">{reason}</p>}
            </li>;
          })}
        </ul>
      </details>;
    })}
  </div>;
}

export function draggedWorkflowBlock(key: string): PaletteBlock | undefined {
  if (key === "agent-1-managed") return { type: "agent", version: 1, managed: true };
  return blocks.find(block => `${block.type}-${block.version}` === key);
}
