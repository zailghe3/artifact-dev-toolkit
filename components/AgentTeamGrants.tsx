"use client";

import { useState } from "react";

export type TeamCandidate = { id: string; name: string; description: string; execution: string; available: boolean };

export function AgentTeamGrants({ candidates, value, onChange, supported, agentId }: {
  candidates: TeamCandidate[];
  value: string[];
  onChange: (ids: string[]) => void;
  supported: boolean;
  agentId: string;
}) {
  const [query, setQuery] = useState("");
  const options = candidates.filter(agent => agent.id !== agentId && !value.includes(agent.id) &&
    [agent.name,agent.id,agent.description,agent.execution].some(text => text.toLowerCase().includes(query.trim().toLowerCase())));
  return <fieldset className="grid gap-3 rounded border p-3">
    <legend className="font-semibold">Authorised team</legend>
    {supported ? <p className="text-sm">The Agent can choose to delegate to these specialists during a Run.</p> :
      <p role="status">The selected connection cannot lead an authorised team.</p>}
    {value.length > 0 && <ul className="grid gap-2">{value.map(id => {
      const agent = candidates.find(candidate => candidate.id === id);
      return <li key={id} className="flex items-start justify-between gap-3">
        <div><strong>{agent?.name ?? id}</strong>{agent && <span> · {agent.execution}</span>}
          {agent?.description && <p className="text-sm">{agent.description}</p>}
          {!agent?.available && <p role="status" className="text-sm">This team member is unavailable.</p>}
        </div>
        <button type="button" className="adt-button adt-button-secondary" onClick={() => onChange(value.filter(member => member !== id))}>
          Remove <span className="sr-only">{agent?.name ?? id}</span>
        </button>
      </li>;
    })}</ul>}
    {supported && value.length < 8 && <>
      <label>Find an Agent<input className="adt-field" type="search" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <label>Add team member<select className="adt-field" value="" onChange={event => {
        if (event.target.value) onChange([...value,event.target.value]);
      }}>
        <option value="">{options.length ? "Select an Agent" : "No matching Agents"}</option>
        {options.map(agent => <option key={agent.id} value={agent.id} disabled={!agent.available}>
          {agent.name} · {agent.execution}{agent.available ? "" : " (unavailable)"}
        </option>)}
      </select></label>
    </>}
  </fieldset>;
}
