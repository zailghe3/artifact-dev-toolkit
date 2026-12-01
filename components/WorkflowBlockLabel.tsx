import { workflowBlockPresentation } from "@/components/WorkflowGraphNodeStyles";

export function WorkflowBlockLabel({ type, children }: { type: string; children: React.ReactNode }) {
  const { icon: Icon } = workflowBlockPresentation(type);
  return <strong className="inline-flex items-center gap-1.5">
    <Icon aria-hidden="true" className="size-4 shrink-0" />
    {children}
  </strong>;
}
