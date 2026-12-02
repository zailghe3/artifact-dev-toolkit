"use client";

import Link from "next/link";
import { FilePlus2, Paperclip, X } from "lucide-react";
import { useRef, useState, type DragEvent } from "react";
import { MAX_IMAGE_BYTES, MAX_TURN_FILES, MAX_TURN_FILE_BYTES, MAX_TURN_IMAGE_BYTES, type FilePage, type FileReservation, type FileVersion } from "../adt-runtime/src/file-contract.ts";
import { fileHref, fileRequest, formatFileSize, selectVersion, uploadLibraryFile, type SelectedFile } from "@/lib/file-client";
import { buttonStyles } from "./Ui";

type UploadJob = { file: File; id: string; progress: number; error?: string; done?: boolean; reservation?: FileReservation };
export function useFileUploads(source: "library" | "conversation", complete: (version: FileVersion) => void, fileId?: string) {
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const running = useRef(false);
  function update(id: string, change: Partial<UploadJob>) {
    setJobs(previous => previous.map(job => job.id === id ? { ...job, ...change } : job));
  }
  async function upload(items: UploadJob[]) {
    if (running.current || !items.length) return;
    running.current = true;
    try {
      for (const job of items) {
        update(job.id, { error: undefined, progress: 0 });
        try {
          const version = await uploadLibraryFile(job.file, job.id, source, progress => update(job.id, { progress }), fileId, reservation => update(job.id, { reservation }));
          update(job.id, { done: true, progress: 100 });
          complete(version);
        } catch (error) { update(job.id, { error: error instanceof Error ? error.message : "The upload failed." }); }
      }
    } finally { running.current = false; }
  }
  function add(files: File[]) {
    if (running.current || !files.length) return;
    const items = files.map(file => ({ file, id: crypto.randomUUID(), progress: 0 }));
    setJobs(previous => [...previous.filter(job => !job.done), ...items]);
    void upload(items);
  }
  return { jobs: jobs.filter(job => !job.done), add, retry: (job: UploadJob) => { void upload([job]); },
    discard: (job: UploadJob) => setJobs(previous => previous.filter(item => item !== job)),
    busy: jobs.some(job => !job.error && !job.done) };
}

export function FileUploadJobs({ uploads }: { uploads: ReturnType<typeof useFileUploads> }) {
  if (!uploads.jobs.length) return null;
  return <ul className="grid gap-1 text-sm" aria-label="File uploads">{uploads.jobs.map(job => <li key={job.id} className="flex flex-wrap items-center gap-2">
    <span>{job.file.name}</span>
    {job.error ? <><span role="alert" className="text-destructive">{job.error}</span>
      <button type="button" className={buttonStyles.subtle} disabled={uploads.busy} onClick={() => uploads.retry(job)}>Retry</button>
      <button type="button" className={buttonStyles.subtle} onClick={() => uploads.discard(job)}>Remove</button>
      {job.reservation && <Link href={`/files?file=${job.reservation.id}`} target="_blank" rel="noreferrer"
        className={buttonStyles.subtle}>Open upload in Files</Link>}</> :
      <><progress aria-label={`Uploading ${job.file.name}`} max={100} value={job.progress} />
        <span>{job.progress === 100 ? "Verifying and extracting…" : `${job.progress}%`}</span></>}
  </li>)}</ul>;
}

export function selectFileError(files: SelectedFile[]) {
  if (files.length > MAX_TURN_FILES || files.reduce((sum, file) => sum + file.size, 0) > MAX_TURN_FILE_BYTES)
    return "Use up to eight files and 50 MiB in total.";
  const images = files.filter(file => file.image);
  if (images.some(file => file.size > MAX_IMAGE_BYTES) || images.reduce((sum, file) => sum + file.size, 0) > MAX_TURN_IMAGE_BYTES)
    return "Images can be up to 4 MiB each and 12 MiB in total.";
  if (files.some(file => !file.image && !file.extracted)) return "Remove the files without supported images or extracted text before sending.";
  return "";
}
export function fileDrop(event: DragEvent, add: (files: File[]) => void) {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  add(Array.from(event.dataTransfer.files));
}
export function SelectedFiles({ files, remove, disabled }: { files: SelectedFile[]; remove?: (id: string) => void; disabled?: boolean }) {
  if (!files.length) return null;
  return <ul className="flex flex-wrap gap-1.5" aria-label="Attachments">
    {files.map(file => <li key={file.id} className="flex max-w-full items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs">
      {file.image ? <a href={fileHref(file, true)} target="_blank" rel="noreferrer" className="shrink-0" aria-label={`Preview ${file.filename}`}>
        {/* The authenticated endpoint validates and serves the original image. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={fileHref(file, true)} alt="" loading="lazy" className="size-8 rounded object-cover" /></a> :
        <Paperclip size={14} aria-hidden="true" />}
      <a href={fileHref(file)} title={file.mediaType} className="min-w-0 truncate underline">{file.filename}</a>
      <span className="shrink-0 text-muted-foreground">{formatFileSize(file.size)}</span>
      {remove && <button type="button" disabled={disabled} aria-label={`Remove ${file.filename}`} onClick={() => remove(file.id)}><X size={15} /></button>}
    </li>)}
  </ul>;
}

export function FilePicker({ files, select, remove, uploads, disabled }: { files: SelectedFile[]; select: (file: SelectedFile) => void;
  remove: (id: string) => void; uploads: ReturnType<typeof useFileUploads>; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<FilePage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function search(value: string, offset = 0) {
    setBusy(true);
    setError("");
    try {
      setPage(await fileRequest<FilePage>(`?q=${encodeURIComponent(value)}&offset=${offset}`));
    } catch (error) { setError(error instanceof Error ? error.message : "Files could not be loaded."); }
    finally { setBusy(false); }
  }
  return <div className="grid gap-1.5">
    <SelectedFiles files={files} remove={remove} disabled={disabled} />
    <FileUploadJobs uploads={uploads} />
    <div className="flex flex-wrap gap-1.5">
      <label className={`${buttonStyles.subtle} cursor-pointer focus-within:ring-2 focus-within:ring-ring`}>
        <input type="file" className="sr-only" multiple disabled={disabled || uploads.busy} aria-label="Upload attachments"
          onChange={event => { uploads.add(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
        <FilePlus2 size={16} aria-hidden="true" /> Upload files
      </label>
      <button type="button" className={buttonStyles.subtle} disabled={disabled} aria-expanded={open}
        onClick={() => { setOpen(!open); if (!open) void search(query); }}>Browse Files</button>
    </div>
    {open && <div className="grid gap-2 rounded-md border border-border p-2">
      <div className="flex gap-2"><input className="adt-field" placeholder="Search files" aria-label="Search files" value={query}
        onChange={event => setQuery(event.target.value)} onKeyDown={event => {
          if (event.key === "Enter") { event.preventDefault(); void search(query); }
        }} /><button type="button" className={buttonStyles.secondary} disabled={busy} onClick={() => void search(query)}>Search</button></div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {busy && <p role="status">Loading files…</p>}
      {page && !busy && <ul className="max-h-44 overflow-y-auto text-sm">{page.files.filter(file => file.current).map(file =>
        <li key={file.id}><button type="button" className={`${buttonStyles.subtle} w-full justify-start`}
          disabled={disabled || files.some(item => item.id === file.id)} onClick={() => { select(selectVersion(file.current!)); setOpen(false); }}>
          {file.name} <span className="text-muted-foreground">{formatFileSize(file.current!.size)}</span>
        </button></li>)}</ul>}
      {page?.nextOffset != null && <button type="button" className={buttonStyles.subtle} disabled={busy}
        onClick={() => void search(query, page.nextOffset!)}>Next page</button>}
    </div>}
  </div>;
}
