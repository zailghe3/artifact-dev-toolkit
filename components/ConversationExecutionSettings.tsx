"use client";

import { SKILL_TOOL, skillInitialPolicyMessages } from "../adt-runtime/src/skill-contract";

import { apiErrorMessage } from "@/lib/api-request";
import { useState } from "react";
import { executionOverridesSchema, type ExecutionOverride } from "../adt-runtime/src/conversation-execution-contract";
import { openAIReasoningEfforts, openAIVerbosities } from "../adt-runtime/src/openai-model-policy";
import type { ConversationTarget } from "../adt-runtime/src/conversation-contract";
import type { ExecutionOption } from "@/lib/conversation-execution";
import { conversationRequest, jsonTurnRequest } from "@/lib/conversation-client";
import { buttonStyles } from "./Ui";

function AgentSettings({ option, value, change }: {
  option: ExecutionOption; value: ExecutionOverride; change: (value: ExecutionOverride) => void;
}) {
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const chosenTools = value.tools ?? option.tools;
  const availableSkills = option.skills ?? [];
  const selectedSkills = value.skills?.selected ?? [];
  const skillInitialConflict = option.skillInitialConflict ??
    (value.tools && !value.tools.includes(SKILL_TOOL) ? "skill_initial_tool_disabled" : undefined);
  const isSelected = (id: string, revision: string) => selectedSkills.some(item => item.id === id && item.revision === revision);
  const limitSkills = value.skills?.allowlist !== undefined;
  function changeSkills(selected: NonNullable<ExecutionOverride["skills"]>["selected"], limited = limitSkills) {
    change({ ...value, skills: selected.length || limited ? { selected,
      ...(limited ? { allowlist: availableSkills.filter(skill => skill.mandatory || selected.some(item => item.id === skill.id)).map(skill => skill.id) } : {}) } : undefined });
  }
  const modelList = `adt-models-${option.nodeId}`;
  async function listModels() {
    setLoading(true);
    setError("");
    try {
      const result = await conversationRequest<{ models: string[] }>(
        `/api/workflow-connections/${encodeURIComponent(option.connectionKey)}/models`, jsonTurnRequest({ connectionType: option.adapter }));
      setModels(result.models);
    } catch (failure) { setError(apiErrorMessage(failure, "Models could not be loaded.")); }
    finally { setLoading(false); }
  }
  return <fieldset className="grid min-w-0 gap-2 rounded-md border border-border p-2">
    <legend className="px-1 text-sm font-medium">{option.name} · {option.nodeId}</legend>
    {option.eligible.includes("model") && <div className="flex flex-wrap items-end gap-2">
      <label className="min-w-36 flex-1">Model<input className="adt-field" maxLength={120} placeholder={option.model ?? "Connection default"}
        value={value.model ?? ""} list={modelList} onChange={event => change({ ...value, model: event.target.value || undefined })} /></label>
      <datalist id={modelList}>{models.map(model => <option key={model} value={model} />)}</datalist>
      <button type="button" className={buttonStyles.subtle} disabled={loading} onClick={() => void listModels()}>
        {loading ? "Loading models…" : "Load models"}
      </button>
    </div>}
    {option.eligible.includes("reasoningEffort") && <label>Reasoning effort<select className="adt-field" value={value.reasoningEffort ?? ""}
      onChange={event => change({ ...value, reasoningEffort: (event.target.value || undefined) as ExecutionOverride["reasoningEffort"] })}>
      <option value="">{option.reasoningEffort ?? "Agent default"}</option>
      {openAIReasoningEfforts.map(item => <option key={item}>{item}</option>)}
    </select></label>}
    {option.eligible.includes("verbosity") && <label>Verbosity<select className="adt-field" value={value.verbosity ?? ""}
      onChange={event => change({ ...value, verbosity: (event.target.value || undefined) as ExecutionOverride["verbosity"] })}>
      <option value="">{option.verbosity ?? "Agent default"}</option>{openAIVerbosities.map(item => <option key={item}>{item}</option>)}
    </select></label>}
    {option.eligible.includes("tools") && option.tools.length > 0 && <fieldset className="max-h-32 space-y-1 overflow-auto">
      <legend>Available tools</legend>{option.tools.map(tool => <label className="flex gap-2 wrap-anywhere" key={tool}>
        <input type="checkbox" checked={chosenTools.includes(tool)} onChange={event => change({
          ...value, tools: event.target.checked ? [...chosenTools, tool] : chosenTools.filter(value => value !== tool),
        })} />{tool}
      </label>)}
    </fieldset>}
    {option.eligible.includes("delegation") && option.team?.length ? <fieldset>
      <legend>Available specialists</legend>{option.team.map(id => <label key={id} className="flex gap-2">
        <input type="checkbox" checked={(value.delegation?.allowlist ?? option.team)?.includes(id)} onChange={event => {
          const selected = value.delegation?.allowlist ?? option.team ?? [];
          const allowlist = event.target.checked ? [...selected,id] : selected.filter(item => item !== id);
          change({...value,delegation:{...value.delegation,allowlist}});
        }} />{id}
      </label>)}
    </fieldset> : null}
    {option.eligible.includes("skills") && <fieldset className="grid gap-1">
      <legend>Skills to load</legend>
      {skillInitialConflict && <p className="text-sm">{skillInitialPolicyMessages[skillInitialConflict]}</p>}
      {availableSkills.map(skill => <label key={skill.id} className="flex gap-2">
        <input type="checkbox" disabled={skill.mandatory || Boolean(skillInitialConflict && !isSelected(skill.id, skill.revision))}
          checked={Boolean(skill.mandatory) || isSelected(skill.id, skill.revision)}
          onChange={event => changeSkills(event.target.checked ? [...selectedSkills.filter(item => item.id !== skill.id), { id: skill.id, revision: skill.revision }] : selectedSkills.filter(item => item.id !== skill.id))} />
        {skill.id}{skill.mandatory && " (required)"}
      </label>)}
      <label className="flex gap-2"><input type="checkbox" checked={limitSkills}
        onChange={event => changeSkills(selectedSkills, event.target.checked)} />Limit access to required and selected Skills</label>
      {selectedSkills.some(item => !availableSkills.some(skill => skill.id === item.id && skill.revision === item.revision)) && <p role="alert">A saved selection is no longer available. Reset settings to clear it.</p>}
    </fieldset>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </fieldset>;
}

export function ConversationExecutionSettings({ target, values, persist, disabled }: {
  target: ConversationTarget; values: ExecutionOverride[]; persist: (values: ExecutionOverride[]) => Promise<void> | void; disabled?: boolean;
}) {
  const [options, setOptions] = useState<ExecutionOption[]>();
  const [draft, setDraft] = useState<ExecutionOverride[]>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function load() {
    if (options) return;
    try { setOptions(await conversationRequest<ExecutionOption[]>(
      `/api/conversations/settings?${new URLSearchParams(target)}`)); }
    catch (failure) { setError(apiErrorMessage(failure, "Settings could not be loaded.")); }
  }
  async function save(input: ExecutionOverride[]) {
    const parsed = executionOverridesSchema.safeParse(input);
    if (!parsed.success) { setError("Check the model and settings for each node."); return; }
    setBusy(true); setError("");
    try { await persist(parsed.data); setDraft(undefined); }
    catch (failure) { setError(apiErrorMessage(failure, "Settings could not be saved.")); }
    finally { setBusy(false); }
  }
  const current = draft ?? values;
  return <details className="text-sm" onToggle={event => { if (event.currentTarget.open) void load(); }}>
    <summary className="cursor-pointer text-muted-foreground">Execution settings{values.length ? ` · ${values.length} configured` : ""}</summary>
    <div className="mt-2 space-y-2 rounded-md border border-border p-2">
      {!options && !error && <p role="status">Loading settings…</p>}
      {options?.length === 0 && <p className="text-muted-foreground">This target uses its configured settings.</p>}
      {options?.map(option => <AgentSettings option={option} key={option.nodeId}
        value={current.find(item => item.nodeId === option.nodeId) ?? { nodeId: option.nodeId }}
        change={value => setDraft([...current.filter(item => item.nodeId !== value.nodeId),
          ...(Object.entries(value).some(([key, setting]) => key !== "nodeId" && setting !== undefined) ? [value] : [])])} />)}
      {(draft || values.length > 0) && <div className="flex gap-2">
        <button type="button" className={buttonStyles.secondary} disabled={busy || disabled || !draft} onClick={() => void save(current)}>Apply settings</button>
        <button type="button" className={buttonStyles.subtle} disabled={busy || disabled} onClick={() => void save([])}>Reset settings</button>
      </div>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  </details>;
}
