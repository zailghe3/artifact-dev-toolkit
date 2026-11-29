"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { conversationRequest } from "@/lib/conversation-client";
import { buttonStyles } from "@/components/Ui";
import { CopyButton } from "@/components/CopyButton";
import { implementationBrief } from "@/lib/proposal-brief";
import type { ProposalDetail, ProposalSummary } from "@/lib/workflow-proposals";
import type { WorkflowProposal, VerificationResult } from "../adt-runtime/src/advisor-proposal-contract";

const endpoint = "/api/advisor/improvements";
type Artifact = { id: string; title: string; type: string; description: string; tags: string[]; aliases: string[]; body: string; revision: string };
type Detail = ProposalDetail & { artifact?: Artifact | null; definition?: { revision: string; definition: unknown } | null };
type Item = Omit<ProposalSummary, "document"> & { title: string };
type Observation = { head: string; observedAt: string } & (
  { state: string; merged: boolean; checks: { name: string; status: string; conclusion: string | null }[] | null } |
  { definitionId: string; definitionKind: string; baseline: string }
);
const states = ["generated", "under-review", "accepted", "rejected", "superseded", "published", "conflict", "uncertain"];
const action = <T,>(body: object) => conversationRequest<T>(endpoint, { method: "POST", body: JSON.stringify(body) });
const detailAt = (id: string) => `${endpoint}?id=${encodeURIComponent(id)}`;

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
  const [currentHead, setCurrentHead] = useState<{ key: string; head: string | null }>();
  const [observed, setObserved] = useState<{ attempt: string | null; data: Observation }>();
  const [results, setResults] = useState<VerificationResult[]>([]);
  const [history, setHistory] = useState<{ revision: number; document: WorkflowProposal }>();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("");
  const [kind, setKind] = useState("");
  const [filters, setFilters] = useState("");
  const implementationKey = useRef<string>(undefined);
  const publicationKey = useRef<string>(undefined);
  const verificationKey = useRef<string>(undefined);

  function show(value: Detail) {
    setDetail(value);
    setDraft(JSON.stringify(value.document, null, 2));
    setInstructions(value.document.kind === "improvement-proposal" ? value.document.implementationBrief ?? "" : "");
    setHistory(undefined);
  }
  useEffect(() => {
    let active = true;
    void conversationRequest<Item[]>(`${endpoint}?${filters}`).then(value => { if (active) setItems(value); },
      failure => { if (active) setError(String(failure.message)); });
    return () => { active = false; };
  }, [filters]);
  useEffect(() => {
    if (!selected) return;
    let active = true;
    void conversationRequest<Detail>(detailAt(selected)).then(value => { if (active) show(value); },
      failure => { if (active) setError(String(failure.message)); });
    return () => { active = false; };
  }, [selected]);

  const latestReview = detail?.verification[0];
  const proposalId = detail?.id;
  const reviewedAttempt = latestReview?.requestId;
  const latestReviewId = latestReview?.id;
  useEffect(() => {
    if (!proposalId || !latestReviewId || !reviewedAttempt) return;
    let active = true;
    void conversationRequest<Observation>(`${detailAt(proposalId)}&attempt=${reviewedAttempt}`).then(
      value => { if (active) setCurrentHead({ key: latestReviewId, head: value.head }); },
      () => { if (active) setCurrentHead({ key: latestReviewId, head: null }); });
    return () => { active = false; };
  }, [proposalId, reviewedAttempt, latestReviewId]);

  async function operate(work: () => Promise<void>) {
    if (pending) return;
    setPending(true);
    setError("");
    try { await work(); } catch (failure) { setError(failure instanceof Error ? failure.message : "The proposal action failed."); }
    finally { setPending(false); }
  }
  function select(id: string) {
    setSelected(id);
    setObserved(undefined);
    setCorrection(undefined);
    implementationKey.current = publicationKey.current = verificationKey.current = undefined;
  }
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFilters(new URLSearchParams({ q: query, ...(status ? { state: status } : {}), ...(kind ? { kind } : {}) }).toString());
  }
  async function update(body: object) {
    if (!detail) return;
    await action({ id: detail.id, revision: detail.revision, ...body });
    show(await conversationRequest<Detail>(detailAt(detail.id)));
    setItems(await conversationRequest<Item[]>(`${endpoint}?${filters}`));
  }

  const proposal = detail?.document;
  const editing = detail && ["generated", "under-review", "conflict"].includes(detail.state);
  const brief = detail && proposal?.kind === "improvement-proposal" ? implementationBrief(
    detail.id, detail.acceptedRevision ?? detail.revision, proposal, detail.evidence, instructions,
    detail.verification.find(item => item.id === correction)?.results,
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
            })}>Revision {item.revision}</button>)}</div>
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
            <button type="button" className={buttonStyles.primary} disabled={pending || !workflow || !proposal.target.revision || !proposal.target.repository}
              onClick={() => void operate(async () => {
                const result = await action<{ runId: string }>({ action: "implement", id: detail.id, revision: detail.revision,
                  workflowId: workflow, instructions, correctionId: correction, requestId: implementationKey.current ??= crypto.randomUUID() });
                if (result.runId) show(await conversationRequest<Detail>(detailAt(detail.id)));
                implementationKey.current = undefined;
              })}>Authorise implementation Run</button>
          </>}
        </>}
        {proposal.kind === "improvement-proposal" && detail.acceptedRevision &&
          ["agent","workflow"].includes(proposal.target.kind) && <button type="button" className={buttonStyles.secondary}
            disabled={pending || !detail.definition || detail.definition.revision === proposal.target.revision} onClick={() => void operate(async () => {
              const data = await conversationRequest<Observation>(`${detailAt(detail.id)}&definitionEvidence=1`);
              setObserved({ attempt: null, data });
              setResults(proposal.acceptanceCriteria.map((_, i) => ({ criterion: i + 1, outcome: "not-verifiable", findings: "" })));
              verificationKey.current = undefined;
            })}>Inspect current definition revision</button>}
        {detail.attempts.length > 0 && <section className="space-y-3">
          <h3 className="font-semibold">Implementation attempts</h3>
          {detail.attempts.map(attempt => <article key={attempt.requestId} className="space-y-2 rounded-md border border-border p-3 text-sm">
            <p><Link className="underline" href={`/workflows/runs/${attempt.runId}`}>{attempt.workflowId} Run</Link> · {attempt.status}</p>
            {attempt.pullRequestUrl && <a className="block underline" href={attempt.pullRequestUrl}>Open pull request</a>}
            {attempt.pullRequestNumber && attempt.status === "succeeded" && <button type="button" className={buttonStyles.secondary}
              disabled={pending} onClick={() => void operate(async () => {
                setObserved({ attempt: attempt.requestId, data: await conversationRequest<Observation>(`${detailAt(detail.id)}&attempt=${attempt.requestId}`) });
                setResults(proposal.kind === "improvement-proposal" ? proposal.acceptanceCriteria.map((_, i) =>
                  ({ criterion: i + 1, outcome: "not-verifiable", findings: "" })) : []);
                verificationKey.current = undefined;
              })}>Inspect current head and checks</button>}
            <details><summary className="cursor-pointer">Approved brief</summary><pre className="whitespace-pre-wrap break-words">{attempt.brief}</pre></details>
          </article>)}
        </section>}
        {observed && proposal.kind === "improvement-proposal" && <section className="space-y-3 rounded-md border border-border p-3">
          <h3 className="font-semibold">Verify {observed.attempt ? "pull request head" : "definition revision"}</h3>
          <p className="break-words text-sm">Git revision <code>{observed.data.head}</code>
            {"state" in observed.data && ` · ${observed.data.merged ? "merged" : observed.data.state}`}</p>
          <p className="text-sm">Observed {new Date(observed.data.observedAt).toLocaleString()}</p>
          {"checks" in observed.data && <ul className="list-disc ps-5 text-sm">{observed.data.checks?.length ? observed.data.checks.map((check, i) =>
            <li key={i}>{check.name} · {check.conclusion ?? check.status}</li>) : <li>Check results unavailable.</li>}</ul>}
          {results.map((result, i) => <fieldset key={result.criterion} className="space-y-1">
            <legend className="font-medium">{proposal.acceptanceCriteria[i]}</legend>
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
        </section>}
        {detail.verification.map(record => {
          const head = observed?.attempt === record.requestId ? observed.data.head
            : record.requestId === null ? detail.definition?.revision
            : currentHead?.key === record.id ? currentHead.head : undefined;
          const satisfied = record.results.filter(result => result.outcome === "satisfied").length;
          return <article key={record.id} className="space-y-2 rounded-md border border-border p-3 text-sm">
          <h3 className="font-semibold">Verification at <code>{record.implementationRevision.slice(0, 12)}</code></h3>
          <p>{satisfied} of {record.results.length} criteria satisfied</p>
          {head && head !== record.implementationRevision && <p role="status">Outdated. The implementation revision changed.</p>}
          {head === null && <p role="status">Current revision evidence is unavailable.</p>}
          <ul className="list-disc space-y-1 ps-5">{record.results.map(result => <li key={result.criterion}>
            Criterion {result.criterion} · {result.outcome.replaceAll("-", " ")} · {result.findings}</li>)}</ul>
          <div className="flex flex-wrap gap-2">
            {record.results.some(result => result.outcome !== "satisfied") && detail.state === "accepted" &&
              <button type="button" className={buttonStyles.secondary} onClick={() => {
                setCorrection(record.id);
                implementationKey.current = undefined;
              }}>Include findings in correction brief</button>}
            <button type="button" disabled={pending || Boolean(head && head !== record.implementationRevision)}
              className={buttonStyles.secondary} onClick={() => void operate(async () => {
              const knowledge = await action<{ id: string }>({ action: "retain", id: detail.id, recordId: record.id });
              router.push(`/advisor/knowledge?proposal=${encodeURIComponent(knowledge.id)}`);
            })}>Review findings as knowledge</button>
          </div>
        </article>})}
      </>}
    </section>
  </div>;
}
