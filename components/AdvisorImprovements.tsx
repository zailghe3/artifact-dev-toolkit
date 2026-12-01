"use client";

import { apiErrorMessage } from "@/lib/api-request";
import { failureCauseLabel } from "@/lib/failure-cause-label";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { conversationRequest } from "@/lib/conversation-client";
import { buttonStyles } from "@/components/Ui";
import { CopyButton } from "@/components/CopyButton";
import { implementationBrief } from "@/lib/proposal-brief";
import type { ProposalDetail, WorkflowProposals } from "@/lib/workflow-proposals";
import { implementationEvidenceChanged, type WorkflowProposal, type VerificationResult, type ImplementationEvidence, type ImplementationLineage } from "../adt-runtime/src/advisor-proposal-contract";
import type { ResolvedEvidence } from "../adt-runtime/src/evidence-contract";
import { executionFailureEvidenceSchema, type ExecutionFailureEvidence } from "../adt-runtime/src/provider-execution";

const endpoint = "/api/advisor/improvements";
type Artifact = { id: string; title: string; type: string; description: string; tags: string[]; aliases: string[]; body: string; revision: string };
type Detail = ProposalDetail & { artifact?: Artifact | null; definition?: { revision: string; definition: unknown } | null; previewFailure?: ExecutionFailureEvidence };
type Item = Awaited<ReturnType<WorkflowProposals["list"]>>[number];
type VerificationDraft = Awaited<ReturnType<WorkflowProposals["verificationDraft"]>>;
type AttemptMode = ImplementationLineage["mode"];
const states = ["generated", "under-review", "accepted", "rejected", "superseded", "publishing", "published", "conflict", "uncertain"];
const action = <T,>(body: object) => conversationRequest<T>(endpoint, { method: "POST", body: JSON.stringify(body) });
const detailAt = (id: string) => `${endpoint}?id=${encodeURIComponent(id)}`;

function ProposalFailure({ value }: { value: unknown }) {
  const failure = executionFailureEvidenceSchema.safeParse(value).data;
  if (!failure) return null;
  return <p role="status" className="text-sm">{failureCauseLabel(failure.cause)}
    {failure.upstreamStatus ? ` (HTTP ${failure.upstreamStatus})` : ""}.
    {failure.secondaryCause && ` ${failureCauseLabel(failure.secondaryCause)}.`}</p>;
}

type BrowserEvidence = ImplementationEvidence & {observationFailures?: {checks?: ExecutionFailureEvidence; files?: ExecutionFailureEvidence}};

function EvidenceObservation({ evidence }: { evidence: BrowserEvidence }) {
  const pull = "pullRequestNumber" in evidence ? evidence : undefined;
  return <div className="space-y-1 break-words text-sm">
    <p>Git revision <code>{evidence.head}</code></p>
    <p>Observed <time dateTime={evidence.observedAt}>{new Date(evidence.observedAt).toLocaleString()}</time></p>
    {pull && <>
      <p>Implementation Run {pull.codeRunStatus} · Pull request #{pull.pullRequestNumber} {pull.merged ? "merged" : pull.state}</p>
      <p>{pull.checks === null ? "GitHub checks unavailable." : `Observed ${pull.checks.length}${pull.totalChecks == null ? "" : ` of ${pull.totalChecks}`} GitHub checks. ${pull.checkCoverage === "truncated" ? "Coverage is incomplete." : pull.checkCoverage === "complete" ? "Reported check runs covered." : "Coverage was unrecorded."}`}</p>
      {Boolean(pull.checks?.length) && <ul className="list-disc ps-5">{pull.checks?.map((check, index) => <li key={`${check.name}-${index}`}>{check.name} · {check.conclusion ?? check.status}</li>)}</ul>}
      <ProposalFailure value={pull.observationFailures?.checks}/>
      {pull.fileCoverage && <details><summary>Changed files · {pull.fileCoverage}</summary>
        <ProposalFailure value={pull.observationFailures?.files}/>
        <ul className="list-disc ps-5">{pull.changedFiles?.map(file => <li key={file.path}>{file.path} · {file.status} · +{file.additions} −{file.deletions}</li>)}</ul>
      </details>}
    </>}
  </div>;
}

function CriterionFindings({ results, sources = [], limitations }: { results: VerificationResult[]; sources?: ResolvedEvidence[]; limitations?: string[] }) {
  return <>
    <ul className="list-disc space-y-2 ps-5">{results.map(result => <li key={result.criterion}>
      <p>Criterion {result.criterion} · {result.outcome.replaceAll("-", " ")} · {result.findings}</p>
      {sources.filter(item => item.status === "verified" && result.evidence?.includes(item.reference)).flatMap(item => item.status === "verified" ? [
        <p key={item.reference} className="break-all text-muted-foreground">
          {item.href ? <a className="underline" href={item.href}>{item.source.label}</a> : item.source.label}
          {item.source.gitRevision || item.source.revision ? ` · ${item.source.gitRevision ?? item.source.revision}` : ""}
          {item.source.runId && <> · <Link className="underline" href={`/workflows/runs/${item.source.runId}`}>Run evidence</Link></>}
          {` · ${new Date(item.source.observedAt).toLocaleString()}`}
        </p>,
      ] : [])}
    </li>)}</ul>
    {Boolean(limitations?.length) && <details><summary>Evidence limitations</summary><ul className="list-disc ps-5">{limitations?.map((item, index) => <li key={index}>{item}</li>)}</ul></details>}
  </>;
}

function ArtifactComparison({ current, proposal }: { current: Artifact; proposal: Extract<WorkflowProposal, { kind: "artifact-proposal" }> }) {
  const fields = ["title", "description", "type", "tags", "aliases", "body"] as const;
  return <div className="space-y-3">
    <p className="text-sm">Current Git revision <code>{current.revision}</code></p>
    {current.revision !== proposal.expectedRevision && <p role="status" className="text-sm text-destructive">The target changed. Reconcile the draft against this revision and review it again.</p>}
    {fields.filter(field => JSON.stringify(current[field]) !== JSON.stringify(field === "body" ? proposal.body : proposal.metadata[field]))
      .map(field => <div key={field} className="space-y-1">
        <p className="font-medium capitalize">{field}</p>
        <div className="grid gap-2 sm:grid-cols-2">
          <div className="min-w-0 rounded-md border border-border p-2">
            <p className="mb-1 text-xs font-semibold">Current</p>
            <pre className="whitespace-pre-wrap break-words text-sm">{Array.isArray(current[field]) ? current[field].join(", ") : current[field]}</pre>
          </div>
          <div className="min-w-0 rounded-md border border-border p-2">
            <p className="mb-1 text-xs font-semibold">Proposed</p>
            <pre className="whitespace-pre-wrap break-words text-sm">{field === "body" ? proposal.body : [proposal.metadata[field]].flat().join(", ")}</pre>
          </div>
        </div>
      </div>)}
  </div>;
}

export function AdvisorImprovements({ initial }: { initial?: string }) {
  const router = useRouter();
  const [selected, setSelected] = useState(initial);
  const [items, setItems] = useState<Item[]>([]);
  const [detail, setDetail] = useState<Detail>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [workflow, setWorkflow] = useState("");
  const [instructions, setInstructions] = useState("");
  const [correction, setCorrection] = useState<string>();
  const [mode, setMode] = useState<AttemptMode>();
  const [freshness, setFreshness] = useState<Record<string, ImplementationEvidence | null>>({});
  const [observed, setObserved] = useState<{ attempt: string | null; revision: number; criteria: string[]; data: BrowserEvidence }>();
  const [verifier, setVerifier] = useState("advisor-verification");
  const [verificationDraft, setVerificationDraft] = useState<{ id: string; value: VerificationDraft }>();
  const [results, setResults] = useState<VerificationResult[]>([]);
  const [history, setHistory] = useState<{ revision: number; document: WorkflowProposal }>();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [kind, setKind] = useState("");
  const [filters, setFilters] = useState("");
  const implementationKey = useRef<string>(undefined);
  const publicationKey = useRef<string>(undefined);
  const verificationKey = useRef<string>(undefined);
  const verificationRunId = useRef<string>(undefined);

  function show(value: Detail) {
    setDetail(value);
    setDraft(JSON.stringify(value.document, null, 2));
    setInstructions(value.document.kind === "improvement-proposal" ? value.document.implementationBrief ?? "" : "");
    setHistory(undefined);
  }
  useEffect(() => {
    let active = true;
    void conversationRequest<Item[]>(`${endpoint}?${filters}`).then(value => { if (active) setItems(value); },
      failure => { if (active) setError(apiErrorMessage(failure, "Proposals could not be loaded.")); });
    return () => { active = false; };
  }, [filters]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    void conversationRequest<Detail>(detailAt(selected)).then(value => { if (active) show(value); },
      failure => { if (active) setError(apiErrorMessage(failure, "The proposal could not be loaded.")); });
    return () => { active = false; };
  }, [selected]);

  async function operate(work: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    setError("");
    try { await work(); } catch (failure) { setError(apiErrorMessage(failure, "The proposal action failed.")); }
    finally { setPending(false); }
  }
  function select(id: string) {
    setSelected(id);
    setObserved(undefined);
    setCorrection(undefined);
    setMode(undefined);
    setFreshness({});
    setVerificationDraft(undefined);
    implementationKey.current = publicationKey.current = verificationKey.current = verificationRunId.current = undefined;
  }
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFilters(new URLSearchParams({ q: query, ...(status ? { state: status } : {}), ...(kind ? { kind } : {}) }).toString());
  }
  async function update(body: object) {
    if (!detail) return;
    const receipt = await action<Detail>({ id: detail.id, revision: detail.revision, ...body });
    const refreshed = await conversationRequest<Detail>(detailAt(detail.id));
    const fallbackFailure = receipt?.id === refreshed.id && receipt.revision === refreshed.revision && receipt.state === refreshed.state
      ? receipt.publicationFailure : undefined;
    show({ ...refreshed, publicationFailure: refreshed.publicationFailure ?? fallbackFailure });
    setItems(await conversationRequest<Item[]>(`${endpoint}?${filters}`));
  }

  async function inspect(requestId: string | null, revision: number) {
    if (!detail) return;
    const url = detailAt(detail.id);
    const [data, accepted] = await Promise.all([
      conversationRequest<BrowserEvidence>(`${url}&${requestId ? `attempt=${requestId}` : "definitionEvidence=1"}`),
      conversationRequest<WorkflowProposal>(`${url}&revision=${revision}`),
    ]);
    if (accepted.kind !== "improvement-proposal") return;
    setObserved({ attempt: requestId, revision, criteria: accepted.acceptanceCriteria, data });
    setResults(accepted.acceptanceCriteria.map((_, index) => ({ criterion: index + 1, outcome: "not-verifiable", findings: "" })));
    verificationKey.current = verificationRunId.current = undefined;
  }

  const proposal = detail?.document;
  const editing = detail && (["generated", "under-review"].includes(detail.state) || detail.kind === "artifact-proposal" && detail.state === "conflict");
  const activeAttempt = detail?.attempts.some(attempt => !["succeeded", "failed", "cancelled", "rejected"].includes(attempt.status));
  const attemptMode = mode ?? (detail?.attempts.length ? "replacement" : "initial");
  const selectedReview = detail?.verification.find(item => item.id === correction);
  const priorAttempt = detail?.attempts.find(item => item.requestId === selectedReview?.requestId);
  const managed = priorAttempt?.managedPublication;
  const definitionRecovery = detail?.definitionObservations.find(item => item.proposalRevision === detail.revision);
  const baseline = proposal?.kind === "improvement-proposal" ? proposal.target.revision : undefined;
  const lineage = baseline && attemptMode !== "correction" ? { mode: attemptMode, baseline } as const
    : baseline && attemptMode === "correction" && managed && priorAttempt && selectedReview ? { mode: "correction", baseline, prior: {
      reviewId: selectedReview.id, priorRunId: priorAttempt.runId, priorRequestId: priorAttempt.requestId, publishNodeId: managed.step_id,
      runnerJobId: managed.runner_job_id, repositoryTaskId: managed.repository_task_id, headBranch: managed.head_branch,
      pullRequestNumber: managed.pull_request_number, reviewedHead: selectedReview.implementationRevision,
    } } as const : undefined;
  const brief = detail && proposal?.kind === "improvement-proposal" ? implementationBrief(
    detail.id, detail.acceptedRevision ?? detail.revision, proposal, detail.evidence, instructions,
    attemptMode === "correction" ? selectedReview?.results : undefined, lineage,
    attemptMode === "correction" ? selectedReview?.evidence.supportingEvidence : undefined,
  ) : undefined;

  return <div className="grid gap-6 lg:grid-cols-[minmax(14rem,1fr)_minmax(0,2.5fr)]">
    <section className="space-y-3" aria-label="Proposals">
      <form onSubmit={filter} className="space-y-2">
        <label>Search proposals<input className="adt-field" maxLength={120} value={query} onChange={event => setQuery(event.target.value)} /></label>
        <label>Status<select className="adt-field" value={status} onChange={event => setStatus(event.target.value)}>
          <option value="">All statuses</option>{states.map(state => <option key={state} value={state}>{state.replaceAll("-", " ")}</option>)}
        </select></label>
        <label>Type<select className="adt-field" value={kind} onChange={event => setKind(event.target.value)}>
          <option value="">All proposals</option><option value="improvement-proposal">Improvements</option><option value="artifact-proposal">Artifacts</option>
        </select></label>
        <button className={buttonStyles.secondary}>Filter proposals</button>
      </form>
      {items.length ? <ul className="space-y-2">
        {items.map(item => <li key={item.id}><button type="button" className="w-full rounded-md border border-border p-3 text-left hover:bg-muted"
          aria-pressed={selected === item.id} onClick={() => select(item.id)}>
          <span className="block font-medium break-words">{item.title}</span>
          <span className="text-sm text-muted-foreground">{item.state.replaceAll("-", " ")} · {item.workflowId}</span>
          {item.implementationStatus && <span className="block text-sm">Implementation {item.implementationStatus.replaceAll("_", " ")}</span>}
          {item.verificationRunStatus && <span className="block text-sm">Verification Run {item.verificationRunStatus.replaceAll("_", " ")}</span>}
          {item.hasVerification && <span className="block text-sm">Reviewed findings on record</span>}
        </button></li>)}
      </ul> : <p className="text-sm text-muted-foreground">No proposals match these filters.</p>}
    </section>
    <section className="min-w-0 space-y-4" aria-label="Proposal details">
      {error && <p role="alert" className="rounded-md border border-destructive p-3 text-sm text-destructive">{error}</p>}
      {detail && detail.id === selected && proposal && <>
        <div className="space-y-1">
          <h2 className="text-xl font-semibold break-words">{proposal.title}</h2>
          <p className="text-sm text-muted-foreground capitalize">{detail.state.replaceAll("-", " ")} · Revision {detail.revision}
            {detail.acceptedRevision ? ` · accepted revision ${detail.acceptedRevision}` : ""}</p>
          <Link className="text-sm underline" href={`/workflows/runs/${detail.runId}`}>Originating Run</Link>
        </div>
        {proposal.kind === "improvement-proposal" ? <>
          <p className="whitespace-pre-wrap">{proposal.summary}</p>
          <dl className="space-y-2 text-sm">
            <div><dt className="font-semibold">Target</dt><dd>{proposal.target.kind} · {proposal.target.id} {proposal.target.repository && `· ${proposal.target.repository}`}</dd></div>
            {proposal.target.revision && <div><dt className="font-semibold">Baseline</dt><dd><code>{proposal.target.revision}</code></dd></div>}
            <div><dt className="font-semibold">Proposed change</dt><dd className="whitespace-pre-wrap">{proposal.proposedChange}</dd></div>
          </dl>
          <h3 className="font-semibold">Acceptance criteria</h3>
          <ol className="list-decimal space-y-1 ps-5 text-sm">{proposal.acceptanceCriteria.map((item, i) => <li key={i}>{item}</li>)}</ol>
        </> : <>
          <p className="whitespace-pre-wrap">{proposal.rationale}</p>
          <p className="text-sm">{proposal.metadata.type} · <code>{proposal.metadata.id}</code></p>
          {detail.artifact ? <ArtifactComparison current={detail.artifact} proposal={proposal} /> :
            <pre className="whitespace-pre-wrap break-words rounded-md border border-border p-3 text-sm">{proposal.body}</pre>}
          {detail.state === "published" && <Link className="underline" href={`/artifacts/${proposal.metadata.id}`}>Open published Artifact</Link>}
          {["publishing", "uncertain"].includes(detail.state) && <div className="space-y-2">
            <p role="status" className="text-sm">Check the current Git Artifact to reconcile the publication outcome.</p>
            <button type="button" className={buttonStyles.secondary} disabled={pending}
              onClick={() => void operate(() => update({ action: "reconcile" }))}>Check Git publication</button>
          </div>}
        </>}
        <ProposalFailure value={detail.previewFailure} />
        <ProposalFailure value={detail.publicationFailure} />
        {detail.evidence.length > 0 && <ul className="list-disc space-y-1 ps-5 text-sm">
          {detail.evidence.map(item => <li key={item.reference}>{item.status === "verified"
            ? item.href ? <a className="underline" href={item.href}>{item.source.label}</a> : item.source.label
            : `Unverifiable evidence ${item.reference.slice(0, 12)}`}</li>)}
        </ul>}
        <details className="rounded-md border border-border p-3">
          <summary className="cursor-pointer font-medium">Revision history and original output</summary>
          <div className="mt-3 flex flex-wrap gap-2">{detail.history.map(item => <button key={item.revision} type="button"
            disabled={pending} className={buttonStyles.secondary} onClick={() => void operate(async () => {
              const document = await conversationRequest<WorkflowProposal>(`${detailAt(detail.id)}&revision=${item.revision}`);
              setHistory({ revision: item.revision, document });
            })}>Revision {item.revision}{item.decision ? ` · ${item.decision}` : ""}</button>)}</div>
          {history && <pre className="mt-2 whitespace-pre-wrap break-words text-sm">{JSON.stringify(history.document, null, 2)}</pre>}
          {detail.originalOutput && <details className="mt-3"><summary className="cursor-pointer">Original generated text</summary>
            <CopyButton text={detail.originalOutput} label="original output" compact />
            <pre className="whitespace-pre-wrap break-words text-sm">{detail.originalOutput}</pre></details>}
        </details>
        {editing && <>
          <label className="block">Proposal JSON<textarea className="adt-field font-mono text-sm" rows={12} maxLength={64_000}
            value={draft} onChange={event => setDraft(event.target.value)} /></label>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => void operate(() =>
              update({ action: "edit", document: JSON.parse(draft) }))}>Save revised proposal</button>
            {detail.state !== "under-review" && <button type="button" className={buttonStyles.secondary} disabled={pending}
              onClick={() => void operate(() => update({ action: "review" }))}>Start review</button>}
            {detail.state === "under-review" && <button type="button" className={buttonStyles.primary}
              disabled={pending || draft !== JSON.stringify(proposal, null, 2)} onClick={() => void operate(() => update({ action: "accept" }))}>
              Accept revision {detail.revision}
            </button>}
            <button type="button" className={buttonStyles.secondary} disabled={pending}
              onClick={() => void operate(() => update({ action: "reject" }))}>Reject proposal</button>
          </div>
        </>}
        {detail.state === "accepted" && proposal.kind === "artifact-proposal" && detail.artifact !== undefined &&
          (detail.artifact?.revision ?? null) !== proposal.expectedRevision && <button type="button" className={buttonStyles.secondary}
            disabled={pending} onClick={() => void operate(() => update({ action: "edit",
              document: { ...proposal, expectedRevision: detail.artifact?.revision ?? null } }))}>Prepare reconciliation revision</button>}
        {detail.state === "accepted" && proposal.kind === "artifact-proposal" && <button type="button" className={buttonStyles.primary}
          disabled={pending || detail.artifact !== undefined && (detail.artifact?.revision ?? null) !== proposal.expectedRevision}
          onClick={() => void operate(() => update({ action: "publish", requestId: publicationKey.current ??= crypto.randomUUID() }))}>
          Publish accepted Artifact
        </button>}
        {["accepted", "published"].includes(detail.state) && <button type="button" className={buttonStyles.subtle}
          disabled={pending} onClick={() => void operate(() => update({ action: "supersede" }))}>Mark superseded</button>}
        {proposal.kind === "improvement-proposal" && proposal.replacementDefinition && detail.definition && <details className="rounded-md border border-border p-3">
          <summary className="cursor-pointer font-medium">Review definition replacement</summary>
          <div className="mt-2 grid gap-3 sm:grid-cols-2">
            <div className="min-w-0"><h3 className="font-medium">Current revision</h3>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-sm">{JSON.stringify(detail.definition.definition, null, 2)}</pre></div>
            <div className="min-w-0"><h3 className="font-medium">Proposed revision</h3>
              <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words text-sm">{JSON.stringify(proposal.replacementDefinition, null, 2)}</pre></div>
          </div>
          {detail.state === "accepted" && <button type="button" className={buttonStyles.primary}
            disabled={pending || detail.definition.revision !== proposal.target.revision}
            onClick={() => void operate(() => update({ action: "apply-definition", requestId: publicationKey.current ??= crypto.randomUUID() }))}>
            Publish accepted definition
          </button>}
        </details>}
        {proposal.kind === "improvement-proposal" && ["agent", "workflow"].includes(proposal.target.kind) && <>
          {definitionRecovery && <div className="rounded-md border border-border p-3 text-sm" role="status">
            <p>{({ matching: "The accepted replacement was observed in Git. Publication authorship is unconfirmed.",
              unchanged: "The target still matches the expected baseline.", conflict: "Git shows a different target definition.",
              unavailable: "The current target could not be confirmed." })[definitionRecovery.status]}</p>
            <p className="break-all">Expected {definitionRecovery.expectedRevision} · Observed {definitionRecovery.observedRevision ?? "unavailable"}</p>
            <ProposalFailure value={definitionRecovery.failure}/>
            <p>Checked {new Date(definitionRecovery.observedAt).toLocaleString()}</p>
          </div>}
          <div className="flex flex-wrap gap-2">
            {["publishing", "uncertain", "conflict"].includes(detail.state) && <button type="button" className={buttonStyles.secondary} disabled={pending}
              onClick={() => void operate(() => update({ action: "reconcile" }))}>Reconcile definition publication</button>}
            {(definitionRecovery?.observedRevision && ["unchanged", "conflict"].includes(definitionRecovery.status) ||
              detail.state === "accepted" && detail.definition && detail.definition.revision !== baseline) && <button type="button" className={buttonStyles.secondary}
              disabled={pending} onClick={() => void operate(() => update({ action: "renew-baseline" }))}>Prepare a new reviewed definition revision</button>}
          </div>
        </>}
        {detail.state === "accepted" && proposal.kind === "improvement-proposal" && brief && <>
          <h3 className="font-semibold">Implementation brief</h3>
          <label className="block">Implementation guidance<textarea className="adt-field" rows={3} maxLength={12_000} value={instructions}
            onChange={event => { setInstructions(event.target.value); implementationKey.current = undefined; }} /></label>
          <CopyButton text={brief} label="implementation brief" />
          <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border p-3 text-sm">{brief}</pre>
          {proposal.target.kind === "agent" || proposal.target.kind === "workflow" ? <Link className={buttonStyles.secondary}
            href={`/workflows/${proposal.target.kind === "agent" ? "agents" : "definitions"}/${encodeURIComponent(proposal.target.id)}/edit`}>Open definition editor</Link> : <>
            <label className="block">Managed implementation Workflow ID<input className="adt-field" maxLength={80} value={workflow}
              onChange={event => { setWorkflow(event.target.value); implementationKey.current = undefined; }} /></label>
            <label className="block">Attempt type<select className="adt-field" value={attemptMode} disabled={!detail.attempts.length}
              onChange={event => { setMode(event.target.value as AttemptMode); implementationKey.current = undefined; }}>
              {!detail.attempts.length && <option value="initial">Initial implementation</option>}
              {detail.attempts.length > 0 && <option value="replacement">Replacement implementation on a new branch</option>}
              {selectedReview && <option value="correction">Continue the reviewed managed pull request</option>}
            </select></label>
            {activeAttempt && <p role="status">An implementation attempt is active.</p>}
            <button type="button" className={buttonStyles.primary} disabled={pending || activeAttempt || !workflow || !proposal.target.revision || !proposal.target.repository || attemptMode === "correction" && !lineage}
              onClick={() => void operate(async () => {
                const result = await action<{ runId: string }>({ action: "implement", id: detail.id, revision: detail.revision,
                  workflowId: workflow, instructions, mode: attemptMode,
                  correctionId: attemptMode === "correction" ? correction : undefined, requestId: implementationKey.current ??= crypto.randomUUID() });
                if (result.runId) {
                  show(await conversationRequest<Detail>(detailAt(detail.id)));
                  setItems(await conversationRequest<Item[]>(`${endpoint}?${filters}`));
                  setMode(undefined);
                  setCorrection(undefined);
                }
                implementationKey.current = undefined;
              })}>{attemptMode === "replacement" ? "Authorise replacement Run" : attemptMode === "correction" ? "Authorise correction Run" : "Authorise implementation Run"}</button>
            <button type="button" className={buttonStyles.secondary} disabled={pending || activeAttempt || !workflow || !baseline}
              onClick={() => void operate(() => update({ action: "renew-baseline", workflowId: workflow }))}>Prepare review of the current base revision</button>
          </>}
        </>}
        {proposal.kind === "improvement-proposal" && detail.acceptedRevision &&
          ["agent","workflow"].includes(proposal.target.kind) && <button type="button" className={buttonStyles.secondary}
            disabled={pending || !detail.definition || detail.definition.revision === proposal.target.revision}
            onClick={() => void operate(() => inspect(null, detail.acceptedRevision!))}>Inspect current definition revision</button>}
        {detail.attempts.length > 0 && <section className="space-y-3">
          <h3 className="font-semibold">Implementation attempts</h3>
          <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => void operate(async () => {
            show(await conversationRequest<Detail>(detailAt(detail.id)));
            setItems(await conversationRequest<Item[]>(`${endpoint}?${filters}`));
          })}>Refresh Run statuses</button>
          {detail.attempts.map(attempt => <article key={attempt.requestId} className="space-y-2 rounded-md border border-border p-3 text-sm">
            <p><Link className="underline" href={`/workflows/runs/${attempt.runId}`}>{attempt.workflowId} Run</Link> · {attempt.status}</p>
            <p>Proposal revision {attempt.proposalRevision}{attempt.lineage ? ` · ${attempt.lineage.mode}` : ""}</p>
            {attempt.lineage?.mode === "correction" && <p className="break-all">Continues PR #{attempt.lineage.prior.pullRequestNumber} from reviewed head {attempt.lineage.prior.reviewedHead}</p>}
            {attempt.pullRequestUrl && <a className="block underline" href={attempt.pullRequestUrl}>Open pull request</a>}
            {attempt.pullRequestNumber && attempt.status === "succeeded" && <button type="button" className={buttonStyles.secondary}
              disabled={pending} onClick={() => void operate(() => inspect(attempt.requestId, attempt.proposalRevision))}>Inspect current head and checks</button>}
            <details><summary className="cursor-pointer">Approved brief</summary><pre className="whitespace-pre-wrap break-words">{attempt.brief}</pre></details>
          </article>)}
        </section>}
        {observed && proposal.kind === "improvement-proposal" && <section className="space-y-3 rounded-md border border-border p-3">
          <h3 className="font-semibold">Verify {observed.attempt ? "pull request head" : "definition revision"}</h3>
          <p className="text-sm">Approved proposal revision {observed.revision}</p>
          <EvidenceObservation evidence={observed.data} />
          <p className="text-sm">Deployment and behavioural improvement require separate evidence.</p>
          <label className="block">Read-only verification Workflow ID<input className="adt-field" maxLength={80} value={verifier}
            onChange={event => { setVerifier(event.target.value); verificationRunId.current = undefined; }} /></label>
          <button type="button" className={buttonStyles.primary} disabled={pending || !verifier} onClick={() => void operate(async () => {
            await action({ action: "launch-verification", id: detail.id, requestId: observed.attempt, verificationId: verificationRunId.current ??= crypto.randomUUID(),
              implementationRevision: observed.data.head, proposalRevision: observed.revision, workflowId: verifier });
            show(await conversationRequest<Detail>(detailAt(detail.id)));
            setItems(await conversationRequest<Item[]>(`${endpoint}?${filters}`));
            verificationRunId.current = undefined;
          })}>Launch read-only verification</button>
          <details className="space-y-3"><summary className="cursor-pointer font-medium">Record manual findings</summary>
          {results.map((result, i) => <fieldset key={result.criterion} className="space-y-1">
            <legend className="font-medium">{observed.criteria[i]}</legend>
            <label>Outcome<select className="adt-field" value={result.outcome} onChange={event => setResults(previous => previous.map((item, index) =>
              index === i ? { ...item, outcome: event.target.value as VerificationResult["outcome"] } : item))}>
              {["satisfied","not-satisfied","partially-satisfied","not-verifiable"].map(outcome => <option key={outcome} value={outcome}>{outcome.replaceAll("-", " ")}</option>)}
            </select></label>
            <label>Findings<textarea className="adt-field" maxLength={4_000} value={result.findings} onChange={event => setResults(previous =>
              previous.map((item, index) => index === i ? { ...item, findings: event.target.value } : item))} /></label>
          </fieldset>)}
          <button type="button" className={buttonStyles.primary} disabled={pending || results.some(result => !result.findings.trim())}
            onClick={() => void operate(async () => {
              await action({ action: "verify", id: detail.id, requestId: observed.attempt, implementationRevision: observed.data.head,
                recordId: verificationKey.current ??= crypto.randomUUID(), results });
              show(await conversationRequest<Detail>(detailAt(detail.id)));
              setObserved(undefined);
            })}>Record criterion results</button>
          </details>
        </section>}
        {Boolean(detail.verificationRuns.length) && <section className="space-y-3">
          <h3 className="font-semibold">Read-only verification Runs</h3>
          {detail.verificationRuns.map(run => <article key={run.id} className="space-y-2 rounded-md border border-border p-3 text-sm">
            <p><Link className="underline" href={`/workflows/runs/${run.runId}`}>Verification Run</Link> · {run.status.replaceAll("_", " ")}{run.accepted ? " · Findings reviewed" : ""}</p>
            <p className="break-all">Proposal revision {run.proposalRevision} · Implementation {run.head}</p>
            <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => void operate(async () => {
              const value = await conversationRequest<VerificationDraft>(`${detailAt(detail.id)}&verificationDraft=${run.id}`);
              setVerificationDraft({ id: run.id, value });
              show(await conversationRequest<Detail>(detailAt(detail.id)));
            })}>{run.status === "succeeded" ? "Inspect generated findings" : "Check verification Run"}</button>
            {verificationDraft?.id === run.id && <>
              {verificationDraft.value.status === "invalid" && <p role="status">The Run did not return a complete assessment with valid evidence references.</p>}
              {"failure" in verificationDraft.value && <ProposalFailure value={verificationDraft.value.failure} />}
              {"report" in verificationDraft.value && verificationDraft.value.report && <div className="grid gap-2">
                <EvidenceObservation evidence={verificationDraft.value.context.observation} />
                <CriterionFindings results={verificationDraft.value.report.results} sources={verificationDraft.value.sources}
                  limitations={[...verificationDraft.value.context.limitations, ...verificationDraft.value.report.limitations]} />
                {!run.accepted && <button type="button" className={buttonStyles.primary} disabled={pending} onClick={() => void operate(async () => {
                  await update({ action: "accept-verification", verificationId: run.id });
                  setVerificationDraft(undefined);
                })}>Accept reviewed findings</button>}
              </div>}
            </>}
          </article>)}
        </section>}
        {detail.verification.map(record => {
          const current = freshness[record.id];
          const outdated = Boolean(current && implementationEvidenceChanged(record.evidence.acceptedObservation ?? record.evidence, current));
          const satisfied = record.results.filter(result => result.outcome === "satisfied").length;
          return <article key={record.id} className="space-y-2 rounded-md border border-border p-3 text-sm">
          <h3 className="font-semibold">Verification at <code>{record.implementationRevision.slice(0, 12)}</code></h3>
          <p>Reviewed {new Date(record.createdAt).toLocaleString()} · {record.proposalRevision ? `Proposal revision ${record.proposalRevision}` : "Proposal revision unrecorded"}</p>
          <p>{satisfied} of {record.results.length} criteria satisfied in the recorded review</p>
          <p role="status">{current === undefined ? "Historical verification. Current revision unchecked." : current === null ? "Current revision evidence unavailable." :
            outdated ? `Outdated. ${current.head !== record.implementationRevision ? "The implementation revision changed." : "The checks or repository state changed."}` :
            `Current at the observed revision, checked ${new Date(current.observedAt).toLocaleString()}.`}</p>
          <details><summary>Recorded implementation evidence</summary><EvidenceObservation evidence={record.evidence} /></details>
          <CriterionFindings results={record.results} sources={record.evidence.supportingEvidence} limitations={record.evidence.limitations} />
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonStyles.secondary} disabled={pending} onClick={() => void operate(async () => {
              try {
                const evidence = await conversationRequest<ImplementationEvidence>(`${detailAt(detail.id)}&verificationHead=${record.id}`);
                setFreshness(previous => ({ ...previous, [record.id]: evidence }));
              } catch (failure) {
                setFreshness(previous => ({ ...previous, [record.id]: null }));
                setError(apiErrorMessage(failure, "Current revision evidence is unavailable."));
              }
            })}>Check current revision</button>
            {record.requestId && record.results.some(result => result.outcome !== "satisfied") && detail.state === "accepted" &&
              <button type="button" className={buttonStyles.secondary} disabled={pending || !current || outdated} onClick={() => {
                setCorrection(record.id);
                setMode("correction");
                implementationKey.current = undefined;
              }}>Prepare correction for this pull request</button>}
            <button type="button" disabled={pending || !current || outdated}
              className={buttonStyles.secondary} onClick={() => void operate(async () => {
              const knowledge = await action<{ id: string }>({ action: "retain", id: detail.id, recordId: record.id });
              router.push(`/advisor/knowledge?proposal=${encodeURIComponent(knowledge.id)}`);
            })}>Review findings as knowledge</button>
          </div>
        </article>})}
        {detail.nextVerificationOffset !== null && <button type="button" className={buttonStyles.secondary} disabled={pending}
          onClick={() => void operate(async () => {
            const page = await conversationRequest<{ records: Detail["verification"]; nextOffset: number | null }>(
              `${detailAt(detail.id)}&verificationOffset=${detail.nextVerificationOffset}`);
            setDetail({ ...detail, verification: [...new Map([...detail.verification, ...page.records].map(record => [record.id, record])).values()],
              nextVerificationOffset: page.nextOffset });
          })}>Load older verification records</button>}
      </>}
    </section>
  </div>;
}
