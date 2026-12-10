"use client";

import { useState } from "react";
import { apiRequest, apiErrorMessage } from "@/lib/api-request";
import type { SkillSummary } from "@/lib/skill-repository";
import { SKILL_GRANT_LIMIT, type SkillGrant } from "../adt-runtime/src/skill-contract";
import { buttonStyles } from "./Ui";

export function AgentSkillGrants({ value, onChange, supported }: {
  value: SkillGrant[]; onChange: (value: SkillGrant[]) => void; supported: boolean;
}) {
  const [catalogue, setCatalogue] = useState<SkillSummary[]>();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function load() {
    setBusy(true); setMessage("");
    try { setCatalogue((await apiRequest<{ skills: SkillSummary[] }>("/api/skills")).skills); }
    catch (error) { setMessage(apiErrorMessage(error, "Skills could not be loaded.")); }
    finally { setBusy(false); }
  }
  return <fieldset className="grid gap-2 rounded border p-3">
    <legend className="font-bold">Authorised Skills</legend>
    {!supported && <p role="alert">This connection cannot use Skills. Remove the grants or choose a compatible connection.</p>}
    {value.map(skill => {
      const current = catalogue?.find(item => item.id === skill.id);
      return <div key={skill.id} className="grid gap-1 rounded border p-2">
        <strong>{skill.id}</strong><code className="break-all text-xs">{skill.revision}</code>
        <label className="flex gap-2"><input type="checkbox" checked={Boolean(skill.mandatory)} disabled={!supported}
          onChange={event => onChange(value.map(item => item.id === skill.id ? { ...item, mandatory: event.target.checked ? true : undefined } : item))} />Required at execution</label>
        {catalogue && !current && <p role="alert">This package is missing or invalid.</p>}
        {current && current.revision !== skill.revision && <div className="grid gap-1">
          <p>New revision available. Review the package before granting it.</p>
          <a className="underline" href={`/artifacts/skills/${skill.id}`} target="_blank" rel="noreferrer">Review {skill.id}</a>
          <button className={buttonStyles.secondary} type="button" disabled={!supported}
            onClick={() => onChange(value.map(item => item.id === skill.id ? { ...item, revision: current.revision } : item))}>Grant current revision</button>
        </div>}
        <button className={buttonStyles.subtle} type="button" onClick={() => onChange(value.filter(item => item.id !== skill.id))}>Remove {skill.id}</button>
      </div>;
    })}
    {supported && <>
      <button type="button" className={buttonStyles.secondary} disabled={busy} onClick={() => void load()}>{busy ? "Loading…" : catalogue ? "Refresh Skills" : "Browse Skills"}</button>
      {catalogue && <label>Grant another Skill<select value="" className="adt-field" disabled={value.length >= SKILL_GRANT_LIMIT} onChange={event => {
        const skill = catalogue.find(item => item.id === event.target.value);
        if (skill) onChange([...value, { id: skill.id, revision: skill.revision }]);
      }}><option value="">Select a package</option>{catalogue.filter(item => !value.some(grant => grant.id === item.id)).map(item => <option key={item.id} value={item.id}>{item.id} · {item.description}</option>)}</select></label>}
    </>}
    {message && <p role="alert">{message}</p>}
  </fieldset>;
}
