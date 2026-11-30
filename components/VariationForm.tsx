"use client";

import { useRef, useState } from "react";
import { z } from "zod";
import Link from "next/link";
import {PendingButtonContent} from "@/components/PendingButtonContent";
import { unknownVariationErrorMessage, variationErrorMessage } from "@/lib/variation-errors";
import { hasPreview, safeGitHubUrl } from "@/lib/edit-ui";
import { apiErrorMessage, apiRequest, ApiRequestError } from "@/lib/api-request";
import {FormActions,Panel,buttonStyles} from "@/components/Ui";

const previewReceipt = {
  safeParse(value: unknown) {
    return hasPreview(value) ? { success: true, data: value } as const : { success: false } as const;
  },
};
const variationReceipt = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  commitUrl: z.string().transform(value => safeGitHubUrl(value, "commit")).pipe(z.string()),
});

export function VariationForm({ artifactId, defaultBody, defaultTitle }: { artifactId: string; defaultBody: string; defaultTitle: string }) {
  const savingRequest = useRef(false);
  const [title, setTitle] = useState(`${defaultTitle} Variation`);
  const [body, setBody] = useState(defaultBody);
  const [saving, setSaving] = useState(false);
  const [reconciliationRequired, setReconciliationRequired] = useState(false);
  const [message, setMessage] = useState("");
  const [preview, setPreview] = useState<unknown>();
  const [success, setSuccess] = useState<{ artifactUrl: string; commitUrl: string }>();

  const endpoint = `/api/artifacts/${encodeURIComponent(artifactId)}/variation`;
  const requestBody = () => ({
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, body }),
  });

  async function previewVariation() {
    setMessage("");
    setPreview(undefined);
    try {
      const data = await apiRequest(endpoint + "/preview", requestBody(), undefined, { readOnly: true, schema: previewReceipt });
      setPreview(data);
    } catch (error) {
      setMessage(apiErrorMessage(error, "The variation preview could not be loaded."));
    }
  }

  async function saveVariation() {
    if (savingRequest.current || reconciliationRequired) return;
    savingRequest.current = true;
    setSaving(true);
    setMessage("");
    try {
      const data = await apiRequest(endpoint, requestBody(), undefined, {
        expectedStatus: 201, schema: variationReceipt, maxBytes: 32_768,
      });
      setSuccess({ artifactUrl: `/artifacts/${encodeURIComponent(data.id)}`, commitUrl: data.commitUrl });
    } catch (error) {
      const unconfirmed = !(error instanceof ApiRequestError) || error.outcome === "unconfirmed";
      if (unconfirmed) setReconciliationRequired(true);
      const specific = error instanceof ApiRequestError && error.code === "mutation_uncertain" ? "The commit receipt is unavailable."
        : error instanceof ApiRequestError ? variationErrorMessage(error.code) : undefined;
      const check = "GitHub may have saved this change. Check the Artifact Library before submitting again.";
      setMessage(apiErrorMessage(error, unconfirmed ? check : unknownVariationErrorMessage, check,
        specific === unknownVariationErrorMessage ? undefined : specific));
    } finally {
      savingRequest.current = false;
      setSaving(false);
    }
  }

  return (
    <Panel>
      <div className="mb-4">
        <p className="text-sm font-semibold uppercase tracking-[0.25em] text-sky-700 dark:text-orange-300">Create variation</p>
        <h2 className="text-2xl font-bold text-slate-950 dark:text-slate-50">Create a variation</h2>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-300">Save a direct commit to the private artifact repository.</p>
      </div>
      <label className="mb-3 block text-sm font-semibold text-slate-700 dark:text-slate-200">
        Title
        <input value={title} onChange={(event) => setTitle(event.target.value)} className="adt-field mt-1" />
      </label>
      <label className="block text-sm font-semibold text-slate-700 dark:text-slate-200">
        Body
        <textarea value={body} onChange={(event) => setBody(event.target.value)} rows={12} className="adt-field mt-1 font-mono text-sm" />
      </label>
      <div className="mt-4"><FormActions feedback={message ? <p className="text-sm text-slate-600 dark:text-slate-300">{message}</p> : null}>
        <button disabled={saving} onClick={previewVariation} className={buttonStyles.secondary}>Preview</button>
        <button disabled={saving || reconciliationRequired} aria-busy={saving} onClick={saveVariation} className={buttonStyles.primary}>
          <PendingButtonContent pending={saving}>{saving ? "Saving…" : "Save variation"}</PendingButtonContent>
        </button>
      </FormActions></div>
      {reconciliationRequired ? <p className="mt-3 text-sm"><Link className="underline" href="/">Check the Artifact Library before starting another variation.</Link></p> : null}
      {success ? <div className="mt-4 rounded-xl bg-emerald-50 p-4 text-sm text-emerald-900"><strong>Variation saved</strong><div className="mt-2 flex gap-4"><a className="underline" href={success.artifactUrl}>View variation</a><a className="underline" href={success.commitUrl} target="_blank" rel="noreferrer">View GitHub commit</a></div></div> : null}
      {hasPreview(preview) ? <article className="mt-5 rounded-2xl border border-slate-200 p-5 dark:border-slate-700"><h3 className="text-xl font-bold">{preview.metadata.title}</h3><dl className="my-3 text-sm"><dt className="font-semibold">Source</dt><dd>{preview.metadata.sourceId}</dd><dt className="font-semibold">Tags</dt><dd>{preview.metadata.tags.join(", ") || "None"}</dd><dt className="font-semibold">Aliases</dt><dd>{preview.metadata.aliases.join(", ") || "None"}</dd></dl><div className="prose" dangerouslySetInnerHTML={{ __html: preview.bodyHtml }} /></article> : null}
    </Panel>
  );
}
