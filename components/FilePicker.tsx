"use client";

import Link from "next/link";
import * as Dialog from "@radix-ui/react-dialog";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { FolderOpen, Paperclip, Upload, X } from "lucide-react";
import { useRef, useState, type DragEvent } from "react";
import { MAX_FILE_BYTES, MAX_IMAGE_BYTES, MAX_TURN_FILES, MAX_TURN_FILE_BYTES, MAX_TURN_IMAGE_BYTES, type FilePage, type FileReservation, type FileVersion } from "../adt-runtime/src/file-contract.ts";
import { fileHref, fileRequest, formatFileSize, selectVersion, uploadLibraryFile, type SelectedFile } from "@/lib/file-client";
import { buttonStyles } from "./Ui";

type UploadJob = { file: File; id: string; progress?: number; error?: string; reservation?: FileReservation };
export function useFileUploads(source: "library" | "conversation", complete: (version: FileVersion) => void, fileId?: string) {
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const queue = useRef<UploadJob[]>([]);
  const running = useRef(false);
  function update(id: string, change: Partial<UploadJob>) {
    setJobs(previous => previous.map(job => job.id === id ? { ...job, ...change } : job));
  }
  async function upload() {
    if (running.current) return;
    running.current = true;
    try {
      while (queue.current.length) {
        const job = queue.current.shift()!;
        update(job.id, { progress: 0 });
        try {
          const version = await uploadLibraryFile(job.file, job.id, source, progress => update(job.id, { progress }), fileId, reservation => update(job.id, { reservation }));
          setJobs(previous => previous.filter(item => item.id !== job.id));
          complete(version);
        } catch (error) { update(job.id, { error: error instanceof Error ? error.message : "The upload failed." }); }
      }
    } finally { running.current = false; }
  }
  function add(files: File[]) {
    if (!files.length) return;
    const items = files.map(file => ({ file, id: crypto.randomUUID() }));
    setJobs(previous => [...previous, ...items]);
    queue.current.push(...items);
    void upload();
  }
  function retry(job: UploadJob) {
    if (running.current) return;
    update(job.id, { error: undefined });
    queue.current.push(job);
    void upload();
  }
  function discard(job: UploadJob) {
    if (!job.error && !queue.current.some(item => item.id === job.id)) return;
    queue.current = queue.current.filter(item => item.id !== job.id);
    setJobs(previous => previous.filter(item => item.id !== job.id));
  }
  return { jobs, add, retry, discard, busy: jobs.some(job => !job.error) };
}

export function FileUploadJobs({ uploads, compact = false }: { uploads: ReturnType<typeof useFileUploads>; compact?: boolean }) {
  if (!uploads.jobs.length) return null;
  return <ul className={compact ? "flex flex-wrap gap-1.5 text-xs" : "grid gap-1 text-sm"} aria-label="File uploads">{uploads.jobs.map(job =>
    <li key={job.id} className={`flex max-w-full flex-wrap items-center gap-x-2 gap-y-0.5 ${compact ? "rounded-md border border-border px-2 py-1" : ""}`}>
    <span className="min-w-0 wrap-anywhere">{job.file.name}</span>
    {job.error ? <><span role="alert" className="text-destructive">{job.error}
      {job.file.size > MAX_FILE_BYTES && " Split this file into smaller parts to attach it."}</span>
      {job.file.size <= MAX_FILE_BYTES && <button type="button" className={buttonStyles.subtle} disabled={uploads.busy}
        aria-label={`Retry ${job.file.name}`} onClick={() => uploads.retry(job)}>Retry</button>}
      {job.reservation && <Link href={`/files?file=${job.reservation.id}`} target="_blank" rel="noreferrer"
        className={buttonStyles.subtle}>Open upload in Files</Link>}</> :
      job.progress === undefined ? <span className="text-muted-foreground">Queued</span> :
      <><progress className={compact ? "w-12" : undefined} aria-label={`Uploading ${job.file.name}`} max={100} value={job.progress} />
        <span className="text-muted-foreground">{job.progress === 100 ? "Verifying and extracting…" : `${job.progress}%`}</span></>}
    {(job.error || job.progress === undefined) && <button type="button" className={buttonStyles.subtle}
      aria-label={`Remove ${job.file.name}`} onClick={() => uploads.discard(job)}>Remove</button>}
  </li>)}</ul>;
}

export function selectFileError(files: SelectedFile[]) {
  if (files.length > MAX_TURN_FILES || files.reduce((sum, file) => sum + file.size, 0) > MAX_TURN_FILE_BYTES)
    return "Use up to eight files and 50 MiB in total.";
  const images = files.filter(file => !file.original && file.image);
  if (images.some(file => file.size > MAX_IMAGE_BYTES) || images.reduce((sum, file) => sum + file.size, 0) > MAX_TURN_IMAGE_BYTES)
    return "Images can be up to 4 MiB each and 12 MiB in total.";
  const unavailable = files.filter(file => !file.original && !file.image && !file.extracted);
  if (unavailable.length) return `No supported image or extracted text is available for ${unavailable.map(file => file.filename).join(", ")}. The originals are in Files. Remove these attachments before sending.`;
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
      <span className="shrink-0 text-muted-foreground">{formatFileSize(file.size)}{file.original && " · Original file"}</span>
      {remove && <button type="button" disabled={disabled} aria-label={`Remove ${file.filename}`} onClick={() => remove(file.id)}><X size={15} /></button>}
    </li>)}
  </ul>;
}

export function FilePicker({ files, select, uploads, disabled }: { files: SelectedFile[]; select: (file: SelectedFile) => void;
  uploads: ReturnType<typeof useFileUploads>; disabled?: boolean }) {
  const trigger = useRef<HTMLButtonElement>(null);
  const upload = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const openingBrowser = useRef(false);
  const request = useRef<AbortController>(null);
  const [browsing, setBrowsing] = useState(false);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<FilePage>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function search(value: string, offset = 0) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const result = await fileRequest<FilePage>(`?q=${encodeURIComponent(value)}&offset=${offset}`, undefined, controller.signal);
      if (!controller.signal.aborted) setPage(result);
    } catch (error) {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : "Files could not be loaded.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  function closeBrowser() {
    request.current?.abort();
    setBrowsing(false);
  }
  return <>
    <input ref={upload} type="file" hidden multiple disabled={disabled} aria-label="Upload attachments"
      onChange={event => { uploads.add(Array.from(event.target.files ?? [])); event.target.value = ""; }} />
    <Menu.Root modal={false}>
      <Menu.Trigger ref={trigger} type="button" aria-label="Attach files" title="Attach files"
        className={buttonStyles.subtle} disabled={disabled}>
        <Paperclip size={16} aria-hidden="true" />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content align="start" side="top" sideOffset={6} collisionPadding={8} className="adt-conversation-menu"
          onCloseAutoFocus={event => {
            if (openingBrowser.current) {
              openingBrowser.current = false;
              event.preventDefault();
            }
          }}>
          <Menu.Item className="adt-menu-item" onSelect={() => upload.current?.click()}><Upload aria-hidden="true" />Upload files</Menu.Item>
          <Menu.Item className="adt-menu-item" onSelect={() => {
            openingBrowser.current = true;
            setBrowsing(true);
            void search(query);
          }}><FolderOpen aria-hidden="true" />Browse Files</Menu.Item>
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
    <Dialog.Root open={browsing && !disabled} onOpenChange={open => { if (!open) closeBrowser(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content className="adt-conversation-dialog" aria-describedby={undefined}
          onOpenAutoFocus={event => { event.preventDefault(); searchInput.current?.focus(); }}
          onCloseAutoFocus={event => { event.preventDefault(); trigger.current?.focus(); }}>
          <div className="mb-3 flex items-center justify-between gap-2">
            <Dialog.Title className="text-base font-semibold">Browse Files</Dialog.Title>
            <Dialog.Close className={`${buttonStyles.subtle} size-9 px-0`} aria-label="Close Files browser"><X size={16} aria-hidden="true" /></Dialog.Close>
          </div>
          <div className="grid gap-2">
            <div className="flex gap-2"><input ref={searchInput} className="adt-field" placeholder="Search files" aria-label="Search files" value={query}
              onChange={event => setQuery(event.target.value)} onKeyDown={event => {
                if (event.key === "Enter") { event.preventDefault(); if (!busy) void search(query); }
              }} /><button type="button" className={buttonStyles.secondary} disabled={busy} onClick={() => void search(query)}>Search</button></div>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            {busy && <p role="status" className="text-sm">Loading files…</p>}
            {page && !busy && <ul className="text-sm">{page.files.filter(file => file.current).map(file =>
              <li key={file.id}><button type="button" className={`${buttonStyles.subtle} w-full justify-start`}
                disabled={disabled || files.some(item => item.id === file.id)} onClick={() => { select(selectVersion(file.current!)); closeBrowser(); }}>
                <span className="min-w-0 truncate">{file.name}</span> <span className="shrink-0 text-muted-foreground">{formatFileSize(file.current!.size)}</span>
              </button></li>)}</ul>}
            {page?.nextOffset != null && <button type="button" className={buttonStyles.subtle} disabled={busy}
              onClick={() => void search(query, page.nextOffset!)}>Next page</button>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>;
}
