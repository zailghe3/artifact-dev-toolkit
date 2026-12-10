"use client";

import type { SkillGrant } from "../adt-runtime/src/skill-contract";

export function WorkflowSkillRestrictions({ skills, value, onChange }: {
  skills: SkillGrant[]; value: unknown; onChange: (value: { allowlist: string[] } | undefined) => void;
}) {
  const setting = value as { allowlist?: string[] } | undefined;
  const restricted = setting?.allowlist !== undefined;
  const chosen = setting?.allowlist ?? skills.map(skill => skill.id);
  if (!skills.length && !restricted) return null;
  return <fieldset className="grid gap-2 rounded-md border border-border p-3">
    <legend className="text-sm font-medium">Skill access for this block</legend>
    <label className="flex gap-2"><input type="checkbox" checked={restricted} onChange={event =>
      onChange(event.target.checked ? { allowlist: skills.map(skill => skill.id) } : undefined)} />Limit the Agent’s authorised Skills</label>
    {restricted && skills.map(skill => <label key={skill.id} className="flex gap-2">
      <input type="checkbox" disabled={skill.mandatory} checked={Boolean(skill.mandatory) || chosen.includes(skill.id)}
        onChange={event => onChange({ allowlist: event.target.checked ? [...chosen, skill.id] : chosen.filter(id => id !== skill.id) })} />
      {skill.id}{skill.mandatory && " (required)"}
    </label>)}
    {restricted && chosen.some(id => !skills.some(skill => skill.id === id)) && <p role="alert">A restricted Skill is no longer authorised. Toggle the limit to reset it.</p>}
  </fieldset>;
}
