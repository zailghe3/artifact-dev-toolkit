"use client";
import { LocalOllamaBridge, LocalOllamaRunStatus } from "@/components/LocalOllamaBridge";

import { attachmentSelection, MAX_TURN_FILES, type FileDetail, type AttachmentSelection, type FileExcerpt, type FileSelection } from "../adt-runtime/src/file-contract.ts";
import { fileRequest, selectVersion, type SelectedFile } from "@/lib/file-client";
import { GeneratedFiles } from "./GeneratedFiles";
import { FilePicker, FileUploadJobs, SelectedFiles, fileDrop, selectFileError, useFileUploads } from "./FilePicker";
import { AttachmentReview, useAttachmentReview } from "./AttachmentReview";
import { MarkdownComposer } from "./MarkdownComposer";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { ArrowUp, BookOpen, CirclePlay, GitBranch, History, MessageSquarePlus, MoreHorizontal,
  PanelLeftClose, PanelLeftOpen, Pencil, Pin, Search, Settings } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { conversationSubmissionSchema, MAX_CONVERSATION_INPUT_BYTES, MAX_EXACT_TURNS,
  type ConversationCursor, type ConversationFilters, type ConversationFork, type ConversationPreferences,
  type ConversationSubmission, type ConversationTarget } from "../adt-runtime/src/conversation-contract";
import { AgentToolInspector } from "@/components/AgentToolInspector";
import { ConversationExecutionSettings } from "./ConversationExecutionSettings";
import { ConversationReferences, QuotePassage, referenceQuote, type ReferenceContext } from "./ConversationReferences";
import { conversationReferenceSchema, MAX_CONVERSATION_REFERENCES, type ReferenceOption } from "../adt-runtime/src/conversation-reference-contract";
import type { ExecutionOverride } from "../adt-runtime/src/conversation-execution-contract";
import { ContentLoading } from "@/components/ContentLoading";
import { buttonStyles } from "@/components/Ui";
import { WorkflowApprovalAction, WorkflowRunActions } from "@/components/WorkflowRunControls";
import { WorkflowStatusBadge } from "@/components/WorkflowStatusBadge";
import { WorkflowRunContentView } from "@/components/WorkflowRunContent";
import { useWorkflowProvisionalResponse } from "./WorkflowResponseStream";
import { WorkflowRunActivity } from "@/components/WorkflowRunActivity";
import { Markdown, WorkflowResponse, safeResponseHref } from "@/components/WorkflowResponse";
import { apiErrorMessage } from "@/lib/api-request";
import { WorkflowProviderDiagnostics } from "@/components/WorkflowProviderDiagnosticsView";
import { conversationHref, conversationRequest, ConversationRequestError, jsonTurnRequest, submitConversationTurn, type ConversationView } from "@/lib/conversation-client";
import { isTerminalTurn, type ConversationDetail, type ConversationList, type ConversationSummary,
  type ConversationTargetOption, type ConversationTurn } from "@/lib/conversation-types";

type Focus = { turnId: string; sectionId?: string };
type HistoryFilters = ConversationFilters & { target?: string };
const storedFile = (file: NonNullable<ConversationTurn["files"]>[number]): SelectedFile =>
  ({ ...file, image: file.mode === "image", ...(file.mode === "original" ? { original: true as const } : {}), extracted: file.mode === "document", historical: true,
    ...(file.textBytes ? { excerpt: { start: file.textStart ?? 0, end: (file.textStart ?? 0) + file.textBytes } } : {}) });
const pick = (current: SelectedFile[], incoming: SelectedFile) => current.some(item => item.id === incoming.id)
  ? current : [...current, incoming];
const fileProof = ({ id, versionId, excerpt, original }: AttachmentSelection) => ({ id, versionId, ...(excerpt ? { excerpt } : {}), ...(original ? { original } : {}) });
const updatePassage = (files: SelectedFile[], id: string, excerpt?: FileExcerpt) =>
  files.map(file => file.id === id ? { ...file, excerpt } : file);

const updateOriginal = (files: SelectedFile[], id: string, original: boolean) =>
  files.map(file => file.id === id && !file.excerpt && !file.historical ?
    { ...file, original: original ? true as const : undefined } : file);

const listUrl = (view: ConversationView, query: string, filters: HistoryFilters, before?: ConversationCursor) => {
  const params = new URLSearchParams({ q: query, view: view.slice(1) });
  if (filters.state) params.set("state", filters.state);
  if (filters.status) params.set("status", filters.status);
  if (filters.category?.trim()) params.set("category", filters.category.trim());
  if (filters.target) {
    const [kind, id] = filters.target.split(":");
    params.set("targetKind", kind);
    params.set("targetId", id);
  }
  if (before) {
    params.set("before", before.id);
    params.set("date", before.updatedAt);
    params.set("pinned", String(before.pinned ?? false));
  }
  return `/api/conversations?${params}`;
};

const detailUrl = (id: string, before?: number, focus?: Focus) => {
  const params = new URLSearchParams();
  if (before) params.set("before", String(before));
  if (focus) {
    params.set("focus", focus.turnId);
    if (focus.sectionId) params.set("section", focus.sectionId);
  }
  return `/api/conversations/${id}${params.size ? `?${params}` : ""}`;
};
const targetKey = (target: ConversationTarget) => `${target.kind}:${target.id}`;
const textError = (error: unknown, fallback: string) => apiErrorMessage(error, fallback);
const activeItem = "bg-accent text-accent-foreground font-medium";
const exceedsMessageLimit = (value: string) => new TextEncoder().encode(value).length > MAX_CONVERSATION_INPUT_BYTES;

const defaultHistoryWidth = 272;
const minHistoryWidth = 224;
const maxHistoryWidth = 448;
const historyWidth = (width: number) => Math.min(maxHistoryWidth, Math.max(minHistoryWidth, Math.round(width)));
const historyPreference = "adt:conversation-history";
const defaultHistory = { width: defaultHistoryWidth, open: true };

function readHistoryPreference() {
  try { return window.localStorage.getItem(historyPreference); }
  catch { return null; }
}
function subscribeToHistoryPreference(update: () => void) {
  globalThis.window?.addEventListener("storage", update);
  return () => globalThis.window?.removeEventListener("storage", update);
}
function parseHistoryPreference(stored: string | null) {
  if (!stored) return defaultHistory;
  try {
    const value = JSON.parse(stored);
    return {
      width: Number.isFinite(value?.width) ? historyWidth(value.width) : defaultHistoryWidth,
      open: typeof value?.open === "boolean" ? value.open : true,
    };
  } catch { return defaultHistory; }
}

const advisorLinks = [
  { label: "Knowledge library", href: "/advisor/knowledge", icon: BookOpen },
  { label: "Configure Advisor", href: "/settings#advisor", icon: Settings },
];
const runHistoryLinks = [{ label: "Run history", href: "/workflows/runs", icon: CirclePlay }];

function ConversationHistory({ view, id, refresh, desktopOpen, toggleHistory, panelId, resizeHandle }: {
  view: ConversationView; id?: string; refresh: number; desktopOpen: boolean; toggleHistory: () => void;
  panelId: string; resizeHandle: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<HistoryFilters>({});
  const [targets, setTargets] = useState<ConversationTargetOption[]>([]);
  const [targetError, setTargetError] = useState("");
  const [list, setList] = useState<ConversationList>();
  const [error, setError] = useState("");
  const [mobileOpen, setMobileOpen] = useState(false);
  const mobileTrigger = useRef<HTMLButtonElement>(null);
  const links = view === "/advisor" ? advisorLinks : runHistoryLinks;
  const DesktopIcon = desktopOpen ? PanelLeftClose : PanelLeftOpen;
  const [more, setMore] = useState(false);
  const queryRef = useRef(query);
  const requestRef = useRef<AbortController>(null);

  useEffect(() => {
    if (view === "/advisor") return;
    const controller = new AbortController();
    void conversationRequest<{ targets: ConversationTargetOption[] }>("/api/conversations/targets", { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setTargets(result.targets);
        setTargetError("");
      }, failure => {
        if (!controller.signal.aborted) setTargetError(textError(failure, "Target filters could not be loaded."));
      });
    return () => controller.abort();
  }, [view]);

  useEffect(() => {
    const controller = new AbortController();
    requestRef.current = controller;
    const timer = setTimeout(() => {
      void conversationRequest<ConversationList>(listUrl(view, query, filters), { signal: controller.signal }).then(data => {
        if (!controller.signal.aborted) { setList(data); setError(""); }
      }, failure => {
        if (!controller.signal.aborted) { setList(undefined); setError(textError(failure, "Conversation history could not be loaded.")); }
      });
    }, query ? 220 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [view, query, filters, refresh]);

  async function loadMore() {
    if (!list?.next || more) return;
    setMore(true);
    const submittedQuery = query;
    const signal = requestRef.current?.signal;
    try {
      const next = await conversationRequest<ConversationList>(listUrl(view, submittedQuery, filters, list.next), { signal });
      if (!signal?.aborted && queryRef.current === submittedQuery) setList(previous => ({ ...next,
        items: [...(previous?.items ?? []), ...next.items.filter(item => !previous?.items.some(current => current.id === item.id))] }));
    } catch (failure) {
      if (!signal?.aborted) setError(textError(failure, "More conversations could not be loaded."));
    } finally { setMore(false); }
  }

  return <aside aria-label="Conversation history" data-expanded={desktopOpen}
    className="adt-history-sidebar relative flex min-h-0 min-w-0 flex-col border-b border-border bg-muted/30 lg:border-r lg:border-b-0">
    <div className="adt-history-controls flex shrink-0 items-center gap-1 p-1.5">
      <button ref={mobileTrigger} type="button" className={`${buttonStyles.subtle} mr-auto lg:hidden`} aria-expanded={mobileOpen}
        aria-controls={panelId} onClick={() => setMobileOpen(value => !value)}><History className="size-4" aria-hidden="true" />History</button>
      <button type="button" className={`${buttonStyles.subtle} hidden ${desktopOpen ? "mr-auto" : "size-9 px-0"} lg:inline-flex`}
        aria-label="History" title={desktopOpen ? "Collapse conversation history" : "Expand conversation history"}
        aria-expanded={desktopOpen} aria-controls={panelId} onClick={toggleHistory}>
        <DesktopIcon className="size-4" aria-hidden="true" />{desktopOpen && <span>History</span>}
      </button>
      <Link className={`${buttonStyles.subtle} ${desktopOpen ? "" : "lg:size-9 lg:px-0"}`} href={view}
        aria-label="New conversation" title="New conversation" onClick={() => setMobileOpen(false)}>
        <MessageSquarePlus className="size-4" aria-hidden="true" />
        <span className="lg:sr-only">New conversation</span>
      </Link>
      <nav aria-label="Conversation shortcuts" className={desktopOpen ? "lg:hidden" : undefined}>
        <Menu.Root modal={false}>
          <Menu.Trigger className={`${buttonStyles.subtle} size-9 px-0`} aria-label="Conversation shortcuts" title="Conversation shortcuts">
            <MoreHorizontal className="size-4" aria-hidden="true" />
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content align="end" sideOffset={6} collisionPadding={8} className="adt-conversation-menu">
              {links.map(({ label, href, icon: Icon }) => <Menu.Item key={href} asChild className="adt-menu-item">
                <Link href={href}><Icon aria-hidden="true" />{label}</Link>
              </Menu.Item>)}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      </nav>
    </div>
    <div id={panelId} className={`${mobileOpen ? "flex" : "hidden"} adt-conversation-history min-h-0 flex-1 flex-col px-3 pb-2 ${desktopOpen ? "lg:flex" : "lg:hidden"}`}
      onKeyDown={event => {
        if (event.key !== "Escape" || mobileTrigger.current?.offsetParent == null) return;
        setMobileOpen(false);
        mobileTrigger.current.focus();
      }}>
      <label className="relative block">
        <span className="sr-only">Search conversations</span>
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <input type="search" className="adt-field pl-8" placeholder="Search conversations" value={query} maxLength={120}
          onChange={event => { queryRef.current = event.target.value; setQuery(event.target.value); }} />
      </label>
      <details className="mt-2 max-h-[45%] shrink-0 overflow-y-auto text-sm">
        <summary className="cursor-pointer text-muted-foreground">Filters</summary>
        <div className="mt-2 grid gap-2">
          <label>History<select className="adt-field" value={filters.state ?? "current"}
            onChange={event => setFilters({ ...filters, state: event.target.value as HistoryFilters["state"] })}>
            <option value="current">Current</option><option value="pinned">Pinned</option><option value="archived">Archived</option>
          </select></label>
          <label>Run status<select className="adt-field" value={filters.status ?? ""}
            onChange={event => setFilters({ ...filters, status: (event.target.value || undefined) as HistoryFilters["status"] })}>
            <option value="">Any status</option><option value="active">Active</option>
            <option value="waiting">Waiting for input</option><option value="finished">Finished</option>
          </select></label>
          {view !== "/advisor" && <label>Target<select className="adt-field" value={filters.target ?? ""}
            onChange={event => setFilters({ ...filters, target: event.target.value })}>
            <option value="">Any target</option>{targets.map(item => <option key={targetKey(item)} value={targetKey(item)}>{item.name}</option>)}
          </select></label>}
          {view !== "/advisor" && targetError && <p role="status">{targetError}</p>}
          <label>Category<input className="adt-field" maxLength={48} value={filters.category ?? ""}
            onChange={event => setFilters({ ...filters, category: event.target.value })} /></label>
        </div>
      </details>
      {error ? <p className="mt-3 text-sm text-destructive" role="alert">{error}</p> : !list
        ? <ContentLoading label="Loading conversations" rows={2} />
        : list.items.length === 0 && <p className="px-1 pt-4 text-sm text-muted-foreground">{query ? "No matching conversations." : "No conversations yet."}</p>}
      <nav aria-label="Saved conversations" tabIndex={0} className="relative mt-2 min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <ul className="space-y-0.5">
          {list?.items.map(item => <li key={item.id}>
            <Link href={conversationHref(view, item.id, undefined, item.match)} onNavigate={() => setMobileOpen(false)}
              className={`block rounded-md px-2.5 py-2 text-sm hover:bg-accent focus-visible:outline-ring ${id === item.id ? activeItem : ""}`}
              title={item.title} aria-current={id === item.id ? "page" : undefined}>
              <span className="flex min-w-0 items-center gap-1.5">{item.preferences?.pinned &&
                <Pin className="size-3 shrink-0" aria-label="Pinned" />}<span className="truncate">{item.title}</span></span>
              {(item.preferences?.category || (item.status && !isTerminalTurn(item.status))) &&
                <small className="block truncate text-muted-foreground">{[item.preferences?.category,
                  item.status === "waiting_approval" ? "Waiting for input" : item.status && !isTerminalTurn(item.status) ? "Run active" : null,
                ].filter(Boolean).join(" · ")}</small>}
              {item.match && <span className="mt-0.5 block line-clamp-2 wrap-anywhere text-xs text-muted-foreground">{item.match.excerpt}</span>}
            </Link>
          </li>)}
        </ul>
        {list?.next && <button type="button" className={buttonStyles.subtle} disabled={more}
          onClick={() => void loadMore()}>{more ? "Loading…" : "More conversations"}</button>}
      </nav>
      <nav aria-label="Conversation shortcuts" className="mt-2 hidden shrink-0 flex-wrap gap-1 border-t border-border pt-1.5 lg:flex">
        {links.map(({ label, href, icon: Icon }) => <Link key={href} href={href} className={`${buttonStyles.subtle} justify-start px-2 text-xs`}>
          <Icon className="size-4 shrink-0" aria-hidden="true" />{label}
        </Link>)}
      </nav>
    </div>
    {resizeHandle}
  </aside>;
}

type AlternativeProps = {
  conversation: ConversationSummary; view: ConversationView; turn: ConversationTurn; earlierTurns: ConversationTurn[];
  alternatives: NonNullable<ConversationDetail["alternatives"]>; onChanged: () => void;
};

function Turn({ turn, selected, onSelect, showSelection, onChanged, onEvidenceAdvanced, sectionId, references, alternative, children }: {
  turn: ConversationTurn; selected: boolean; showSelection: boolean; onSelect: () => void;
  onChanged?: () => void; onEvidenceAdvanced?: () => void; sectionId?: string; references?: ReferenceContext;
  alternative?: Omit<AlternativeProps, "turn">; children?: ReactNode;
}) {
  const external = turn.externalUrl && safeResponseHref(turn.externalUrl);
  const provisionalResponse = useWorkflowProvisionalResponse({
    runId: turn.runId, status: turn.status, generation: turn.generation, onAdvanced: onEvidenceAdvanced,
    committed: turn.content?.items.flatMap(item => item.kind === "display" ? [item.section.id] : []),
  });
  const response = (conversationActions?: ReactNode) => <WorkflowRunContentView runId={turn.runId} page={turn.content} sections={turn.sections}
    focusSection={sectionId} references={references} onChanged={onChanged} onEvidenceAdvanced={onEvidenceAdvanced} conversationActions={conversationActions}
    provisionalResponse={provisionalResponse} />;
  return <article className="min-w-0 space-y-4" id={`turn-${turn.id}`} aria-label={`Turn ${turn.ordinal}`}>
    <div className="ml-auto w-fit max-w-[92%] space-y-1 sm:max-w-[78%]">
      <h3 className="px-1 text-right text-xs font-medium text-muted-foreground">You</h3>
      <div className="wrap-anywhere rounded-2xl rounded-tr-sm bg-accent px-4 py-3 text-accent-foreground">
        {turn.message && <Markdown text={turn.message} />}
        <SelectedFiles files={(turn.files ?? []).map(storedFile)} />
      </div>
      {turn.files?.some(file => file.shortened) && <p className="text-xs text-muted-foreground">Some file excerpts were shortened to fit the context limit.</p>}
    </div>
    <div className="min-w-0">
      <div className="mb-2 flex flex-wrap items-center gap-x-2.5 gap-y-1">
        <h3 className="font-semibold">{turn.targetName}</h3>
        <WorkflowStatusBadge status={turn.content?.active
          ? turn.content.active.actionable ? "waiting for your response" : "response recorded" : turn.status} />
        {turn.generation > 1 && <span className="text-xs text-muted-foreground">Retry {turn.generation - 1} of this turn</span>}
      </div>
      <GeneratedFiles files={turn.deliverables} collectionFailed={turn.collectionFailed}/>
      {(turn.definitionChanged || turn.summaryUsed || turn.omittedHistory > 0) && <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
        {turn.definitionChanged && "Execution definition updated for this turn. "}
        {turn.summaryUsed && "Earlier exchanges were summarized. "}
        {turn.summaryLimited && "Some details in the summary were shortened. "}
        {turn.omittedHistory > 0 && `${turn.omittedHistory} earlier ${turn.omittedHistory === 1 ? "exchange was" : "exchanges were"} omitted to fit the context limit.`}
      </p>}
      {turn.historicalContextIncomplete && <p className="mb-3 text-xs text-muted-foreground">
        The original turn predates saved context selections. Some historical references or exact selections could not be restored.
      </p>}
      {turn.references?.length ? <details className="mb-3 text-xs">
        <summary className="cursor-pointer text-muted-foreground">{turn.references.length} selected {turn.references.length === 1 ? "reference" : "references"}
          {turn.omittedReferences ? ` · ${turn.omittedReferences} shortened or omitted` : ""}</summary>
        <ul className="space-y-1">{turn.references.map((item, index) => <li key={index} className="whitespace-pre-wrap wrap-anywhere">
          {item.label} · {item.included ? item.shortened ? "Excerpt" : "Included" : "Omitted from Run context"}
          {"quote" in item.reference && item.reference.quote && <blockquote className="border-l border-border pl-2">{item.reference.quote}</blockquote>}
        </li>)}</ul>
      </details> : null}
      {Boolean(turn.settings?.length) && <details className="mb-3 text-xs text-muted-foreground">
        <summary className="cursor-pointer">Run settings</summary>
        <ul className="mt-1 space-y-1">{turn.settings?.map(setting => <li key={setting.nodeId}>
          {setting.nodeId}{setting.model && ` · ${setting.model}`}{setting.reasoningEffort && ` · Reasoning ${setting.reasoningEffort}`}
          {setting.verbosity && ` · Verbosity ${setting.verbosity}`}{setting.tools && ` · ${setting.tools.length} available tools`}
        </li>)}</ul>
      </details>}
      {turn.status === "failed" && <p role="status" className="mb-3 rounded-md border border-destructive/30 p-3 text-sm">
        {turn.failureMessage || "The Run failed."}
      </p>}
      {turn.status === "failed" && (turn.agentFailure || turn.failureDiagnostic) &&
        <WorkflowProviderDiagnostics attempt={{ agentFailure: turn.agentFailure, failureDiagnostic: turn.failureDiagnostic }} />}
      {turn.status === "cancelled" && <p className="text-sm text-muted-foreground">This turn was cancelled.</p>}
      {turn.status === "queued" || turn.status === "running" || turn.status === "cancelling" ? <p role="status" className="text-sm text-muted-foreground">
        {turn.status === "queued" ? "Waiting for Runtime…" : turn.status === "cancelling" ? "Cancelling the Run…" : "Workflow execution is in progress…"}
      </p> : null}
      {turn.status === "rejected" && <p className="text-sm text-muted-foreground">The result was rejected and the Run ended.</p>}
      <LocalOllamaRunStatus runId={turn.runId} active={["queued","running","waiting_approval","cancelling"].includes(turn.status)} />
      <WorkflowRunActivity runId={turn.runId} status={turn.status} showRunLink />
      {turn.agentOrchestration&&<AgentToolInspector runId={turn.runId} view="orchestration"
        live={["queued","running","waiting_approval","cancelling"].includes(turn.status)}/> }
      {alternative ? <AlternativeActions turn={turn} {...alternative}>{response}</AlternativeActions> : response()}
      {external && <a className={`${buttonStyles.secondary} mt-3`} href={external} target="_blank" rel="noopener noreferrer">Open Run output</a>}
      {showSelection && (turn.status === "succeeded" || turn.status === "rejected") && <button type="button" aria-pressed={selected} className={`${buttonStyles.subtle} mt-2 text-xs`}
        onClick={onSelect}>{selected ? "Exact exchange selected" : "Include exact exchange in next message"}</button>}
      {children}
    </div>
  </article>;
}

function AlternativeActions({ conversation, view, turn, earlierTurns, alternatives, onChanged, children }: AlternativeProps & {
  children: (action?: ReactNode) => ReactNode;
}) {
  const router = useRouter();
  const trigger = useRef<HTMLButtonElement>(null);
  const editRegion = useRef<HTMLDivElement>(null);
  const openingEdit = useRef(false);
  const [edit, setEdit] = useState<string>();
  const [removedFiles, setRemovedFiles] = useState<string[]>([]);
  const [addedFiles, setAddedFiles] = useState<SelectedFile[]>([]);
  const selectedFiles = [...(turn.files ?? []).filter(file => !removedFiles.includes(file.id)).map(storedFile), ...addedFiles];
  const editFileError = selectFileError(selectedFiles);
  const editReview = useAttachmentReview(edit === undefined ? [] : selectedFiles, conversation.target, conversation.preferences?.settings);
  function pickForEdit(file: SelectedFile) {
    if (!selectedFiles.some(item => item.id === file.id)) setAddedFiles(previous => pick(previous, file));
  }
  const editUploads = useFileUploads("conversation", version => pickForEdit(selectVersion(version)));
  const [removedReferences, setRemovedReferences] = useState<number[]>([]);
  const [addedReferences, setAddedReferences] = useState<ReferenceOption[]>([]);
  const [removedExactTurns, setRemovedExactTurns] = useState<string[]>([]);
  const [addedExactTurns, setAddedExactTurns] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<{ key: string; id: string; turnId: string }>(undefined);
  const hasStoredSelections = turn.requestedExactTurnIds !== undefined;
  const selectedReferences = [
    ...(hasStoredSelections ? turn.references ?? [] : []).flatMap((option, index) => removedReferences.includes(index) ? [] :
      [{ option: { ...option, label: `${option.label}${option.included ? "" : " (previously omitted)"}` }, originalIndex: index }]),
    ...addedReferences.map(option => ({ option, originalIndex: undefined })),
  ];
  const selectedExactTurns = [...(turn.requestedExactTurnIds ?? []).filter(id => !removedExactTurns.includes(id)), ...addedExactTurns];
  const availableExactTurns = earlierTurns.filter(item => item.ordinal < turn.ordinal &&
    (item.status === "succeeded" || item.status === "rejected") && !selectedExactTurns.includes(item.id));
  function beginEdit() {
    openingEdit.current = true;
    setEdit(turn.message);
    setRemovedFiles([]);
    setAddedFiles([]);
    setRemovedReferences([]);
    setAddedReferences([]);
    setRemovedExactTurns([]);
    setAddedExactTurns([]);
    setError("");
  }
  async function create(mode: ConversationFork["mode"]) {
    const message = mode === "edit" ? edit ?? "" : turn.message;
    if (mode === "edit" && (editUploads.jobs.length || editFileError || editReview.blocked || !message.trim() && !selectedFiles.length)) return;
    const changes = mode === "edit" ? { removeReferences: removedReferences, removeExactTurns: removedExactTurns,
      ...(removedFiles.length ? { removeFiles: removedFiles } : {}) } : {};
    const additions = mode === "edit" ? { exactTurnIds: addedExactTurns, references: addedReferences.map(item => item.reference), ...(addedFiles.length ? { files: addedFiles.map(fileProof) } : {}),
      ...(editReview.acknowledged ? { fileContextAcknowledged: true } : {}) } : {};
    const key = JSON.stringify([mode, message, turn.generation, changes, additions]);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID(), turnId: crypto.randomUUID() };
    const { id, turnId } = request.current;
    const fork = { sourceId: conversation.id, point: { id: turn.id, generation: turn.generation }, mode, ...changes } as const;
    const submission = mode === "branch" ? undefined : conversationSubmissionSchema.safeParse({
      conversationId: id, turnId, after: null, message, target: conversation.target, fork, settings: conversation.preferences?.settings,
      ...additions,
    }).data;
    if (!submission && mode !== "branch") { setError("Enter a message within the 64 KiB input limit."); return; }
    setPending(true);
    setError("");
    try {
      if (mode === "branch") await conversationRequest("/api/conversations/branches", jsonTurnRequest({ id, fork }));
      else if (submission) await submitConversationTurn(submission);
      onChanged();
      router.push(conversationHref(view, id));
    } catch (failure) { setError(textError(failure, "The alternative could not be confirmed. You can retry this action.")); }
    finally { setPending(false); }
  }
  if (turn.status !== "succeeded" && turn.status !== "rejected") return children();
  const action = <Menu.Root modal={false}>
    <Menu.Trigger ref={trigger} type="button" className={buttonStyles.subtle}>
      <GitBranch className="size-4" aria-hidden="true" />
      Conversation alternatives{alternatives.length > 0 ? ` (${alternatives.length})` : ""}
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content align="start" sideOffset={6} collisionPadding={8} className="adt-conversation-menu"
        onCloseAutoFocus={event => {
          if (openingEdit.current) {
            openingEdit.current = false;
            event.preventDefault();
            editRegion.current?.focus();
          }
        }}>
        <Menu.Item className="adt-menu-item" disabled={pending} onSelect={() => void create("branch")}>Branch from here</Menu.Item>
        <Menu.Item className="adt-menu-item" disabled={pending || edit !== undefined} onSelect={beginEdit}>Edit message</Menu.Item>
        {turn.status === "succeeded" && <Menu.Item className="adt-menu-item" disabled={pending}
          onSelect={() => void create("regenerate")}>Regenerate response</Menu.Item>}
        {alternatives.length > 0 && <>
          <Menu.Separator className="my-1 h-px bg-border" />
          <Menu.Label className="px-2 py-1 text-xs text-muted-foreground">Existing alternatives</Menu.Label>
          {alternatives.map(item => <Menu.Item key={item.id} asChild className="adt-menu-item wrap-anywhere">
            <Link href={conversationHref(view, item.id)}>{item.title}</Link>
          </Menu.Item>)}
        </>}
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
  return <>
    {children(action)}
    {edit !== undefined && <div ref={editRegion} role="region" aria-label="Edit message" tabIndex={-1}
      className="my-2 grid min-w-0 gap-2 rounded-lg border border-border p-2" onDragOver={event => {
        if (!pending && event.dataTransfer.types.includes("Files")) event.preventDefault();
      }} onDrop={event => fileDrop(event, files => { if (!pending) editUploads.add(files); })}>
      {!hasStoredSelections && <p className="text-xs text-muted-foreground">
        This turn predates saved context selections. Add references or exact exchanges when editing to include them in the new turn.
      </p>}
      <SelectedFiles files={selectedFiles} disabled={pending} remove={fileId => {
        if (addedFiles.some(file => file.id === fileId)) setAddedFiles(previous => previous.filter(file => file.id !== fileId));
        else setRemovedFiles(previous => [...previous, fileId]);
      }} />
      <FileUploadJobs uploads={editUploads} compact />
      <AttachmentReview review={editReview} disabled={pending}
        change={(fileId, excerpt) => setAddedFiles(previous => updatePassage(previous, fileId, excerpt))}
        changeOriginal={(fileId, original) => setAddedFiles(previous => updateOriginal(previous, fileId, original))} />
      {editFileError && <p role="alert" className="text-destructive">{editFileError}</p>}
      <MarkdownComposer value={edit} change={setEdit} label="Revised message" disabled={pending} addFiles={editUploads.add}
        attachmentNames={selectedFiles.map(file => file.filename)}
        attachmentControls={<FilePicker files={selectedFiles} select={pickForEdit} uploads={editUploads} disabled={pending} />}
        onSend={() => void create("edit")} />
      <ConversationReferences disabled={pending} options={selectedReferences.map(item => item.option)} add={option => {
        if (selectedReferences.length >= MAX_CONVERSATION_REFERENCES || selectedReferences.some(item =>
          JSON.stringify(item.option.reference) === JSON.stringify(option.reference))) return;
        setAddedReferences(previous => [...previous, option]);
      }} remove={index => {
        const originalIndex = selectedReferences[index].originalIndex;
        if (originalIndex !== undefined) setRemovedReferences(previous => [...previous, originalIndex]);
        else setAddedReferences(previous => previous.filter(item => item !== selectedReferences[index].option));
      }} />
      {!!selectedExactTurns.length && <ul className="flex flex-wrap gap-1" aria-label="Selected exact exchanges">{selectedExactTurns.map((id, index) => {
        const ordinal = earlierTurns.find(item => item.id === id)?.ordinal;
        const label = ordinal ? `Exchange ${ordinal}` : `Earlier selection ${index + 1}`;
        return <li className="flex items-center gap-1 rounded-md border border-border px-2" key={id}>
          <Link className="underline" href={conversationHref(view, conversation.id, undefined, { turnId: id })}>{label}</Link>
          <button type="button" className={buttonStyles.subtle} aria-label={`Remove ${label}`} disabled={pending} onClick={() => {
            if (addedExactTurns.includes(id)) setAddedExactTurns(previous => previous.filter(item => item !== id));
            else setRemovedExactTurns(previous => [...previous, id]);
          }}>×</button>
        </li>;
      })}</ul>}
      {availableExactTurns.length > 0 && selectedExactTurns.length < MAX_EXACT_TURNS && <label>Add exact exchange
        <select className="adt-field" value="" disabled={pending} onChange={event => {
          const id = event.target.value;
          if (!id) return;
          if (removedExactTurns.includes(id)) setRemovedExactTurns(previous => previous.filter(item => item !== id));
          else setAddedExactTurns(previous => [...previous, id]);
        }}>
          <option value="">Choose a loaded earlier exchange</option>
          {availableExactTurns.map(item => <option key={item.id} value={item.id}>Exchange {item.ordinal} · {item.message.slice(0, 70)}</option>)}
        </select>
      </label>}
      <div className="flex gap-2">
        <button type="button" className={buttonStyles.primary} onClick={() => void create("edit")} disabled={pending || !!editUploads.jobs.length || !!editFileError || editReview.blocked || !edit.trim() && !selectedFiles.length}>Send in new branch</button>
        <button type="button" className={buttonStyles.subtle} disabled={pending} onClick={() => { setEdit(undefined); trigger.current?.focus(); }}>Discard edit</button>
      </div>
    </div>}
    {pending && <p role="status" className="text-xs">Creating alternative…</p>}
    {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
  </>;
}

function ConversationThread({ view, id, preselected, draftScope, focus, seedFile, onChanged }: {
  view: ConversationView; id?: string; preselected?: ConversationTarget; draftScope: string; focus?: Focus; seedFile?: FileSelection; onChanged: () => void;
}) {
  const router = useRouter();
  const advisor = view === "/advisor";
  const [data, setData] = useState<ConversationDetail>();
  const [targets, setTargets] = useState<ConversationTargetOption[]>();
  const [loadError, setLoadError] = useState("");
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [target, setTarget] = useState(preselected ? targetKey(preselected) : "");
  const [draft, setDraft] = useState<string>();
  const [files, setFiles] = useState<SelectedFile[]>([]);
  const [seedLoading, setSeedLoading] = useState(Boolean(seedFile));
  const uploads = useFileUploads("conversation", version => setFiles(previous => pick(previous, selectVersion(version))));
  const fileIssue = selectFileError(files);
  const [settings, setSettings] = useState<ExecutionOverride[]>();
  const [references, setReferences] = useState<ReferenceOption[]>([]);
  const [exactTurns, setExactTurns] = useState<string[]>([]);
  const [pending, setPending] = useState<ConversationSubmission>();
  const [sending, setSending] = useState(false);
  const [accepted, setAccepted] = useState<string>();
  const [error, setError] = useState("");
  const [submissionError, setSubmissionError] = useState<{ message: string; details: string }>();
  const [rename, setRename] = useState<string>();
  const [renaming, setRenaming] = useState(false);
  const [organisationBusy, setOrganisationBusy] = useState(false);
  const [restored, setRestored] = useState(false);
  const sendingRef = useRef(false);
  const pane = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const pinnedToBottom = useRef(!focus);
  const didFocus = useRef(false);
  const observedRunStatus = useRef<ConversationTurn["status"]>(undefined);
  const reads = useRef<AbortController>(null);
  const draftKey = `adt:turn:${draftScope}:${id ?? `${view}:${preselected ? targetKey(preselected) : "new"}`}`;

  const reload = useCallback(async () => {
    if (!id) return;
    reads.current?.abort();
    const controller = new AbortController();
    reads.current = controller;
    try {
      const current = await conversationRequest<ConversationDetail>(detailUrl(id, undefined, focus), { signal: controller.signal });
      if (!controller.signal.aborted) {
        setData(previous => {
          const pageStart = current.turns[0]?.ordinal;
          if (!previous || !pageStart || (previous.turns.at(-1)?.ordinal ?? 0) + 1 < pageStart) return current;
          const earlier = previous.turns.filter(turn => turn.ordinal < pageStart);
          return earlier.length ? { ...current, turns: [...earlier, ...current.turns], earlier: previous.earlier } : current;
        });
        setLoadError("");
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof ConversationRequestError && [401, 403, 404].includes(failure.status)) setData(undefined);
        setLoadError(textError(failure, "The conversation could not be loaded."));
      }
    }
  }, [id, focus]);

  useEffect(() => {
    if (id) {
      const timer = setTimeout(() => void reload(), 0);
      return () => { clearTimeout(timer); reads.current?.abort(); };
    }
    const controller = new AbortController();
    void conversationRequest<{ targets: ConversationTargetOption[] }>(`/api/conversations/targets?view=${view.slice(1)}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setTargets(result.targets); },
        failure => { if (!controller.signal.aborted) setLoadError(textError(failure, "Execution targets could not be loaded.")); });
    return () => controller.abort();
  }, [id, reload, view]);

  useEffect(() => {
    if (!seedFile || !restored) return;
    const controller = new AbortController();
    void fileRequest<FileDetail>(`?action=get&id=${seedFile.id}`, undefined, controller.signal).then(file => {
      const version = file.status === "available" && (file.current?.id === seedFile.versionId ? file.current :
        file.versions.find(value => value.id === seedFile.versionId && value.status === "available"));
      if (controller.signal.aborted) return;
      if (version) setFiles(previous => pick(previous, selectVersion(version)));
      else setError("The selected file version is unavailable.");
    }, failure => { if (!controller.signal.aborted) setError(failure.message); })
      .finally(() => { if (!controller.signal.aborted) setSeedLoading(false); });
    return () => controller.abort();
  }, [seedFile, restored]);

  useEffect(() => {
    const restore = setTimeout(() => {
      try {
        const saved = sessionStorage.getItem(draftKey);
        const local = JSON.parse(sessionStorage.getItem(`${draftKey}:unsent`) ?? "null") as {
          message?: string; target?: string; exact?: string[]; references?: ReferenceOption[]; settings?: ExecutionOverride[]; files?: SelectedFile[];
        } | null;
        if (typeof local?.message === "string") setDraft(local.message);
        if (typeof local?.target === "string") setTarget(local.target);
        if (Array.isArray(local?.exact)) setExactTurns(local.exact);
        if (Array.isArray(local?.references)) setReferences(local.references.slice(0, 8).filter(item =>
          typeof item?.label === "string" && conversationReferenceSchema.safeParse(item.reference).success));
        if (Array.isArray(local?.files)) setFiles(local.files.slice(0, MAX_TURN_FILES * 2).filter(item =>
          attachmentSelection.safeParse(item && fileProof(item)).success && typeof item.filename === "string" &&
          Number.isSafeInteger(item.size) && item.size >= 0 && typeof item.mediaType === "string"));
        if (Array.isArray(local?.settings) && !id) setSettings(local.settings);
        const submission = saved && conversationSubmissionSchema.safeParse(JSON.parse(saved)).data;
        if (submission) { setPending(submission); setDraft(submission.message); setTarget(targetKey(submission.target)); }
      } catch { /* Session storage may be unavailable. */ }
      finally { setRestored(true); }
    }, 0);
    return () => clearTimeout(restore);
  }, [draftKey, id]);

  useEffect(() => {
    if (!restored) return;
    try { sessionStorage.setItem(`${draftKey}:unsent`, JSON.stringify({ message: draft, target, exact: exactTurns, references, settings, files })); }
    catch { /* Keep editing in memory. */ }
  }, [draft, draftKey, exactTurns, files, references, restored, settings, target]);

  const newest = data?.turns.find(turn => turn.id === data.head?.id);
  const status = data?.conversation.status ?? newest?.status;
  const active = status && !isTerminalTurn(status);
  useEffect(() => {
    const previous = observedRunStatus.current;
    observedRunStatus.current = status;
    if (previous && status && previous !== status) onChanged();
  }, [onChanged, status]);
  useEffect(() => {
    if (!id) return;
    const timer = setInterval(() => { if (document.visibilityState !== "hidden") void reload(); }, active ? 2_000 : 12_000);
    return () => clearInterval(timer);
  }, [active, id, reload]);

  const scrollToEndIfPinned = useCallback(() => {
    if (pinnedToBottom.current && pane.current) pane.current.scrollTop = pane.current.scrollHeight;
  }, []);
  useEffect(scrollToEndIfPinned, [scrollToEndIfPinned, newest?.id, data?.approval?.requestId]);
  useEffect(() => {
    if (!pane.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(scrollToEndIfPinned);
    observer.observe(pane.current);
    return () => observer.disconnect();
  }, [scrollToEndIfPinned]);
  useEffect(() => {
    if (!focus || didFocus.current) return;
    const turn = data?.turns.find(item => item.id === focus.turnId);
    if (!turn) return;
    const element = (focus.sectionId && document.getElementById(`section-${turn.runId}-${focus.sectionId}`)) ||
      document.getElementById(`turn-${turn.id}`);
    const timeline = pane.current;
    if (element && timeline?.contains(element)) {
      didFocus.current = true;
      const offset = element.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
      timeline.scrollTop += offset;
    }
  }, [data, focus]);

  function remember(submission?: ConversationSubmission) {
    setPending(submission);
    try {
      if (submission) sessionStorage.setItem(draftKey, JSON.stringify(submission));
      else sessionStorage.removeItem(draftKey);
    } catch { /* Keep the matching request in memory when session storage is unavailable. */ }
  }

  async function loadEarlier() {
    const before = data?.earlier;
    if (!id || !before || loadingOlder) return;
    setLoadingOlder(true);
    setError("");
    try {
      const page = await conversationRequest<ConversationDetail>(detailUrl(id, before));
      pinnedToBottom.current = false;
      setData(previous => previous && previous.earlier === before ? { ...previous, turns: [...page.turns, ...previous.turns], earlier: page.earlier } : previous);
    } catch (failure) {
      setError(textError(failure, "Earlier exchanges could not be loaded."));
    } finally { setLoadingOlder(false); }
  }

  const selectedTarget = advisor ? targets?.[0] : targets?.find(item => targetKey(item) === target);
  const message = draft ?? selectedTarget?.starter ?? "";
  const availableTarget = data?.conversation.target ?? selectedTarget;
  const waitingForLaunch = Boolean(accepted && (!id || data?.head?.id !== accepted));
  const review = useAttachmentReview(files, availableTarget, settings ?? data?.conversation.preferences?.settings);
  const composerDisabled = Boolean(pending || sending || active || waitingForLaunch);
  const executionSettings = settings ?? data?.conversation.preferences?.settings ?? [];
  const canSend = !active && !waitingForLaunch && !sending && (Boolean(pending) || (
    Boolean(availableTarget) && (Boolean(message.trim()) || files.length > 0) && !exceedsMessageLimit(message) &&
    !fileIssue && !review.blocked && !uploads.jobs.length && !seedLoading && (!id || Boolean(data))));
  async function send(event: FormEvent) {
    event.preventDefault();
    if (sendingRef.current || !canSend) return;
    const candidate = pending ?? conversationSubmissionSchema.safeParse({
      conversationId: id ?? crypto.randomUUID(), turnId: crypto.randomUUID(),
      after: data?.head ?? null, target: availableTarget && { kind: availableTarget.kind, id: availableTarget.id }, message, exactTurnIds: exactTurns,
      settings: settings ?? data?.conversation.preferences?.settings,
      ...(references.length ? { references: references.map(item => item.reference) } : {}),
      ...(files.length ? { files: files.map(fileProof) } : {}),
      ...(review.acknowledged ? { fileContextAcknowledged: true } : {}),
    }).data;
    if (!candidate) { setError("Enter a message within the 64 KiB input limit."); return; }
    sendingRef.current = true;
    setSending(true);
    setError("");
    setSubmissionError(undefined);
    remember(candidate);
    try {
      const result = await submitConversationTurn(candidate, undefined, advisor && !id ? "/advisor" : "/conversations");
      remember();
      setDraft("");
      setFiles([]);
      setExactTurns([]);
      setReferences([]);
      setAccepted(result.turnId);
      onChanged();
      pinnedToBottom.current = true;
      if (!id || focus) router.replace(conversationHref(view, result.conversationId));
      else { await reload(); setAccepted(undefined); }
    } catch (failure) {
      const rejected = failure instanceof ConversationRequestError && failure.outcome === "rejected" && failure.status >= 400 && failure.status < 500 && failure.status !== 408 &&
        failure.status !== 429 && failure.code !== "conversation_summary_pending" &&
        (!pending || failure.code === "advisor_selection_changed" ||
          failure.diagnostic?.operation === "conversations.prepare" && failure.code === "conversation_head_changed");
      if (rejected) { remember(); if (id) void reload(); }
      const summary = failure instanceof ConversationRequestError && failure.message.length <= 140 ? failure.message : "The submission was rejected.";
      setSubmissionError({
        message: summary,
        details: apiErrorMessage(failure, "", "Retry this submission to check its status."),
      });
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }

  async function saveName(event: FormEvent) {
    event.preventDefault();
    if (!id || !rename?.trim() || renaming) return;
    setRenaming(true);
    setError("");
    try {
      const conversation = await conversationRequest<ConversationSummary>(detailUrl(id), jsonTurnRequest({ title: rename }, "PATCH"));
      setData(previous => previous && { ...previous, conversation });
      setRename(undefined);
      onChanged();
    } catch (failure) { setError(textError(failure, "The conversation could not be renamed.")); }
    finally { setRenaming(false); }
  }

  async function organise(preferences: Partial<ConversationPreferences>) {
    if (!id || organisationBusy) return;
    setOrganisationBusy(true);
    setError("");
    try {
      const conversation = await conversationRequest<ConversationSummary>(detailUrl(id), jsonTurnRequest({ preferences }, "PATCH"));
      setData(previous => previous && { ...previous, conversation: { ...previous.conversation, preferences: conversation.preferences } });
      onChanged();
    } catch (failure) { setError(textError(failure, "Conversation preferences could not be saved.")); }
    finally { setOrganisationBusy(false); }
  }

  async function remove() {
    if (!id || organisationBusy || !window.confirm("Delete this conversation? Run records and existing branches will remain available.")) return;
    setOrganisationBusy(true);
    setError("");
    try {
      await conversationRequest(detailUrl(id), jsonTurnRequest({ confirmed: true }, "DELETE"));
      onChanged();
      router.push(view);
    } catch (failure) { setError(textError(failure, "The conversation could not be deleted.")); }
    finally { setOrganisationBusy(false); }
  }

  async function saveSettings(values: ExecutionOverride[]) {
    if (id) {
      const saved = await conversationRequest<ConversationSummary>(detailUrl(id),
        jsonTurnRequest({ preferences: { settings: values } }, "PATCH"));
      setData(previous => previous && { ...previous, conversation: { ...previous.conversation, preferences: saved.preferences } });
    }
    setSettings(values);
  }

  function addReference(option: ReferenceOption) {
    if (pending || sending || references.length >= 8) { setError("Finish the current submission or remove a reference before adding another."); return; }
    if (!conversationReferenceSchema.safeParse(option.reference).success) { setError("Select a valid passage of up to 4 KiB."); return; }
    setReferences(previous => previous.some(item => JSON.stringify(item.reference) === JSON.stringify(option.reference))
      ? previous : [...previous, option].slice(0, 8));
    setError("");
  }

  if (advisor && data && (data.conversation.target.kind !== "workflow" || data.conversation.target.id !== preselected?.id)) {
    return <div className="p-5"><Link className={buttonStyles.secondary} href={conversationHref("/conversations", id, undefined, focus)}>Open in Conversations</Link></div>;
  }

  const earlier = data?.earlier;
  const turns = data?.turns ?? [];
  return <section aria-label="Conversation" className="adt-conversation-thread flex min-h-0 min-w-0 flex-col">
    {id && data && <header className="flex min-w-0 items-center justify-between gap-2 border-b border-border px-4 py-2.5 sm:px-6">
      {rename === undefined ? <>
        <div className="min-w-0 flex-1">
          <h2 className="truncate font-semibold" title={data.conversation.title}>{data.conversation.title}</h2>
          {data.lineage && <p className="text-xs text-muted-foreground">{data.lineage.mode === "edit" ? "Edited message" :
            data.lineage.mode === "regenerate" ? "Regenerated response" : "Conversation branch"} · {data.lineage.sourceAvailable ?
            <Link className="underline" href={conversationHref(view, data.lineage.sourceId, undefined, { turnId: data.lineage.point.id })}>Source exchange</Link> :
            "Source conversation unavailable"}</p>}
        </div>
        {focus && <Link href={conversationHref(view, id)} className={buttonStyles.subtle}>Latest</Link>}
        <button type="button" title="Rename conversation" aria-label="Rename conversation" className={buttonStyles.subtle}
          onClick={() => setRename(data.conversation.title)}><Pencil className="size-4" aria-hidden="true" /></button>
        <details className="relative text-sm">
          <summary className="cursor-pointer text-muted-foreground">Organise</summary>
          <div className="absolute inset-e-0 z-10 mt-2 grid w-56 gap-1 rounded-md border border-border bg-background p-2 shadow-md">
            <button type="button" className={buttonStyles.subtle} disabled={organisationBusy}
              onClick={() => void organise({ pinned: !data.conversation.preferences?.pinned })}>
              {data.conversation.preferences?.pinned ? "Unpin" : "Pin"}</button>
            <button type="button" className={buttonStyles.subtle} disabled={organisationBusy}
              onClick={() => void organise({ archived: !data.conversation.preferences?.archived })}>
              {data.conversation.preferences?.archived ? "Restore from archive" : "Archive"}</button>
            <form className="grid gap-1" onSubmit={event => {
              event.preventDefault();
              const category = String(new FormData(event.currentTarget).get("category") ?? "").trim();
              void organise({ category: category || null });
            }}>
              <label>Category<input className="adt-field" name="category" maxLength={48}
                defaultValue={data.conversation.preferences?.category ?? ""} /></label>
              <button className={buttonStyles.subtle} disabled={organisationBusy}>Save category</button>
            </form>
            {data.conversation.canDelete && <button type="button" className={`${buttonStyles.subtle} text-destructive`}
              disabled={organisationBusy || Boolean(active)} onClick={() => void remove()}>Delete conversation</button>}
          </div>
        </details>
      </> : <form onSubmit={saveName} className="flex min-w-0 flex-1 flex-wrap items-end gap-2">
        <label className="min-w-44 flex-1 text-sm">Conversation title<input className="adt-field" value={rename} required maxLength={120}
          onChange={event => setRename(event.target.value)} /></label>
        <button className={buttonStyles.primary} disabled={renaming}>{renaming ? "Saving…" : "Save title"}</button>
        <button type="button" className={buttonStyles.subtle} onClick={() => setRename(undefined)} disabled={renaming}>Cancel</button>
      </form>}
    </header>}
    <div ref={pane} role="region" aria-label="Message timeline" tabIndex={0} className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-ring"
      onScroll={event => { const { scrollTop, scrollHeight, clientHeight } = event.currentTarget; pinnedToBottom.current = scrollHeight - scrollTop - clientHeight < 96; }}>
      <div className="adt-conversation-inset w-full min-w-0 py-4">
        {loadError && <p role="alert" className="rounded-lg border border-destructive/30 p-3 text-sm">{loadError}{advisor && !id && <> <Link className="underline" href="/settings#advisor">Review Advisor configuration</Link>.</>}{id &&
          <button type="button" className={buttonStyles.subtle} onClick={() => void reload()}>Refresh</button>}</p>}
        {id && !data && !loadError && <ContentLoading label="Loading conversation" rows={3} />}
        {!id && <div className="mx-auto max-w-md py-10 text-center sm:py-20">
          <h2 className="text-2xl font-semibold tracking-tight">{advisor ? "Ask Advisor" : "Start a conversation"}</h2>
          {targets && targets.length === 0 && <p className="mt-3 text-sm text-muted-foreground">
            {advisor ? <>The selected Advisor Workflow is unavailable. <Link className="underline" href="/settings#advisor">Configure Advisor</Link>.</>
              : <>Create an <Link href="/workflows/agents" className="underline">Agent</Link> or <Link href="/workflows/definitions" className="underline">Workflow</Link> before sending a message.</>}
          </p>}
          {selectedTarget && <p className="mt-2 text-sm text-muted-foreground">{selectedTarget.name} · {selectedTarget.kind === "agent" ? "Agent" : "Workflow"}</p>}
        </div>}
        {earlier && <button type="button" className={`${buttonStyles.secondary} mb-5`} disabled={loadingOlder}
          onClick={() => void loadEarlier()}>{loadingOlder ? "Loading…" : "Load earlier exchanges"}</button>}
        <div className="space-y-9">
          {turns.map(turn => <Turn key={turn.id} turn={turn} onChanged={() => void reload()} selected={exactTurns.includes(turn.id)}
            sectionId={focus?.turnId === turn.id ? focus.sectionId : undefined}
            references={id ? { conversationId: id, turnId: turn.id, add: addReference } : undefined}
            onEvidenceAdvanced={turn.id === newest?.id ? scrollToEndIfPinned : undefined}
            showSelection={!exactTurns.length || exactTurns.includes(turn.id) || exactTurns.length < MAX_EXACT_TURNS}
            alternative={data ? { conversation: data.conversation, view, earlierTurns: turns, onChanged,
              alternatives: data.alternatives?.filter(item => item.sourceTurnId === turn.id) ?? [] } : undefined}
            onSelect={() => setExactTurns(keys => keys.includes(turn.id) ? keys.filter(key => key !== turn.id) : [...keys, turn.id])}>
            {turn.id === newest?.id && !turn.inherited && <>
              {data?.approval && <div className="mt-3 space-y-2 rounded-md border border-border bg-muted p-3">
                <h4 className="font-semibold">Workflow approval</h4>
                <p>{data.approval.message}</p>
                <details><summary className="cursor-pointer text-sm">Review input</summary>
                  <WorkflowResponse runId={turn.runId} sections={[{ id: data.approval.requestId, markdown: data.approval.reviewText }]} />
                </details>
                {id && <QuotePassage label="reviewed content" getText={() => data.approval!.reviewText} onQuote={quote =>
                  referenceQuote({ conversationId: id, turnId: turn.id, add: addReference }, data.approval!.requestId, "reviewed", "Reviewed content", quote)} />}
                <WorkflowApprovalAction runId={turn.runId} requestId={data.approval.requestId} onAction={() => void reload()} />
              </div>}
              {data?.awaitingToolReview && <div className="space-y-2">
                <h4 className="text-sm font-semibold">Tool approval</h4><AgentToolInspector runId={turn.runId} view="tools" />
              </div>}
              <WorkflowRunActions runId={turn.runId} status={turn.status} retryEligible={Boolean(data?.retryEligible)}
                onAction={() => void reload()} />
            </>}
          </Turn>)}
        </div>
      </div>
    </div>
    {(!id || data) && <form ref={form} onSubmit={send} onDragOver={event => {
      if (event.dataTransfer.types.includes("Files")) event.preventDefault();
    }} onDrop={event => fileDrop(event, incoming => { if (!composerDisabled) uploads.add(incoming); })} className="adt-conversation-inset shrink-0 rounded-b-xl border-t border-border bg-background py-2">
      <div className="flex min-w-0 flex-col gap-2">
        {!id && !advisor && <label className="flex max-w-md flex-wrap items-center gap-x-2 gap-y-1 text-xs font-medium">
          <span>Agent or Workflow</span>
          <select className="adt-field w-auto min-w-36 flex-1" value={target} disabled={composerDisabled || !targets}
            onChange={event => { setSettings(undefined); setTarget(event.target.value); }}>
            <option value="">{targets ? "Select a target" : "Loading targets…"}</option>
            {(["agent", "workflow"] as const).map(kind => <optgroup key={kind} label={kind === "agent" ? "Agents" : "Workflows"}>
              {targets?.filter(item => item.kind === kind).map(item => <option value={targetKey(item)} key={targetKey(item)}>{item.name}</option>)}
            </optgroup>)}
          </select>
        </label>}
        <div className="adt-composer-feedback grid gap-2 empty:hidden">
          <LocalOllamaBridge compact />
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          {!sending && (pending || submissionError) && <div className="flex flex-wrap items-baseline gap-x-2 rounded-md border border-destructive/30 px-2 py-1 text-xs">
            <p role="alert" className="text-destructive">{pending
              ? "Submission unconfirmed. Retry to recover the original Run."
              : submissionError?.message}</p>
            {submissionError?.details && (pending || submissionError.details !== submissionError.message) && <details className="max-w-full">
              <summary className="cursor-pointer text-muted-foreground">Submission details</summary>
              <p className="adt-submission-detail mt-1 wrap-anywhere">{submissionError.details}</p>
            </details>}
          </div>}
          {(files.length > 0 || uploads.jobs.length > 0 || seedLoading) && <div className="adt-composer-attachments grid gap-1.5">
            <SelectedFiles files={files} disabled={composerDisabled} remove={fileId => setFiles(previous => previous.filter(file => file.id !== fileId))} />
            <FileUploadJobs uploads={uploads} compact />
            {seedLoading && <p role="status" className="text-xs">Loading the selected file…</p>}
          </div>}
          <AttachmentReview review={review} disabled={composerDisabled}
            change={(fileId, excerpt) => setFiles(previous => updatePassage(previous, fileId, excerpt))}
            changeOriginal={(fileId, original) => setFiles(previous => updateOriginal(previous, fileId, original))} />
          {fileIssue && <p role="alert" className="adt-submission-detail text-xs text-destructive">{fileIssue}</p>}
          {(exactTurns.length > 0 || references.length > 0 || executionSettings.length > 0) && <p className="text-xs text-muted-foreground">
            {[
              exactTurns.length && `${exactTurns.length} exact ${exactTurns.length === 1 ? "exchange" : "exchanges"}`,
              references.length && `${references.length} ${references.length === 1 ? "reference" : "references"}`,
              executionSettings.length && `${executionSettings.length} execution ${executionSettings.length === 1 ? "override" : "overrides"}`,
            ].filter(Boolean).join(" · ")}
          </p>}
        </div>
        <MarkdownComposer label={id ? "Follow-up message" : "Message"} value={pending?.message ?? message} change={setDraft}
          disabled={composerDisabled} placeholder={active ? "Current turn in progress" : id ? "Ask a follow-up…" : "Enter a message…"}
          addFiles={uploads.add} attachmentNames={[...files.map(file => file.filename), ...uploads.jobs.map(job => job.file.name)]}
          attachmentControls={<FilePicker files={files} select={file => setFiles(previous => pick(previous, file))} uploads={uploads} disabled={composerDisabled} />}
          advanced={<>
            {availableTarget && <ConversationExecutionSettings key={targetKey(availableTarget)} target={{ kind: availableTarget.kind, id: availableTarget.id }}
              values={executionSettings} persist={saveSettings} disabled={Boolean(pending) || sending} />}
            <ConversationReferences options={references} add={addReference}
              remove={index => setReferences(previous => previous.filter((_, i) => i !== index))} disabled={Boolean(pending) || sending} />
          </>}
          onSend={() => form.current?.requestSubmit()}
          submit={<button type="submit" className={buttonStyles.primary} aria-label={pending ? "Retry submission" : "Send message"}
            aria-keyshortcuts={pending ? undefined : "Control+Enter Meta+Enter"} aria-busy={sending} disabled={!canSend}>
            <ArrowUp aria-hidden="true" className="size-4" />{sending ? "Sending…" : pending ? "Retry submission" : "Send"}
          </button>} />
        {active && <p className="text-xs text-muted-foreground">{newest?.content?.active?.actionable
          ? "Respond to the Workflow above to continue this Run." : "You can send a follow-up when this turn finishes."}</p>}
      </div>
    </form>}
  </section>;
}

export function ConversationWorkspace({ view, id, preselected, draftScope, focus, seedFile }: {
  view: ConversationView; id?: string; preselected?: ConversationTarget; draftScope: string; focus?: Focus; seedFile?: FileSelection;
}) {
  const [refresh, setRefresh] = useState(0);
  const stored = useSyncExternalStore(subscribeToHistoryPreference, readHistoryPreference, () => null);
  const [preference, setPreference] = useState<typeof defaultHistory>();
  const history = preference ?? parseHistoryPreference(stored);
  const [resizing, setResizing] = useState<number>();
  const drag = useRef<{ pointer: number; x: number; width: number }>(null);
  const panelId = useId();
  const width = resizing ?? history.width;
  const refreshHistory = useCallback(() => setRefresh(value => value + 1), []);

  function saveHistory(next: typeof defaultHistory) {
    setPreference(next);
    try { window.localStorage.setItem(historyPreference, JSON.stringify(next)); }
    catch { /* The workspace still uses the preference when browser storage is unavailable. */ }
  }
  function finishResize() {
    drag.current = null;
    setResizing(undefined);
  }

  return <div className="adt-conversation-workspace grid min-h-0 min-w-0 flex-1 rounded-xl border border-border bg-background"
    data-history-expanded={history.open} style={{ "--history-width": `${width}px` } as CSSProperties}>
    <h1 className="sr-only">{view === "/advisor" ? "Advisor" : "Conversations"}</h1>
    <ConversationHistory view={view} id={id} refresh={refresh} desktopOpen={history.open} panelId={panelId}
      toggleHistory={() => saveHistory({ ...history, open: !history.open })}
      resizeHandle={history.open && <div role="separator" tabIndex={0} aria-label="Resize conversation history" aria-orientation="vertical"
        aria-controls={panelId} aria-valuemin={minHistoryWidth} aria-valuemax={maxHistoryWidth} aria-valuenow={width}
        className="adt-history-resize" data-resizing={resizing !== undefined}
        onPointerDown={event => {
          if (event.button !== 0 || drag.current) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          drag.current = { pointer: event.pointerId, x: event.clientX, width };
          setResizing(width);
        }}
        onPointerMove={event => {
          const pointer = drag.current;
          if (pointer?.pointer === event.pointerId) setResizing(historyWidth(pointer.width + event.clientX - pointer.x));
        }}
        onPointerUp={event => {
          const pointer = drag.current;
          if (pointer?.pointer !== event.pointerId) return;
          saveHistory({ ...history, width: historyWidth(pointer.width + event.clientX - pointer.x) });
          finishResize();
        }}
        onLostPointerCapture={finishResize}
        onKeyDown={event => {
          const next = { ArrowLeft: width - 16, ArrowRight: width + 16, Home: minHistoryWidth, End: maxHistoryWidth }[event.key];
          if (next === undefined || drag.current) return;
          event.preventDefault();
          saveHistory({ ...history, width: historyWidth(next) });
        }} />} />
    <ConversationThread key={id ? `${id}:${focus?.turnId ?? ""}:${focus?.sectionId ?? ""}` : (preselected ? targetKey(preselected) : "new")}
      view={view} id={id} preselected={preselected} focus={focus} seedFile={seedFile} draftScope={draftScope} onChanged={refreshHistory} />
  </div>;
}
