"use client";

import { useEffect, useState, type FormEvent } from "react";
import { z } from "zod";
import { githubUserIdSchema, toolPermission, type ToolPermission, type ToolPermissionEdit } from "@/adt-runtime/src/tool-permissions-contract";
import { buttonStyles } from "@/components/Ui";
import { LocalizedTime } from "@/components/LocalizedTime";
import { apiErrorMessage, apiRequest } from "@/lib/api-request";

const recordSchema = z.object({
  canManage: z.boolean(), recovery: z.boolean(),
  grants: z.array(z.object({ githubId: githubUserIdSchema, login: z.string(), role: toolPermission })),
  audit: z.array(z.object({ id: z.number(), actorId: githubUserIdSchema.nullable(), subjectId: githubUserIdSchema,
    login: z.string(), role: toolPermission, granted: z.boolean(), createdAt: z.string() })),
});
const labels: Record<ToolPermission, string> = {
  approver: "Tool approval", operator: "Tool reconciliation and file maintenance",
  policy_admin: "Tool policy administration", knowledge_maintainer: "Knowledge index maintenance",
  permission_admin: "Permission administration",
};

export function PermissionSettings({ actor }: { actor: { githubId: number; login: string } }) {
  const [record, setRecord] = useState<z.infer<typeof recordSchema>>();
  const [login, setLogin] = useState("");
  const [role, setRole] = useState<ToolPermission>("approver");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void apiRequest("/api/settings/permissions", { signal: controller.signal }, undefined, { schema: recordSchema }).then(setRecord)
      .catch(value => { if (!controller.signal.aborted) setError(apiErrorMessage(value, "Permission settings are unavailable.")); });
    return () => controller.abort();
  }, [loadAttempt]);

  async function edit(change: ToolPermissionEdit) {
    if (pending || !record?.canManage) return;
    setPending(true);
    setError("");
    try {
      const saved = await apiRequest("/api/settings/permissions", { method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify(change) }, undefined, { schema: recordSchema });
      setRecord(saved);
      if (change.granted) setLogin("");
    } catch (value) {
      setError(apiErrorMessage(value, "The permission assignment could not be changed."));
    } finally { setPending(false); }
  }

  function grant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void edit({ subject: { login }, role, granted: true });
  }

  const administrators = new Set(record?.grants.filter(grant => grant.role === "permission_admin").map(grant => grant.githubId));

  return <section id="permissions" className="adt-panel scroll-mt-20">
    <h2 className="text-lg font-semibold">Repository permissions</h2>
    {error && <p role="alert" className="mt-2 text-sm">{error}</p>}
    {!record && error && <button type="button" className={buttonStyles.secondary + " mt-2"} onClick={() => {
      setError("");
      setLoadAttempt(attempt => attempt + 1);
    }}>Retry loading permissions</button>}
    {!record && !error && <p role="status" className="mt-2 text-sm">Loading permissions…</p>}
    {record && !record.canManage && <p className="mt-2 text-sm">A permission administrator can view and change assignments for this repository.</p>}
    {record?.canManage && <div className="mt-3 grid gap-4 text-sm">
      <p className="text-muted-foreground">{record.recovery
        ? "Your infrastructure recovery access lets you assign operational capabilities to yourself and delegate permission administration to others."
        : "You can manage operational capabilities for other users. Your own assignments and those of permission administrators require a recovery administrator."}</p>
      <form onSubmit={grant} className="flex flex-wrap items-end gap-2">
        <label className="grid gap-1">GitHub username
          <input className="rounded border bg-background p-2" value={login} required maxLength={39} onChange={event => setLogin(event.target.value)} />
        </label>
        <label className="grid gap-1">Capability
          <select className="rounded border bg-background p-2" value={role}
            onChange={event => setRole(toolPermission.parse(event.target.value))}>
            {toolPermission.options.filter(value => value !== "permission_admin" || record.recovery)
              .map(value => <option key={value} value={value}>{labels[value]}</option>)}
          </select>
        </label>
        {record.recovery && role !== "permission_admin" && <button type="button" className={buttonStyles.secondary}
          disabled={pending} onClick={() => setLogin(actor.login)}>Use my GitHub username</button>}
        <button type="submit" className={buttonStyles.primary} disabled={pending}>Grant permission</button>
      </form>
      {record.grants.length ? <ul className="grid gap-2">{record.grants.map(grant => <li key={`${grant.githubId}:${grant.role}`}
        className="flex flex-wrap items-center justify-between gap-2 border-b pb-2">
        <span><strong>{grant.login}</strong> (GitHub ID {grant.githubId}) · {labels[grant.role]}</span>
        {(grant.githubId === actor.githubId ? record.recovery && grant.role !== "permission_admin"
          : record.recovery || !administrators.has(grant.githubId)) && <button type="button" className={buttonStyles.secondary}
          aria-label={`Revoke ${labels[grant.role]} from ${grant.login}`} disabled={pending}
          onClick={() => void edit({ subject: { githubId: grant.githubId }, role: grant.role, granted: false })}>Revoke</button>}
      </li>)}</ul> : <p>No permissions have been assigned.</p>}
      {record.audit.length > 0 && <details><summary>Recent permission changes</summary>
        <ul className="mt-2 space-y-2">{record.audit.map(change => <li key={change.id}>
          <LocalizedTime value={change.createdAt} /> · {change.actorId === null ? "Legacy migration" : `GitHub ID ${change.actorId}`}
          {" · "}{change.granted ? "Granted" : "Revoked"} {labels[change.role]} for {change.login} ({change.subjectId})
        </li>)}</ul>
      </details>}
    </div>}
  </section>;
}
