"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { fileFailureCodes, type FileCommand, type FileDetail, type FileMetadata, type FilePage, type FileVersion } from "../adt-runtime/src/file-contract.ts";
import { fileHref, fileRequest, formatFileSize } from "@/lib/file-client";
import { FileUploadJobs, fileDrop, useFileUploads } from "./FilePicker";
import { buttonStyles } from "./Ui";

function UploadInput({ uploads, multiple, label }: { uploads: ReturnType<typeof useFileUploads>; multiple?: boolean; label: string }) {
  return <label className={`${buttonStyles.secondary} cursor-pointer focus-within:ring-2 focus-within:ring-ring`}>
    <input className="sr-only" type="file" aria-label={label} multiple={multiple} disabled={uploads.busy}
      onChange={event => { uploads.add(Array.from(event.target.files ?? [])); event.target.value = ""; }} />{label}
  </label>;
}
function VersionDisplay({ version }: { version: FileVersion }) {
  const [excerpt, setExcerpt] = useState("");
  const [error, setError] = useState("");
  const selection = { id: version.fileId, versionId: version.id };
  const extracted = version.hasText;
  return <div className="grid gap-2 text-sm">
    <p className="break-all font-medium">{version.filename} · {formatFileSize(version.size)} · {version.mediaType}</p>
    <p className="text-muted-foreground">{version.status} · {version.image ? "Image preview and native input" :
      ({ ready: "Text extracted", limited: "Extraction limited", failed: "Extraction failed", no_text: "No extractable text",
        pending: "Extraction pending", unsupported: "Download only" }[version.extraction])}</p>
    {version.failure && <p className="text-destructive">{fileFailureCodes[version.failure][1]}</p>}
    {version.status === "available" && <>
      <div className="flex flex-wrap gap-2">
        <a className={buttonStyles.secondary} href={fileHref(selection)}>Download</a>
        {version.image && <a className={buttonStyles.secondary} href={fileHref(selection, true)} target="_blank" rel="noreferrer">Open image preview</a>}
        {!version.image && extracted && <button className={buttonStyles.secondary} type="button" onClick={async () => {
          setError("");
          try {
            setExcerpt((await fileRequest<{ text: string }>(`?action=excerpt&id=${version.fileId}&versionId=${version.id}`)).text);
          } catch (error) { setError(error instanceof Error ? error.message : "Preview unavailable."); }
        }}>Preview text</button>}
      </div>
      {version.image && <>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="max-h-56 max-w-full rounded border border-border" src={fileHref(selection, true)} alt={version.filename} loading="lazy" />
      </>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {excerpt && <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded border border-border p-3">{excerpt}</pre>}
    </>}
    <details><summary>SHA-256 and source</summary><p className="break-all font-mono">{version.sha256}</p><p>{version.source}</p></details>
  </div>;
}
function MetadataEditor({ file, save, busy }: { file: FileDetail; save: (value: FileMetadata) => void; busy: boolean }) {
  return <form className="grid gap-2" onSubmit={event => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    save({ name: String(values.get("name")).trim(), description: String(values.get("description")).trim() || null,
      category: String(values.get("category")).trim() || null,
      tags: String(values.get("tags")).split(",").map(tag => tag.trim()).filter(Boolean) });
  }}>
    <label>Name<input name="name" className="adt-field" defaultValue={file.name} maxLength={200} required /></label>
    <label>Description<textarea name="description" className="adt-field" defaultValue={file.description ?? ""} maxLength={1000} /></label>
    <label>Category<input name="category" className="adt-field" defaultValue={file.category ?? ""} maxLength={48} /></label>
    <label>Tags, comma separated<input name="tags" className="adt-field" defaultValue={file.tags.join(", ")} maxLength={980} /></label>
    <button className={`${buttonStyles.secondary} justify-self-start`} disabled={busy} type="submit">Save metadata</button>
  </form>;
}
function FileDetailPanel({ file, actorId, changed, close }: { file: FileDetail; actorId: number; changed: () => void; close: () => void }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [discard, setDiscard] = useState<string>();
  const [recovery, setRecovery] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(timer);
  }, []);
  const [olderVersions, setOlderVersions] = useState<FileVersion[]>([]);
  const [olderOffset, setOlderOffset] = useState<number | null>();
  const versionBefore = olderOffset === undefined ? file.nextVersionBefore : olderOffset;
  async function loadVersions() {
    setBusy(true);
    setError("");
    try {
      const page = await fileRequest<FileDetail>(`?action=get&id=${file.id}&beforeVersion=${versionBefore}`);
      setOlderVersions(previous => [...previous, ...page.versions]);
      setOlderOffset(page.nextVersionBefore);
    } catch (error) { setError(error instanceof Error ? error.message : "Version history is unavailable."); }
    finally { setBusy(false); }
  }
  const uploads = useFileUploads("library", changed, file.id);
  const owner = file.creatorId === actorId;
  async function change(command: FileCommand) {
    setBusy(true);
    setError("");
    try {
      const result = await fileRequest<{ result?: "recovered" | "failed" | "deferred" }>("", command);
      if (command.action === "recover-upload") setRecovery(result.result === "recovered" ? "The upload was recovered." :
        result.result === "failed" ? "The upload could not be recovered. Retry the original upload, upload a replacement or discard this version." :
          "Storage could not confirm the upload. Try recovery again when the wait ends.");
      if (command.action === "discard-upload") {
        setDiscard(undefined);
        if (!file.current && !file.versions.some(version => version.id !== command.selection.versionId &&
          ["pending", "uploading", "uncertain", "available"].includes(version.status))) close();
        else setRecovery("The unpublished upload was discarded. Its object is scheduled for cleanup.");
      }
      if (command.action === "delete") close();
      changed();
    } catch (error) { setError(error instanceof Error ? error.message : "The file change could not be confirmed."); }
    finally { setBusy(false); }
  }
  return <aside className="adt-panel grid min-w-0 gap-4" aria-label="File details">
    <div className="flex items-center justify-between gap-2"><h2 className="min-w-0 break-all text-lg font-semibold">{file.name}</h2>
      <button className={buttonStyles.subtle} type="button" onClick={close}>Close</button></div>
    <p className="text-sm text-muted-foreground">GitHub user {file.creatorId} · {file.status}</p>
    {file.current && <VersionDisplay key={file.current.id} version={file.current} />}
    {file.status === "available" && file.current && <Link className={`${buttonStyles.primary} justify-self-start`}
      href={`/conversations?file=${file.id}&version=${file.current.id}`}>Attach to a Conversation</Link>}
    {recovery && <p role="status" className="text-sm">{recovery}</p>}
    {!!file.versions.length && <details open={file.versions.some(version => ["pending", "uploading", "uncertain", "failed"].includes(version.status)) || undefined}>
      <summary className="font-medium">Version history</summary>
      <ol className="grid gap-3 pt-3">{[...new Map([...olderVersions, ...file.versions].map(version => [version.id, version])).values()]
        .sort((left, right) => right.version - left.version).map(version => {
          const unconfirmed = version.status === "uploading" || version.status === "uncertain";
          const waiting = unconfirmed && Boolean(version.recoverAfter && new Date(version.recoverAfter).getTime() > now);
          const incomplete = unconfirmed || version.status === "failed" || version.status === "pending";
          const selection = { id: file.id, versionId: version.id };
          return <li className="border-t border-border pt-2" key={version.id}>
            <p className="text-xs text-muted-foreground">Version {version.version} · {new Date(version.createdAt).toLocaleString()}</p>
            <VersionDisplay version={version} />
            {owner && incomplete && <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
              {waiting && <p>Recovery is available after {new Date(version.recoverAfter!).toLocaleTimeString()}.</p>}
              {version.status === "failed" && <p>Retry from the original upload, or upload a replacement.</p>}
              {unconfirmed && !waiting && <button type="button" className={buttonStyles.secondary} disabled={busy}
                onClick={() => void change({ action: "recover-upload", selection })}>Recover upload</button>}
              {!waiting && (discard === version.id ? <>
                <button type="button" className={buttonStyles.danger} disabled={busy}
                  onClick={() => void change({ action: "discard-upload", selection })}>Confirm discard</button>
                <button type="button" className={buttonStyles.subtle} onClick={() => setDiscard(undefined)}>Cancel</button>
              </> : <button type="button" className={buttonStyles.subtle} disabled={busy || uploads.busy}
                onClick={() => setDiscard(version.id)}>Discard upload</button>)}
            </div>}
          </li>;
        })}</ol>
      {versionBefore != null && <button className={buttonStyles.subtle} type="button" disabled={busy} onClick={() => void loadVersions()}>Older versions</button>}
    </details>}
    {!!file.uses.length && <details><summary className="font-medium">Recent executions</summary>
      <ul className="grid gap-2 py-2">{file.uses.map(use => <li className="flex flex-wrap gap-2 text-sm" key={use.runId}>
        <Link className="underline" href={`/workflows/runs/${use.runId}`}>Run {use.runId.slice(0, 10)}</Link>
        {use.conversationId && <Link className="underline" href={`/conversations?conversation=${use.conversationId}`}>Conversation</Link>}
      </li>)}</ul></details>}
    {owner && <>
      <MetadataEditor key={file.revision} file={file} busy={busy} save={metadata =>
        void change({ action: "metadata", id: file.id, revision: file.revision, metadata })} />
      {(file.status === "available" || file.status === "failed") && <div><UploadInput uploads={uploads} label="Upload replacement" />
        <FileUploadJobs uploads={uploads} /></div>}
      <div className="flex flex-wrap gap-2">
        {(file.status === "available" || file.status === "archived") && <button className={buttonStyles.secondary} disabled={busy || uploads.busy} type="button"
          onClick={() => void change({ action: file.status === "archived" ? "restore" : "archive", id: file.id, revision: file.revision })}>
          {file.status === "archived" ? "Restore" : "Archive"}</button>}
        {(file.status === "archived" || file.status === "failed") && !file.uses.length && <button type="button" className={buttonStyles.danger}
          disabled={busy} onClick={() => setConfirm(true)}>Delete permanently</button>}
      </div>
      {confirm && <div className="rounded border border-border p-3">
        <p className="mb-2 text-sm">Permanently delete this file and its versions?</p>
        <div className="flex gap-2"><button type="button" className={buttonStyles.secondary} onClick={() => setConfirm(false)}>Cancel</button>
          <button type="button" className={buttonStyles.danger} disabled={busy} onClick={() =>
            void change({ action: "delete", id: file.id, revision: file.revision, confirm: true })}>Confirm deletion</button></div>
      </div>}
    </>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </aside>;
}

export function FileLibrary({ actorId, initialId }: { actorId: number; initialId?: string }) {
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState("modified");
  const [state, setState] = useState("active");
  const [media, setMedia] = useState("all");
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<FilePage>();
  const [id, setId] = useState(initialId);
  const [detail, setDetail] = useState<FileDetail>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const changed = useCallback(() => setRevision(value => value + 1), []);
  const uploads = useFileUploads("library", changed);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ q: query, sort, state, media, offset: String(offset) });
    void fileRequest<FilePage>(`?${params}`, undefined, controller.signal).then(value => {
      setPage(value); setError("");
    }, failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [query, media, sort, state, offset, revision]);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    void fileRequest<FileDetail>(`?action=get&id=${encodeURIComponent(id)}`, undefined, controller.signal).then(setDetail,
      failure => { if (!controller.signal.aborted) setError(failure.message); });
    return () => controller.abort();
  }, [id, revision]);
  return <div className={`grid items-start gap-4 ${id ? "xl:grid-cols-[minmax(0,3fr)_minmax(20rem,2fr)]" : ""}`}>
    <div className="grid min-w-0 gap-4">
      <section aria-label="File uploads" className="adt-panel grid gap-2 border-dashed" onDragOver={event => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }} onDrop={event => fileDrop(event, uploads.add)}>
        <div className="flex flex-wrap items-center gap-3"><UploadInput uploads={uploads} multiple label="Upload files" />
          <span className="text-sm text-muted-foreground">or drag files here · up to {formatFileSize(page?.maxFileBytes ?? 25 * 1024 ** 2)} per file</span></div>
        <FileUploadJobs uploads={uploads} />
      </section>
      <section className="adt-panel grid gap-3" aria-label="File catalogue">
        <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); setOffset(0); setQuery(search); }}>
          <label className="min-w-36 flex-1 text-sm">Search<input className="adt-field" value={search} onChange={event => setSearch(event.target.value)} maxLength={120} /></label>
          <button type="submit" className={buttonStyles.secondary}>Search</button>
          <label className="text-sm">Status<select className="adt-field" value={state} onChange={event => { setOffset(0); setState(event.target.value); }}>
            <option value="active">Active</option><option value="archived">Archived</option><option value="all">All</option>
          </select></label>
          <label className="text-sm">Type<select className="adt-field" value={media} onChange={event => { setOffset(0); setMedia(event.target.value); }}>
            <option value="all">All types</option><option value="image">Images</option><option value="document">Documents</option><option value="binary">Binary</option>
          </select></label>
          <label className="text-sm">Sort<select className="adt-field" value={sort} onChange={event => { setOffset(0); setSort(event.target.value); }}>
            <option value="modified">Last modified</option><option value="name">Name</option><option value="size">Size</option>
          </select></label>
        </form>
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {!page && !error && <p role="status">Loading files…</p>}
        {page && !page.files.length && <p className="text-sm text-muted-foreground">No files match these filters.</p>}
        {!!page?.files.length && <div className="overflow-x-auto"><table className="w-full text-left text-sm">
          <thead className="text-muted-foreground"><tr>{["Name", "Type", "Size", "Status", "Owner", "Modified"].map(label =>
            <th className="px-2 py-2 font-medium" scope="col" key={label}>{label}</th>)}</tr></thead>
          <tbody>{page.files.map(file => <tr className="border-t border-border" key={file.id}>
            <th scope="row" className="px-2 py-2 font-medium"><button className="text-left underline" type="button" onClick={() => setId(file.id)}>{file.name}</button></th>
            <td className="px-2 py-2">{file.current?.mediaType ?? "—"}</td><td className="whitespace-nowrap px-2 py-2">{file.current ? formatFileSize(file.current.size) : "—"}</td>
            <td className="px-2 py-2">{file.status}</td><td className="px-2 py-2">{file.creatorId}</td>
            <td className="whitespace-nowrap px-2 py-2">{new Date(file.modifiedAt).toLocaleDateString()}</td>
          </tr>)}</tbody>
        </table></div>}
        {(offset > 0 || page?.nextOffset != null) && <div className="flex gap-2">
          <button type="button" className={buttonStyles.secondary} disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 30))}>Previous</button>
          <button type="button" className={buttonStyles.secondary} disabled={page?.nextOffset == null} onClick={() => setOffset(page!.nextOffset!)}>Next</button>
        </div>}
      </section>
    </div>
    {id && detail?.id === id && <FileDetailPanel key={id} file={detail} actorId={actorId} changed={changed} close={() => setId(undefined)} />}
  </div>;
}
