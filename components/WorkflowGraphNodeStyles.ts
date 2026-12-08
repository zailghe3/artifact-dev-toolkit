import {
  Bot, CheckCircle, ClipboardEdit, FileText, GitBranch, GitMerge, GitPullRequest, Layers3,
  Library, ListChecks, MessageSquare, Monitor, Workflow,
} from "lucide-react";
import { workflowBlockRegistry } from "@/lib/workflow-block-registry";

export const workflowPaletteCategories = [
  "Execution", "Flow control", "Human interaction", "Presentation", "Proposals", "Publication",
] as const;

const blue = "border-sky-400/80 bg-sky-50 text-sky-950 dark:border-sky-500 dark:bg-sky-950 dark:text-sky-100";
const teal = "border-teal-400/80 bg-teal-50 text-teal-950 dark:border-teal-500 dark:bg-teal-950 dark:text-teal-100";
const amber = "border-amber-400/80 bg-amber-50 text-amber-950 dark:border-amber-500 dark:bg-amber-950 dark:text-amber-100";
const violet = "border-violet-400/80 bg-violet-50 text-violet-950 dark:border-violet-500 dark:bg-violet-950 dark:text-violet-100";
const human = "border-orange-400/80 bg-orange-50 text-orange-950 dark:border-orange-500 dark:bg-orange-950 dark:text-orange-100";
const indigo = "border-indigo-400/80 bg-indigo-50 text-indigo-950 dark:border-indigo-500 dark:bg-indigo-950 dark:text-indigo-100";
const mauve = "border-fuchsia-400/80 bg-fuchsia-50 text-fuchsia-950 dark:border-fuchsia-500 dark:bg-fuchsia-950 dark:text-fuchsia-100";
const green = "border-emerald-400/80 bg-emerald-50 text-emerald-950 dark:border-emerald-500 dark:bg-emerald-950 dark:text-emerald-100";

// Keep graphical defaults and identity beside the registry's labels and descriptions.
const presentation = {
  agent: { category: "Execution", color: blue, icon: Bot, versions: [1] },
  subworkflow: { category: "Execution", color: teal, icon: Workflow },
  condition: { category: "Flow control", color: amber, icon: GitBranch },
  "select-output": { category: "Flow control", color: teal, icon: FileText },
  join: { category: "Flow control", color: violet, icon: GitMerge },
  approval: { category: "Human interaction", color: human, icon: CheckCircle },
  "human-decision": { category: "Human interaction", color: human, icon: ListChecks },
  "human-input": { category: "Human interaction", color: human, icon: MessageSquare, versions: [1, 2] },
  "human-edit": { category: "Human interaction", color: human, icon: ClipboardEdit },
  "display-output": { category: "Presentation", color: indigo, icon: Monitor },
  "knowledge-proposal": { category: "Proposals", color: mauve, icon: Library },
  "improvement-proposal": { category: "Proposals", color: mauve, icon: Layers3 },
  "artifact-proposal": { category: "Proposals", color: mauve, icon: FileText },
  "publish-github-pr": { category: "Publication", color: green, icon: GitPullRequest },
} satisfies Record<string, {
  category: typeof workflowPaletteCategories[number];
  color: string;
  icon: typeof Bot;
  versions?: number[];
}>;

export type WorkflowGraphNodeKind = keyof typeof presentation;

export function workflowBlockPresentation(type: string) {
  if (!Object.hasOwn(presentation, type)) throw new Error(`Missing presentation for Workflow block ${type}`);
  return presentation[type as WorkflowGraphNodeKind];
}

export function workflowPaletteBlocks() {
  const versions = new Map<string, number[]>();
  for (const { type, version } of workflowBlockRegistry.metadata()) {
    versions.set(type, [...(versions.get(type) ?? []), version]);
  }
  return [...versions].flatMap(([type, registered]) => {
    const style = workflowBlockPresentation(type);
    const available = "versions" in style ? style.versions : [Math.max(...registered)];
    return available.map(version => ({
      type, version, ...style, ...workflowBlockRegistry.resolve(type, version).ui,
    }));
  });
}

export function workflowGraphNodeClass(kind: WorkflowGraphNodeKind, missing = false) {
  return `min-w-44 rounded-lg border-2 p-3 ${workflowBlockPresentation(kind).color}${missing ? " outline-2 outline-offset-2 outline-red-600 dark:outline-red-400" : ""}`;
}
