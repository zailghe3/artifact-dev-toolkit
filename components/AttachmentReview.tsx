"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { imageModelSupported, type FileExcerpt, type FileSelection } from "../adt-runtime/src/file-contract";
import { planDocumentContext, textBytes } from "../adt-runtime/src/file-document-context";
import type { ConversationTarget } from "../adt-runtime/src/conversation-contract";
import type { ExecutionOverride } from "../adt-runtime/src/conversation-execution-contract";
import { fileRequest, formatFileSize, type SelectedFile } from "@/lib/file-client";
import type { FileContextRecipient } from "@/lib/conversation-execution";
import { buttonStyles } from "./Ui";

type Source = { text: string; limited: boolean };
const documentKey = ({ id, versionId }: FileSelection) => `${id}/${versionId}`;

export function useAttachmentReview(files: SelectedFile[], target?: ConversationTarget, settings?: ExecutionOverride[]) {
  const documents = files.filter(file => !file.original && !file.image && file.extracted);
  const sourceKey = JSON.stringify(documents.map(({ id, versionId }) => ({ id, versionId })));
  const targetUrl = files.length && target ? "/api/conversations/settings?" + new URLSearchParams({
    kind: target.kind, id: target.id, attachments: "1",
  }) : "";
  const [sources, setSources] = useState<{ key: string; data?: Record<string, Source>; error?: string }>();
  const [targets, setTargets] = useState<{ key: string; recipients?: FileContextRecipient[] }>();
  const [attempt, setAttempt] = useState(0);
  const [consent, setConsent] = useState("");
  useEffect(() => {
    const selections = JSON.parse(sourceKey) as FileSelection[];
    if (!selections.length) return;
    const controller = new AbortController();
    void Promise.all(selections.map(async selection => {
      const params = new URLSearchParams({ action: "excerpt", id: selection.id, versionId: selection.versionId });
      return [documentKey(selection), await fileRequest<Source>(`?${params}`, undefined, controller.signal)] as const;
    })).then(results => {
      if (!controller.signal.aborted) setSources({ key: sourceKey, data: Object.fromEntries(results) });
    }, failure => {
      if (!controller.signal.aborted) setSources({ key: sourceKey, error: failure.message });
    });
    return () => controller.abort();
  }, [sourceKey, attempt]);
  useEffect(() => {
    if (!targetUrl) return;
    const controller = new AbortController();
    void fetch(targetUrl, { signal: controller.signal, cache: "no-store" }).then(async response => {
      if (!response.ok) throw new Error();
      const recipients = await response.json() as FileContextRecipient[];
      if (!controller.signal.aborted) setTargets({ key: targetUrl, recipients });
    }).catch(() => { if (!controller.signal.aborted) setTargets({ key: targetUrl }); });
    return () => controller.abort();
  }, [targetUrl, attempt]);

  const excerptsKey = JSON.stringify(documents.map(({ id, versionId, excerpt, historical }) => ({ id, versionId, excerpt, historical })));
  const currentSources = sources?.key === sourceKey ? sources : undefined;
  const planned = useMemo(() => {
    if (!currentSources?.data) return undefined;
    const requested = JSON.parse(excerptsKey) as Pick<SelectedFile, "id" | "versionId" | "excerpt" | "historical">[];
    try {
      return { entries: planDocumentContext(requested.map(file => ({ ...currentSources.data![documentKey(file)],
        excerpt: file.excerpt, historical: file.historical }))) };
    } catch (error) {
      return { error: error instanceof Error && error.message === "file_excerpt_invalid"
        ? "Choose a valid passage of extracted text." : "Shorten your selected passages or remove a document to fit the shared input limit." };
    }
  }, [currentSources, excerptsKey]);

  const currentTarget = targets?.key === targetUrl ? targets : undefined;
  const allowOriginals = Boolean(currentTarget?.recipients?.length &&
    currentTarget.recipients.every(recipient=>recipient.adapter==="codex-runner"||recipient.delegatedOriginal));
  let capabilityError = "", conditionalVision = false;
  if (files.length && !targetUrl) capabilityError = "Choose an Agent or Workflow to check attachment support.";
  else if (currentTarget) {
    const recipients = currentTarget.recipients;
    if (!recipients) capabilityError = "Attachment support could not be checked for this target. Check its configuration or try again.";
    else if (!recipients.length) capabilityError = "This Workflow has no Agent with file context enabled. Enable files in the Workflow editor or choose another target.";
    else if (files.some(file=>file.original) && !allowOriginals) capabilityError = "Original-file access requires a Codex Agent or an authorised Codex specialist for every attachment recipient.";
    else if (files.filter(file=>file.original).reduce((sum,file)=>sum+file.size,0)>12*1024*1024)
      capabilityError = "Codex accepts up to 12 MiB for original files and Skill packages together.";
    else for (const { name, adapter, model, nodeId } of recipients) {
      if (!adapter) { capabilityError = `Configure and enable the provider connection for ${name}, or choose another target.`; break; }
      if (!files.some(file => !file.original && file.image)) continue;
      const effectiveModel = settings?.find(item => item.nodeId === nodeId)?.model ?? model;
      if (adapter === "ollama-chat" && effectiveModel) conditionalVision = true;
      else if (!imageModelSupported(adapter, effectiveModel)) {
        capabilityError = `${name} (${effectiveModel ?? adapter}) does not support native image attachments. Remove images or choose an image-capable model or target.`;
        break;
      }
    }
  }
  const requiresConsent = Boolean(planned?.entries?.some(entry => entry.requiresAcknowledgement));
  const consentKey = JSON.stringify([files.map(({ id, versionId, excerpt, original }) => ({ id, versionId, excerpt, original })), targetUrl, settings]);
  const acknowledged = requiresConsent && consent === consentKey;
  const loading = Boolean((targetUrl && !currentTarget) || (documents.length && !currentSources));
  const error = capabilityError || currentSources?.error || planned?.error;
  return { originals:allowOriginals?files.filter(file=>!file.historical&&!file.excerpt):[], documents, currentSources, planned, requiresConsent, acknowledged, loading, error,
    conditionalVision: conditionalVision && !capabilityError, blocked: loading || Boolean(error) || requiresConsent && !acknowledged,
    acknowledge: (checked: boolean) => setConsent(checked ? consentKey : ""),
    retry: currentSources?.error || currentTarget && !currentTarget.recipients ? () => {
      setSources(undefined); setTargets(undefined); setAttempt(value => value + 1);
    } : undefined };
}

function sourceOffset(text: string, offset: number) {
  // Textareas collapse CRLF into one character. The frozen range is in the original extraction.
  let adjustment = 0;
  for (const newline of text.matchAll(/\r\n/g)) {
    if (newline.index - adjustment >= offset) break;
    adjustment++;
  }
  return offset + adjustment;
}

function PassagePicker({ file, source, change, disabled }: { file: SelectedFile; source: Source;
  change: (id: string, selection?: FileExcerpt) => void; disabled?: boolean }) {
  const input = useRef<HTMLTextAreaElement>(null);
  return <details>
    <summary className="cursor-pointer">{file.excerpt ? "Change selected passage" : "Choose a passage"}</summary>
    <textarea ref={input} readOnly value={source.text} rows={5} className="adt-field mt-1"
      aria-label={`Extracted text from ${file.filename}`} />
    <div className="flex flex-wrap gap-2">
      <button type="button" className={buttonStyles.secondary} disabled={disabled} onClick={() => {
        const field = input.current;
        if (!field) return;
        if (field.selectionEnd === field.selectionStart || !field.value.slice(field.selectionStart, field.selectionEnd).trim()) {
          field.setCustomValidity("Select the text you want to send.");
          field.reportValidity();
          field.setCustomValidity("");
          field.focus();
          return;
        }
        const start = sourceOffset(source.text, field.selectionStart), end = sourceOffset(source.text, field.selectionEnd);
        change(file.id, { start: textBytes(source.text.slice(0, start)), end: textBytes(source.text.slice(0, end)) });
      }}>Use selected passage</button>
      {file.excerpt && <button type="button" className={buttonStyles.subtle} disabled={disabled}
        onClick={() => change(file.id)}>Use automatic coverage</button>}
    </div>
  </details>;
}

export function AttachmentReview({ review, change, changeOriginal, disabled }: { review: ReturnType<typeof useAttachmentReview>;
  change: (id: string, selection?: FileExcerpt) => void; changeOriginal?: (id: string, original: boolean) => void; disabled?: boolean }) {
  if (!review.originals.length && !review.documents.length && !review.loading && !review.error && !review.conditionalVision) return null;
  return <div className="grid gap-1 text-xs">
    {changeOriginal && review.originals.map(file=><label key={file.id} className="flex items-center gap-2">
      <input type="checkbox" checked={file.original===true} disabled={disabled}
        onChange={event=>changeOriginal(file.id,event.target.checked)}/>
      Give Codex the original file for {file.filename}
    </label>)}
    {review.loading && <p role="status">Checking attachment coverage and target support…</p>}
    {review.error && <p role="alert" className="text-destructive">{review.error}</p>}
    {review.retry && <button type="button" className={`${buttonStyles.subtle} justify-self-start`} disabled={disabled}
      onClick={review.retry}>Check attachments again</button>}
    {review.conditionalVision && <p className="text-muted-foreground">The Runtime checks vision support for the selected Ollama model when you send.</p>}
    {review.currentSources?.data && <div role="region" aria-label="Document coverage" tabIndex={0} className="adt-composer-attachments grid gap-1">
    {review.documents.map((file, index) => {
      const source = review.currentSources?.data?.[documentKey(file)];
      const entry = review.planned?.entries?.[index];
      if (!source) return null;
      return <div key={documentKey(file)} className="rounded border border-border px-2 py-1">
        <p className="break-all">{file.filename} · {formatFileSize(file.size)} original · {formatFileSize(textBytes(source.text))} extracted
          {source.limited && " (extraction limited)"}{entry && ` · ${formatFileSize(entry.end - entry.start)} for the Agent`}</p>
        {file.historical ? <p className="text-muted-foreground">Keeps the passage from the original turn. Remove and reattach the file to change it.</p>
          : <PassagePicker file={file} source={source} change={change} disabled={disabled} />}
      </div>;
    })}
    </div>}
    {review.requiresConsent && <label className="flex items-center gap-2 rounded-md border border-border bg-muted px-2 py-1.5 font-medium">
      <input type="checkbox" checked={review.acknowledged} disabled={disabled}
        onChange={event => review.acknowledge(event.target.checked)} /> Send with shortened document content
    </label>}
  </div>;
}
