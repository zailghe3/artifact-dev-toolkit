"use client";
import { apiErrorMessage, apiRequest, ApiRequestError, invalidApiResponse } from "@/lib/api-request";
import Link from "next/link";
import { useState } from "react";
import type { Artifact } from "@/lib/artifact-repository";
import { hasPreview, lifecycleErrorMessage, safeArtifactHref, safeGitHubUrl } from "@/lib/edit-ui";
import { canonicalEditorSnapshot, directDeletionCompleted, directWriteCompleted, editorDeletionSnapshot, editorRequestAllowed, initialEditorLifecycle, liveEditorValuesAreDirty, normalizeEditorValues, suggestedArtifactId, validatedCanonicalEditorSnapshot, type CanonicalEditorSnapshot } from "@/lib/artifact-editor-helpers";
import { TagCombobox } from "@/components/TagCombobox";
import type { TagSuggestion } from "@/lib/tag-suggestions";
import {PendingButtonContent} from "@/components/PendingButtonContent";
import { deletionConfirmation } from "@/lib/deletion-ui";
import { FormActions, Panel, buttonStyles } from "@/components/Ui";

function ValueList({ label, values, onChange }: { label: string; values: string[]; onChange: (values: string[]) => void }) { const [next, setNext] = useState(""); return <fieldset className="mt-4"><legend className="text-sm font-semibold">{label}</legend><div className="mt-2 flex flex-wrap gap-2">{values.map((value) => <button type="button" key={value} onClick={() => onChange(values.filter((item) => item !== value))} className={buttonStyles.subtle} aria-label={`Remove ${value}`}>{value} ×</button>)}</div><div className="mt-2 flex gap-2"><input value={next} onChange={(e) => setNext(e.target.value)} className="adt-field" /><button type="button" className={buttonStyles.secondary} onClick={() => { onChange(normalizeEditorValues([...values, next])); setNext(""); }}>Add</button></div></fieldset>; }

type Result = { localHref?: string; commitUrl?: string; deletedId?: string; recoveryUrl?: string };
export function ArtifactEditor({ artifact, currentFileSha, tagSuggestions = [], tagSuggestionsUnavailable = false }: { artifact?: Artifact; currentFileSha?: string; tagSuggestions?: TagSuggestion[]; tagSuggestionsUnavailable?: boolean }) {
  const creating = !artifact; const [title, setTitle] = useState(artifact?.title ?? ""); const [description, setDescription] = useState(artifact?.description ?? ""); const [id, setId] = useState(artifact?.id ?? ""); const [manualId, setManualId] = useState(false); const [type, setType] = useState<Artifact["type"]>(artifact?.type ?? "prompt"); const [body, setBody] = useState(artifact?.body ?? ""); const [tags, setTags] = useState(artifact?.tags ?? []); const [aliases, setAliases] = useState(artifact?.aliases ?? []); const [busy, setBusy] = useState<false|"preview"|"save"|"delete">(false); const [message, setMessage] = useState(""); const [messageOwner,setMessageOwner]=useState<"preview"|"save"|"delete">("save"); const [confirming, setConfirming] = useState(false); const [preview, setPreview] = useState<unknown>(); const [result, setResult] = useState<Result>(); const [lifecycle, setLifecycle] = useState(() => initialEditorLifecycle(currentFileSha, artifact?.title)); const [persistedEditor, setPersistedEditor] = useState<CanonicalEditorSnapshot | undefined>(() => artifact ? canonicalEditorSnapshot(artifact) : undefined);
  const metadata = { id, title, description, type, tags, aliases, ...(artifact?.sourceId ? { sourceId: artifact.sourceId } : {}), ...(artifact?.createdAt ? { createdAt: artifact.createdAt } : {}) };
  const [reconciliationRequired, setReconciliationRequired] = useState(false);
  function requireReconciliation() { setReconciliationRequired(true); setMessage(lifecycleErrorMessage("mutation_uncertain")); }
  const deletionSnapshot = artifact ? editorDeletionSnapshot(lifecycle, artifact) : undefined;
  const deletionCopy = deletionSnapshot ? deletionConfirmation(deletionSnapshot) : undefined;
  const hasUnsavedChanges = persistedEditor ? liveEditorValuesAreDirty({ title, description, tags, aliases, body }, persistedEditor) : false;
  type ArtifactWrite = { artifactId?: string; commitUrl?: string; fileSha?: string; canonicalTitle?: string; canonicalEditor?: CanonicalEditorSnapshot };
  function reportWriteFailure(failure: unknown, kind: "preview" | "save" | "delete") {
    setPreview(undefined);
    const message=apiErrorMessage(failure,kind==="preview"?"The Artifact could not be previewed.":lifecycleErrorMessage("mutation_uncertain"),"Refresh the library and check GitHub before submitting again.");
    if(kind!=="preview"&&(!(failure instanceof ApiRequestError)||failure.outcome==="unconfirmed")){
      requireReconciliation();
      if(!message.includes("GitHub may have saved"))setMessage(`GitHub may have saved this change. ${message}`);
    }else setMessage(message);
    if (failure instanceof ApiRequestError && failure.recoveryBranch) setResult({ recoveryUrl: failure.recoveryBranch });
  }
  async function operation(kind: "preview" | "save") {
    if (busy || kind === "save" && reconciliationRequired || !editorRequestAllowed(lifecycle, kind)) return;
    setBusy(kind); setMessageOwner(kind); setMessage(""); setResult(undefined);
    const previewing = kind === "preview";
    const endpoint = previewing ? creating ? "/api/artifacts/preview" : `/api/artifacts/${encodeURIComponent(id)}/preview` :
      creating ? "/api/artifacts" : `/api/artifacts/${encodeURIComponent(id)}`;
    try {
      const data = await apiRequest<ArtifactWrite>(endpoint, {
        method: previewing || creating ? "POST" : "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ metadata, body, ...(lifecycle.activeFileSha ? { currentFileSha: lifecycle.activeFileSha } : {}) }),
      }, undefined, { maxBytes: 2_097_152, readOnly: previewing });
      if (previewing) {
        if (!hasPreview(data)) throw invalidApiResponse(undefined);
        setPreview(data); return;
      }
      const localHref = safeArtifactHref(data?.artifactId), commitUrl = safeGitHubUrl(data?.commitUrl, "commit");
      const nextLifecycle = directWriteCompleted(lifecycle, data?.fileSha, data?.canonicalTitle, creating);
      const canonicalEditor = validatedCanonicalEditorSnapshot(data?.canonicalEditor);
      if (!localHref || !commitUrl || !nextLifecycle || !canonicalEditor) throw invalidApiResponse(undefined, true);
      setLifecycle(nextLifecycle); setTitle(canonicalEditor.title); setDescription(canonicalEditor.description ?? "");
      setTags(canonicalEditor.tags); setAliases(canonicalEditor.aliases); setBody(canonicalEditor.body); setPersistedEditor(canonicalEditor);
      setPreview(undefined); setResult({ localHref, commitUrl });
    } catch (failure) { reportWriteFailure(failure, kind); }
    finally { setBusy(false); }
  }
  async function remove() {
    setResult(undefined);
    if (!confirming || busy || reconciliationRequired || !artifact || !deletionSnapshot || !editorRequestAllowed(lifecycle, "delete")) return;
    setBusy("delete"); setMessageOwner("delete"); setMessage("");
    try {
      const data = await apiRequest<ArtifactWrite>(`/api/artifacts/${encodeURIComponent(deletionSnapshot.id)}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ currentFileSha: deletionSnapshot.currentFileSha }),
      }, undefined, { maxBytes: 16_384 });
      const commitUrl = safeGitHubUrl(data?.commitUrl, "commit");
      if (!commitUrl || data?.artifactId !== deletionSnapshot.id) throw invalidApiResponse(undefined, true);
      setResult({ deletedId: data.artifactId, commitUrl });
      setLifecycle(current => directDeletionCompleted(current)); setConfirming(false);
    } catch (failure) { reportWriteFailure(failure, "delete"); }
    finally { setBusy(false); }
  }
  return <Panel>{reconciliationRequired ? <p className="mt-3 text-sm"><Link className="underline" href="/">Check the Artifact Library before making another change.</Link></p> : null}<p className="text-sm text-slate-600 dark:text-slate-300">Changes use the exact revision you loaded.</p>
    {!lifecycle.completedCreation && !lifecycle.deleted ? <><label className="mt-4 block text-sm font-semibold">Title<input value={title} onChange={(e) => { setTitle(e.target.value); setPreview(undefined); setResult(undefined); if (creating) setId(suggestedArtifactId(e.target.value, manualId, id)); }} className="adt-field mt-1" /></label>
    <label className="mt-4 block text-sm font-semibold">Description<textarea maxLength={2000} value={description} onChange={(e) => { setDescription(e.target.value); setPreview(undefined); setResult(undefined); }} className="adt-field mt-1" /></label>{creating ? <><label className="mt-4 block text-sm font-semibold">Stable ID<input value={id} onChange={(e) => { setManualId(true); setId(e.target.value); setPreview(undefined); setResult(undefined); }} className="adt-field mt-1" /></label><label className="mt-4 block text-sm font-semibold">Type<select value={type} onChange={(e) => { setType(e.target.value as Artifact["type"]); setPreview(undefined); setResult(undefined); }} className="adt-field mt-1">{["prompt","snippet","template","app-idea"].map((value) => <option key={value}>{value}</option>)}</select></label></> : <dl className="mt-4 grid gap-2 rounded-xl bg-slate-50 p-4 text-sm dark:bg-slate-950"><div><dt className="font-semibold">ID</dt><dd>{artifact.id}</dd></div><div><dt className="font-semibold">Type</dt><dd>{artifact.type}</dd></div>{artifact.sourceId ? <div><dt className="font-semibold">Source artifact</dt><dd>{artifact.sourceId}</dd></div> : null}{artifact.createdAt ? <div><dt className="font-semibold">Created</dt><dd>{String(artifact.createdAt)}</dd></div> : null}</dl>}
    <TagCombobox label="Tags" selected={tags} suggestions={tagSuggestions} unavailableMessage={tagSuggestionsUnavailable ? "Existing tag suggestions are temporarily unavailable. You can still add a new tag." : undefined} onChange={(values) => { setTags(values); setPreview(undefined); setResult(undefined); }} /><ValueList label="Aliases" values={aliases} onChange={(values) => { setAliases(values); setPreview(undefined); setResult(undefined); }} /><label className="mt-4 block text-sm font-semibold">Markdown body<textarea rows={16} value={body} onChange={(e) => { setBody(e.target.value); setPreview(undefined); setResult(undefined); }} className="adt-field mt-1 font-mono text-sm" /></label>
    <div className="mt-5"><FormActions label="Artifact actions" danger={artifact ? <button disabled={Boolean(busy) || reconciliationRequired} onClick={() => setConfirming(true)} className={buttonStyles.danger}>Delete</button> : undefined} feedback={messageOwner!=="delete"&&message?<p role="alert">{message}</p>:null}><button disabled={Boolean(busy)} aria-busy={busy==="preview"} onClick={() => operation("preview")} className={buttonStyles.secondary}><PendingButtonContent pending={busy==="preview"}>{busy==="preview"?"Previewing…":"Preview"}</PendingButtonContent></button><button disabled={Boolean(busy) || reconciliationRequired} aria-busy={busy==="save"} onClick={() => operation("save")} className={buttonStyles.primary}><PendingButtonContent pending={busy==="save"}>{busy==="save" ? "Saving…" : creating ? "Create artifact" : "Save changes"}</PendingButtonContent></button></FormActions></div></> : null}
    {result ? <div className="mt-4 rounded-xl bg-emerald-50 p-4 text-emerald-950">{result.deletedId ? <p>Deleted artifact <strong>{result.deletedId}</strong>. <a href={result.commitUrl} target="_blank" rel="noreferrer" className="underline">View commit</a> · <Link href="/" className="underline">Back to library</Link></p> : result.localHref ? <p>Saved. <Link href={result.localHref} className="underline">View artifact</Link> · <a href={result.commitUrl} target="_blank" rel="noreferrer" className="underline">View commit</a></p> : null}{result.recoveryUrl ? <a href={result.recoveryUrl} className="underline">View recovery branch</a> : null}</div> : null}
    {hasPreview(preview) ? <article className="mt-5 rounded-xl border p-4"><h2 className="text-2xl font-bold">{preview.metadata.title}</h2><p className="mt-2">{preview.metadata.description}</p><p>ID: {preview.metadata.id} · Type: {preview.metadata.type}</p><p>Tags: {preview.metadata.tags.join(", ") || "None"} · Aliases: {preview.metadata.aliases.join(", ") || "None"}</p>{artifact?.sourceId ? <p>Source: {artifact.sourceId}</p> : null}{artifact?.createdAt ? <p>Created: {String(artifact.createdAt)}</p> : null}<div className="mt-3" dangerouslySetInnerHTML={{ __html: preview.bodyHtml }} /></article> : null}
    {confirming && artifact && deletionCopy ? <div role="alertdialog" aria-modal="true" aria-labelledby="delete-title" className="mt-5 rounded-lg border border-red-300 p-4"><h2 id="delete-title" className="font-bold">{deletionCopy.heading}</h2><p className="mt-2 text-sm">{deletionCopy.description}</p>{hasUnsavedChanges ? <p className="mt-2 text-sm font-semibold">Unsaved edits are not included. This action applies to the currently saved artifact.</p> : null}<div className="mt-3 flex gap-3"><button autoFocus disabled={Boolean(busy)} onClick={() => setConfirming(false)} className={buttonStyles.secondary}>Cancel</button><button disabled={Boolean(busy) || reconciliationRequired} aria-busy={busy==="delete"} onClick={remove} className={buttonStyles.danger}><PendingButtonContent pending={busy==="delete"}>{busy==="delete"?"Deleting…":"Confirm deletion"}</PendingButtonContent></button></div>{messageOwner==="delete"&&message?<p role="alert" className="mt-3">{message}</p>:null}</div> : null}
  </Panel>;
}
