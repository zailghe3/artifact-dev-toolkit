"use client";

import { apiErrorMessage } from "@/lib/api-request";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { writingChangeSchema, writingProposalSchema, type WritingBlock, type WritingChange, type WritingProposal,
  type WritingRevision } from "../adt-runtime/src/writing-contract";
import { conversationRequest, jsonTurnRequest } from "@/lib/conversation-client";
import type { ConversationTargetOption } from "@/lib/conversation-types";
import { buttonStyles } from "./Ui";
import { CopyButton } from "./CopyButton";

function CompareText({ before, after }: { before: string; after: string }) {
  const original = before.split("\n");
  const revised = after.split("\n");
  let front = 0;
  let back = 0;
  while (front < original.length && front < revised.length && original[front] === revised[front]) front++;
  while (back < original.length - front && back < revised.length - front &&
    original[original.length - 1 - back] === revised[revised.length - 1 - back]) back++;
  const removed = original.slice(front, original.length - back).join("\n");
  const added = revised.slice(front, revised.length - back).join("\n");
  return before === after ? <p className="text-sm text-muted-foreground">The proposal matches the saved text.</p> :
    <div className="grid gap-2 sm:grid-cols-2">
      <div><h6 className="text-sm font-semibold">Removed</h6><pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded bg-muted p-2 text-sm">{removed}</pre></div>
      <div><h6 className="text-sm font-semibold">Added</h6><pre className="max-h-64 overflow-auto whitespace-pre-wrap wrap-anywhere rounded bg-muted p-2 text-sm">{added}</pre></div>
    </div>;
}

export function WritingBlockView({ id, raw, render, onQuote }: {
  id: string; raw: boolean; render: (text: string) => ReactNode;
  onQuote?: (revision: WritingRevision, text: string) => void;
}) {
  const url = `/api/writing-blocks/${id}`;
  const [block, setBlock] = useState<WritingBlock>();
  const [storageKey, setStorageKey] = useState<string>();
  const restored = useRef(false);
  const [draft, setDraft] = useState<Pick<WritingRevision, "title" | "content">>();
  const [base, setBase] = useState<number>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [instructions, setInstructions] = useState("");
  const [selection, setSelection] = useState<WritingProposal["selection"]>();
  const [target, setTarget] = useState("");
  const [targets, setTargets] = useState<ConversationTargetOption[]>([]);
  const [proposal, setProposal] = useState<WritingProposal>();
  const [historic, setHistoric] = useState<WritingRevision>();
  const [inspectedBase, setInspectedBase] = useState<WritingRevision>();
  const editText = useRef<HTMLTextAreaElement>(null);
  const request = useRef(false);
  const active = block?.proposals.some(item => ["queued", "running", "waiting_approval", "cancelling"].includes(item.status));

  const refresh = useCallback(async () => {
    try {
      const data = await conversationRequest<WritingBlock & { editorScope?: string }>(url);
      setBlock(data);
      if (!restored.current && data.editorScope) {
        restored.current = true;
        const key = `adt:writing:${data.editorScope}:${id}`;
        setStorageKey(key);
        try {
          const saved = writingChangeSchema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? "null")).data;
          if (saved?.action === "save") { setDraft({ title: saved.title, content: saved.content }); setBase(saved.baseRevision); }
        } catch { /* The draft can still be edited with in-memory state. */ }
      }
    }
    catch (failure) { setError(apiErrorMessage(failure, "The writing block could not be loaded.")); }
  }, [id, url]);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 3000);
    return () => clearInterval(timer);
  }, [active, refresh]);

  useEffect(() => {
    if (!storageKey) return;
    try {
      if (draft && base) sessionStorage.setItem(storageKey, JSON.stringify({ action: "save", baseRevision: base, ...draft }));
      else sessionStorage.removeItem(storageKey);
    } catch { /* The draft remains available in memory. */ }
  }, [base, draft, storageKey]);

  const shown = historic ?? block?.head;
  const dirty = Boolean(draft && block && (draft.title !== block.head.title || draft.content !== block.head.content));
  async function change(input: WritingChange) {
    if (request.current) return;
    const parsed = writingChangeSchema.safeParse(input);
    if (!parsed.success) { setError("Enter a title and keep the draft within the 256 KiB limit."); return; }
    request.current = true;
    setBusy(true);
    setError("");
    try {
      await conversationRequest<WritingRevision>(url, jsonTurnRequest(parsed.data, "PATCH"));
      setHistoric(undefined); setDraft(undefined); setBase(undefined); setSelection(undefined); setInspectedBase(undefined);
      await refresh();
    } catch (failure) { setError(apiErrorMessage(failure, "The change could not be saved.")); }
    finally { request.current = false; setBusy(false); }
  }

  async function readRevision(revision: number) {
    const result = await conversationRequest<WritingBlock>(`${url}?revision=${revision}`);
    return result.selected ?? result.head;
  }

  async function loadRevision(revision: number, use: "historic" | "compare") {
    setError("");
    try {
      const value = await readRevision(revision);
      if (use === "historic") setHistoric(value);
      else setInspectedBase(value);
    } catch (failure) { setError(apiErrorMessage(failure, "The revision could not be loaded.")); }
  }

  function selectText() {
    const text = editText.current;
    if (!text) return;
    const start = text.selectionStart;
    const end = text.selectionEnd;
    setSelection(start === end ? undefined : { start, end, text: text.value.slice(start, end) });
  }

  async function propose() {
    if (request.current || !block || dirty) return;
    const [kind, id] = target.split(":");
    const parsed = writingProposalSchema.safeParse(proposal ?? {
      requestId: crypto.randomUUID(), revision: block.head.revision, selection, instructions,
      ...(target ? { target: { kind, id } } : {}),
    });
    if (!parsed.success) { setError("Enter instructions and select up to 16 KiB of text."); return; }
    request.current = true;
    setProposal(parsed.data);
    setBusy(true);
    setError("");
    try {
      await conversationRequest(`${url}/propose`, jsonTurnRequest(parsed.data));
      setProposal(undefined);
      await refresh();
    } catch (failure) {
      setError(apiErrorMessage(failure, "The revision Run could not be confirmed."));
    } finally { request.current = false; setBusy(false); }
  }

  if (!block || !shown) return <div className="mt-2 text-sm">
    <button type="button" className={buttonStyles.secondary} onClick={() => void refresh()}>Open writing block</button>
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </div>;
  const displayText = (text: string) => raw || block.format === "plain"
    ? <pre className="whitespace-pre-wrap wrap-anywhere rounded-md bg-muted p-3 text-sm">{text}</pre> : render(text);

  return <section aria-label="Writing block" className="mt-2 grid gap-3 rounded-lg border border-border p-3">
    <header className="flex flex-wrap items-center justify-between gap-2">
      <div><h4 className="font-semibold">{shown.title}</h4>
        <p className="text-xs text-muted-foreground">{block.documentType ? `${block.documentType} · ` : ""}{shown.source === "generated" ? "Generated original" : `Revision ${shown.revision}`}</p>
      </div>
      <CopyButton text={shown.content} label="complete draft" compact />
    </header>
    {draft ? <div className="grid gap-2">
      <label>Draft title<input value={draft.title} maxLength={160} className="adt-field"
        onChange={event => setDraft({ ...draft, title: event.target.value })} /></label>
      <label>Draft text<textarea ref={editText} value={draft.content} rows={12} className="adt-field font-mono"
        maxLength={262_144} onSelect={selectText} onChange={event => { setSelection(undefined); setDraft({ ...draft, content: event.target.value }); }} /></label>
      <div className="flex flex-wrap gap-1">
        <button type="button" className={buttonStyles.primary} disabled={busy || !dirty}
          onClick={() => void change({ action: "save", baseRevision: base!, ...draft })}>Save draft</button>
        <button type="button" className={buttonStyles.subtle} disabled={busy}
          onClick={() => { setDraft(undefined); setBase(undefined); setSelection(undefined); }}>Discard changes</button>
        {onQuote && selection && !dirty && <button type="button" className={buttonStyles.secondary}
          onClick={() => onQuote(block.head, selection.text)}>Quote selection</button>}
      </div>
    </div> : <>
      {displayText(shown.content)}
      <div className="flex flex-wrap gap-1">
        {historic ? <>
          <button type="button" className={buttonStyles.secondary} onClick={() => setHistoric(undefined)}>View current</button>
          {historic.revision !== block.head.revision && <button type="button" className={buttonStyles.secondary} disabled={busy}
            onClick={() => void change({ action: "restore", baseRevision: block.head.revision, revision: historic.revision })}>Restore this revision</button>}
        </> : <button type="button" className={buttonStyles.secondary}
          onClick={() => { setDraft({ title: block.head.title, content: block.head.content }); setBase(block.head.revision); }}>Edit draft</button>}
      </div>
    </>}
    <details><summary className="cursor-pointer text-sm font-medium">Revision history</summary>
      <ul className="mt-1 space-y-1">{block.history.map(item => <li key={item.revision}>
        <button type="button" className={buttonStyles.subtle} disabled={Boolean(draft)}
          onClick={() => void loadRevision(item.revision, "historic")}>
          {item.source === "generated" ? "Generated original" : `Revision ${item.revision}`} · {item.title}
        </button>
      </li>)}</ul>
      {block.earlier && <button type="button" className={buttonStyles.subtle} onClick={() => {
        void conversationRequest<WritingBlock>(`${url}?before=${block.earlier}`).then(older =>
          setBlock(current => current && { ...current, earlier: older.earlier, history: [...current.history, ...older.history] }),
        failure => setError(apiErrorMessage(failure, "Older revisions could not be loaded.")));
      }}>Older revisions</button>}
    </details>
    <details onToggle={event => {
      if (event.currentTarget.open && !targets.length) void conversationRequest<{ targets: ConversationTargetOption[] }>("/api/conversations/targets")
        .then(result => setTargets(result.targets), failure => setError(apiErrorMessage(failure, "Execution targets could not be loaded.")));
    }}>
      <summary className="cursor-pointer text-sm font-medium">Request an AI revision</summary>
      <div className="mt-2 grid gap-2">
        <p className="text-sm text-muted-foreground">{selection ? `Selected passage · ${selection.text.length} characters` : "Whole draft"}</p>
        <label>Instructions<textarea className="adt-field" rows={3} maxLength={8192} value={instructions}
          onChange={event => { setInstructions(event.target.value); setProposal(undefined); }} /></label>
        <label>Execution target<select className="adt-field" value={target} onChange={event => { setTarget(event.target.value); setProposal(undefined); }}>
          <option value="">Use the draft’s {block.target.kind}</option>
          {targets.map(item => <option value={`${item.kind}:${item.id}`} key={`${item.kind}:${item.id}`}>{item.name} · {item.kind}</option>)}
        </select></label>
        <div><button type="button" className={buttonStyles.primary} disabled={busy || dirty || !instructions.trim()}
          onClick={() => void propose()}>{proposal ? "Retry revision request" : "Request revision"}</button></div>
        {dirty && <p className="text-sm text-muted-foreground">Save your edits before requesting a revision.</p>}
      </div>
    </details>
    {block.proposals.map(item => {
      const before = item.baseRevision === block.head.revision ? block.head : inspectedBase?.revision === item.baseRevision ? inspectedBase : undefined;
      return <article key={item.requestId} className="grid gap-2 rounded-md border border-border p-3">
        <div className="flex flex-wrap justify-between gap-2 text-sm">
          <strong>{item.acceptedRevision ? `Accepted as revision ${item.acceptedRevision}` : `Proposal from revision ${item.baseRevision}`}</strong>
          <Link className="underline" href={`/workflows/runs/${item.runId}`}>Run details · {item.status}</Link>
        </div>
        {item.proposedContent !== undefined && <details>
          <summary className="cursor-pointer text-sm" onClick={() => { if (!before) void loadRevision(item.baseRevision, "compare"); }}>Compare text</summary>
          {before && <CompareText before={before.content} after={item.proposedContent} />}
        </details>}
        {item.proposedContent !== undefined && !item.acceptedRevision && item.baseRevision === block.head.revision &&
          <div><button className={buttonStyles.primary} type="button" disabled={busy || dirty}
            onClick={() => void change({ action: "accept", baseRevision: block.head.revision, requestId: item.requestId })}>Accept revision</button></div>}
        {!item.acceptedRevision && item.baseRevision !== block.head.revision && <p className="text-sm text-muted-foreground">The draft has moved to a newer revision.</p>}
      </article>;
    })}
    {busy && <p role="status" className="text-sm">Working…</p>}
    {error && <p role="alert" className="text-sm text-destructive">{error} <button className={buttonStyles.subtle}
      type="button" onClick={() => void refresh()}>Refresh draft</button></p>}
  </section>;
}
