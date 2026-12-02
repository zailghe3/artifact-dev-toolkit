"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition, type FormEvent } from "react";
import { buttonStyles } from "@/components/Ui";
import { ApiRequestError, apiErrorMessage, apiRequest } from "@/lib/api-request";

export function AdvisorWorkflowSelector({ workflowId, revision, workflows }: {
  workflowId: string;
  revision: number;
  workflows: { id: string; name: string }[];
}) {
  const router = useRouter();
  const [refreshing, refresh] = useTransition();
  const [draft, setDraft] = useState({ revision, workflowId });
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed?: boolean }>();
  const value = draft.revision === revision ? draft.workflowId : workflowId;
  const busy = saving || refreshing;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || value === workflowId || !workflows.some(workflow => workflow.id === value)) return;
    setSaving(true);
    setNotice(undefined);
    try {
      await apiRequest("/api/advisor/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workflowId: value, revision }),
      });
      setNotice({ text: "Advisor Workflow saved." });
      refresh(() => router.refresh());
    } catch (error) {
      if (error instanceof ApiRequestError && error.status === 409 && error.code === "advisor_settings_conflict") {
        setNotice({ text: "Someone changed the Advisor configuration. Settings is loading the latest selection.", failed: true });
        refresh(() => router.refresh());
      } else {
        setNotice({ text: apiErrorMessage(error, "The Advisor Workflow could not be saved."), failed: true });
      }
    } finally {
      setSaving(false);
    }
  }

  return <form onSubmit={save} className="space-y-2">
    <label className="block max-w-lg text-sm font-medium">
      Advisor Workflow
      <select className="adt-field" value={value} disabled={busy || !workflows.length}
        onChange={event => { setDraft({ revision, workflowId: event.target.value }); setNotice(undefined); }}>
        {!workflows.some(workflow => workflow.id === workflowId) &&
          <option value={workflowId} disabled>{workflowId} (unavailable)</option>}
        {workflows.map(workflow => <option key={workflow.id} value={workflow.id}>{workflow.name} ({workflow.id})</option>)}
      </select>
    </label>
    <button type="submit" className={buttonStyles.primary} disabled={busy || value === workflowId}>
      {saving ? "Saving…" : "Save Workflow"}
    </button>
    {notice && <p role={notice.failed ? "alert" : "status"} className="text-sm">{notice.text}</p>}
  </form>;
}
