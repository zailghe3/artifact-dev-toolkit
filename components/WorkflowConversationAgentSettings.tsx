"use client";

import { executionOverrideFields, type ExecutionOverrideField } from "../adt-runtime/src/conversation-execution-contract";

const labels: Record<ExecutionOverrideField, string> = {
  model: "Model", reasoningEffort: "Reasoning effort", verbosity: "Verbosity", tools: "Tool selection", skills: "Skill selection", delegation: "Authorised team selection",
};

export function WorkflowConversationAgentSettings({ visibility, allowed, onChange }: {
  visibility: unknown; allowed: unknown; onChange: (values: Record<string, unknown>) => void;
}) {
  const eligible = Array.isArray(allowed) ? allowed as ExecutionOverrideField[] : [];
  return <fieldset className="grid gap-2 rounded-md border border-border p-3">
    <legend className="px-1 text-sm font-medium">Conversation settings</legend>
    <label>Response visibility<select className="adt-field" value={String(visibility ?? "")}
      onChange={event => onChange({ responseVisibility: event.target.value || undefined })}>
      <option value="">Auto</option><option value="visible">Show Agent output</option><option value="hidden">Hide provisional Agent output</option>
    </select></label>
    <p className="text-sm text-muted-foreground">Allow overrides for this Agent node.</p>
    <div className="flex flex-wrap gap-3">{executionOverrideFields.map(field => <label key={field} className="flex items-center gap-1 text-sm">
      <input type="checkbox" checked={eligible.includes(field)} onChange={event => onChange({
        executionOverrides: event.target.checked ? [...eligible, field] : eligible.filter(value => value !== field),
      })} />{labels[field]}
    </label>)}</div>
  </fieldset>;
}
