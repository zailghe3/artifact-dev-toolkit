"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { Quote, X } from "lucide-react";
import { apiErrorMessage } from "@/lib/api-request";
import { useEffect, useState, type SyntheticEvent } from "react";
import { conversationReferenceSchema, MAX_CONVERSATION_REFERENCES, referenceKinds, type ConversationReference,
  type ReferenceOption, type ReferencePart } from "../adt-runtime/src/conversation-reference-contract";
import { conversationRequest } from "@/lib/conversation-client";
import { buttonStyles } from "./Ui";

export type ReferenceContext = {
  conversationId: string; turnId: string; add: (option: ReferenceOption) => void;
};
const labels: Record<typeof referenceKinds[number], string> = {
  agent: "Agents", workflow: "Workflows", artifact: "Artifacts", knowledge: "Published knowledge",
  conversation: "Conversations", turn: "Turns", section: "Response sections", writing: "Writing blocks",
};

export function referenceQuote(context: ReferenceContext, sectionId: string, part: ReferencePart, label: string, quote: string, itemId?: string) {
  const reference = conversationReferenceSchema.parse({ kind: "section", conversationId: context.conversationId,
    turnId: context.turnId, sectionId, part, quote, ...(itemId === undefined ? {} : { itemId }) });
  context.add({ reference, label });
}

function exactSelection(text: string, start: number, end: number) {
  // Textarea selection offsets count CRLF as one character.
  for (let at = text.indexOf("\r\n"); at >= 0 && at < end; at = text.indexOf("\r\n", at + 2)) {
    if (at < start) start++;
    end++;
  }
  return text.slice(start, end);
}

export function QuotePassage({ label, getText, sourceText, onQuote, dialog }: { label: string; onQuote: (quote: string) => void; dialog?: boolean } &
  ({ getText: () => Promise<string> | string; sourceText?: never } | { sourceText: string; getText?: never })) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<string>();
  const text = sourceText ?? loaded;
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  async function load() {
    if (!getText || loading || text !== undefined) return;
    setLoading(true);
    setError("");
    try { setLoaded(await getText()); }
    catch (failure) { setError(apiErrorMessage(failure, "This passage is unavailable.")); }
    finally { setLoading(false); }
  }
  function add(quote: string) {
    if (!quote.trim() || new TextEncoder().encode(quote).length > 4096) { setError("Select up to 4 KiB of exact text."); return; }
    try { onQuote(quote); setError(""); setOpen(false); }
    catch (failure) { setError(apiErrorMessage(failure, "The quote could not be added.")); }
  }
  function select(event: SyntheticEvent<HTMLTextAreaElement>) {
    if (text !== undefined) {
      const { selectionStart, selectionEnd } = event.currentTarget;
      setSelected(exactSelection(text, selectionStart, selectionEnd));
    }
  }
  const editor = <>
    {loading && <p role="status">Loading text…</p>}
    {text !== undefined && <div className="mt-1 space-y-1">
      <label>Select a passage<textarea aria-label={`Select passage from ${label}`} readOnly value={text} rows={4} className="adt-field font-mono"
        onSelect={select} onKeyUp={select} onPointerUp={select} /></label>
      <div className="flex flex-wrap gap-1">
        <button type="button" className={buttonStyles.subtle} disabled={!selected.trim()} onClick={() => add(selected)}>Add selected quote</button>
        {text.trim() && new TextEncoder().encode(text).length <= 4096 && <button type="button" className={buttonStyles.subtle}
          onClick={() => add(text)}>Quote full passage</button>}
      </div>
    </div>}
    {error && <p role="alert" className="text-destructive">{error}</p>}
  </>;
  if (dialog) return <Dialog.Root open={open} onOpenChange={value => { setOpen(value); if (value) void load(); }}>
    <Dialog.Trigger className={buttonStyles.subtle} type="button">
      <Quote className="size-4" aria-hidden="true" />Quote {label}
    </Dialog.Trigger>
    <Dialog.Portal>
      <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
      <Dialog.Content className="adt-conversation-dialog" aria-describedby={undefined}>
        <div className="mb-3 flex items-center justify-between gap-2">
          <Dialog.Title className="text-base font-semibold">Quote {label}</Dialog.Title>
          <Dialog.Close className={`${buttonStyles.subtle} size-9 px-0`} aria-label="Close quote picker"><X size={16} aria-hidden="true" /></Dialog.Close>
        </div>
        {editor}
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
  return sourceText !== undefined ? <div className="min-w-0 text-xs">{editor}</div> :
    <details className="mt-2 min-w-0 text-xs" onToggle={event => { if (event.currentTarget.open) void load(); }}>
      <summary className="cursor-pointer text-muted-foreground">Quote {label}</summary>
      {editor}
    </details>;
}

export function ConversationReferences({ options, add, remove, disabled }: {
  options: ReferenceOption[]; add: (option: ReferenceOption) => void; remove: (index: number) => void; disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<ConversationReference["kind"]>("artifact");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<ReferenceOption[]>();
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ kind, q: query });
      void conversationRequest<ReferenceOption[]>(`/api/conversations/resources?${params}`, { signal: controller.signal })
        .then(items => { setResults(items); setError(""); }, failure => {
          if (!controller.signal.aborted) setError(apiErrorMessage(failure, "References could not be loaded."));
        });
    }, query ? 200 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, kind, query]);

  return <div className="space-y-1">
    {options.length > 0 && <ul className="flex flex-wrap gap-1" aria-label="Selected references">{options.map((item, index) =>
      <li key={index} className="flex max-w-full items-center gap-1 rounded-md border border-border bg-muted px-2 text-xs">
        <span className="max-w-[18rem] truncate" title={"quote" in item.reference ? item.reference.quote : item.label}>
          {"quote" in item.reference && item.reference.quote ? `“${item.reference.quote}”` : item.label}
        </span>
        <button type="button" aria-label={`Remove reference to ${item.label}`} className={buttonStyles.subtle}
          disabled={disabled} onClick={() => remove(index)}>×</button>
      </li>)}</ul>}
    <details className="text-sm" onToggle={event => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-muted-foreground">Add reference</summary>
      <fieldset className="mt-2 space-y-2 rounded-md border border-border p-2" disabled={disabled || options.length >= MAX_CONVERSATION_REFERENCES}>
        <div className="flex flex-wrap gap-2">
          <label className="min-w-32">Resource type<select className="adt-field" value={kind}
            onChange={event => { setResults(undefined); setKind(event.target.value as ConversationReference["kind"]); }}>
            {referenceKinds.map(value => <option key={value} value={value}>{labels[value]}</option>)}
          </select></label>
          <label className="min-w-36 flex-1">Search resources<input className="adt-field" type="search" maxLength={120}
            value={query} onChange={event => { setResults(undefined); setQuery(event.target.value); }} /></label>
        </div>
        {error ? <p role="alert" className="text-destructive">{error}</p> : !results ? <p role="status">Loading resources…</p> :
          !results.length && <p className="text-muted-foreground">No matching resources.</p>}
        <ul className="max-h-40 space-y-1 overflow-auto">{results?.map((item, index) => <li key={index}>
          <button type="button" className="block w-full rounded px-2 py-1 text-left hover:bg-muted"
            onClick={() => {
              const valid = conversationReferenceSchema.safeParse(item.reference);
              if (valid.success) add({ ...item, reference: valid.data });
            }}>
            <span className="block truncate font-medium">{item.label}</span>
            {item.excerpt && <span className="block truncate text-xs text-muted-foreground">{item.excerpt}</span>}
          </button>
        </li>)}</ul>
      </fieldset>
    </details>
  </div>;
}
