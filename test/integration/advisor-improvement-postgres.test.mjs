import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initializeRuntimeDatabase, runtimePostgresPool } from "../../adt-runtime/dist/postgres.js";
import { PostgresWorkflowDatabase } from "../../adt-runtime/dist/workflow-database.js";
import { D1WorkflowRunStorage } from "../../lib/workflow-d1-storage.ts";
import { executionAnalytics } from "../../lib/adt-execution-analytics.ts";
import { KnowledgeSearchIndex } from "../../lib/knowledge-search-index.ts";
import { resolveObservedEvidence, withObservedEvidence } from "../../lib/adt-evidence.ts";
import { WorkflowProposals } from "../../lib/workflow-proposals.ts";
import { knowledgeDocumentSchema, searchKnowledge } from "../../lib/advisor-knowledge.ts";
import { AgentJournal } from "../../lib/agent-journal.ts";
import { context, run } from "../support/advisor-fixtures.mjs";
import { freezeKnowledgeContext } from "../../lib/workflow-knowledge-context.ts";
import { knowledgeFixture, document } from "../support/knowledge-fixture.mjs";

async function database(t, url) {
  const directory = await mkdtemp(join(tmpdir(), "adt-advisor-"));
  const pool = runtimePostgresPool({ connectionString: url });
  t.after(async () => { await pool.end(); await rm(directory, { recursive: true, force: true }); });
  await initializeRuntimeDatabase(pool, join(directory, "root.json"));
  return new PostgresWorkflowDatabase(pool);
}

const plain = process.env.ADT_TEST_ADVISOR_POSTGRES_URL;
const semantic = process.env.ADT_TEST_ADVISOR_PGVECTOR_URL;
const semanticLifecycle = process.env.ADT_TEST_ADVISOR_PGVECTOR_LIFECYCLE_URL;
const main = "a".repeat(40);
const next = "b".repeat(40);

function knowledgeEntry(id, body, status = "active", fileSha = main) {
  const parsed = knowledgeDocumentSchema.parse({ metadata: { id, title: id, type: "finding", status, tags: ["tools"] }, body });
  return { ...parsed, path: `advisor/knowledge/${id}.md`, revision: main, fileSha };
}

function knowledgeSource() {
  let revision = main;
  let documents = [
    knowledgeEntry("time-budget", "# Runtime\n\nRepeated timeout while waiting for credentials."),
    knowledgeEntry("model-selection", "# Provider\n\nUpgrade from the obsolete chat model.", "active", next),
  ];
  return {
    async revision() { return revision; },
    async snapshot() { return { revision, documents: documents.map(value => ({ ...value, revision })), invalidCount: 0 }; },
    async read(id) { return documents.find(value => value.metadata.id === id); },
    async search(query) { return searchKnowledge(documents, query); },
    change(newDocuments) { revision = next; documents = newDocuments; },
  };
}

test("ordinary PostgreSQL starts with lexical search and excludes another repository", { skip: !plain }, async t => {
  const db = await database(t, plain);
  const source = knowledgeSource();
  let providerCalls = 0;
  const index = new KnowledgeSearchIndex(db, context, source, async () => { providerCalls++; throw Error("unexpected"); });
  const result = await index.search({ query: "timeout", tags: ["tools"] });
  assert.equal(result.retrieval.mode, "lexical");
  assert.equal(result.retrieval.semantic, "pgvector_binaries_missing");
  assert.equal(result.results[0].metadata.id, "time-budget");
  assert.equal(providerCalls, 0);

  const unrelated = knowledgeSource();
  unrelated.change([]);
  const other = new KnowledgeSearchIndex(db, { ...context, repositoryId: 52 }, unrelated, async () => undefined);
  assert.deepEqual((await other.search({ query: "timeout" })).results, []);
  assert.equal((await index.manage("status")).documents, 2);

  const privateFailure = "private knowledge revision response";
  const failedRevision = new KnowledgeSearchIndex(db, context, { ...source, async revision() {
    throw Object.assign(Error(privateFailure), { evidence: { cause: "http_rejected", upstreamStatus: 403, component: "github" } });
  } }, async () => assert.fail("Unavailable pgvector must not call the provider"));
  const degraded = await failedRevision.manage("status");
  assert.equal(degraded.revision, null);
  assert.equal(degraded.documents, 2);
  assert.equal(degraded.lexical, "available");
  assert.deepEqual(degraded.failure, { cause: "http_rejected", upstreamStatus: 403, component: "github", stage: "repository" });
  assert.doesNotMatch(JSON.stringify(degraded), new RegExp(privateFailure));
});

for (const [variable, expected] of [["ADT_TEST_ADVISOR_PGVECTOR_DISABLED_URL", "pgvector_disabled"],
  ["ADT_TEST_ADVISOR_PGVECTOR_PRIVATE_URL", "pgvector_inaccessible"]]) {
  test(`real PostgreSQL reports ${expected} with lexical retrieval available`, { skip: !process.env[variable] }, async t => {
    const db = await database(t, process.env[variable]);
    const index = new KnowledgeSearchIndex(db, context, knowledgeSource(), async () => assert.fail("Unavailable pgvector must not call the provider"));
    const status = await index.manage("status");
    assert.equal(status.semantic, expected);
    assert.equal(status.lexical, "available");
    assert.equal(status.indexedRevision, null);
    assert.equal((await index.search({ query: "timeout" })).results[0].metadata.id, "time-budget");
  });
}

test("pgvector uses published chunks, reuses unchanged embeddings, rebuilds by configuration and handles Git removal", { skip: !semantic }, async t => {
  const db = await database(t, semantic);
  const source = knowledgeSource();
  let key = "fixture-v1";
  let fail = false;
  const privateFailure = "synthetic-private-provider-reply";
  const calls = [];
  const index = new KnowledgeSearchIndex(db, context, source, async () => ({
    key, provider: "openai", model: "fixture", dimensions: 3, batchSize: 1,
    async embed(inputs) {
      calls.push(inputs);
      if (fail) throw Object.assign(Error(privateFailure), { evidence: {
        cause: "http_rejected", upstreamStatus: 429,
      } });
      return inputs.map(input => /credentials|latency|Runtime/i.test(input) ? [1, 0, 0] : [0, 1, 0]);
    },
  }), async () => ({ enabled: true, invalid: false,
    configuration: { connectionId: "fixtures", model: "fixture", dimensions: 3, batchSize: 1, protocol: "native" } }));
  assert.equal((await new KnowledgeSearchIndex(db, context, source, async () => undefined).manage("status")).semantic, "embedding_not_configured");
  assert.equal((await index.manage("status")).semantic, "index_incomplete");
  assert.equal(calls.length, 0);
  const partial = await index.manage("refresh");
  assert.equal(partial.embedded, 1);
  assert.ok(partial.chunks > partial.embedded);
  assert.equal(partial.configuration.connectionId, "fixtures");
  for (let i = partial.embedded; i < partial.chunks; i++) await index.manage("refresh");
  const first = await index.search({ query: "latency" });
  assert.equal(first.retrieval.mode, "hybrid", JSON.stringify(first.retrieval));
  assert.equal(first.results[0].metadata.id, "time-budget");
  assert.equal(calls.length, partial.chunks + 1);
  assert.deepEqual(calls.at(-1), ["latency"]);
  assert.equal(new Set(calls.slice(0,-1).flat()).size, partial.chunks);

  await index.search({ query: "latency" });
  assert.equal(calls.length, partial.chunks + 2);
  const stored = await index.manage("status");
  assert.equal(stored.embedded, stored.chunks);
  key = "fixture-v2";
  fail = true;
  const failure = await index.manage("refresh");
  assert.equal(failure.failed, 1);
  assert.ok(failure.retryAt);
  assert.deepEqual(failure.failure, { cause: "http_rejected", upstreamStatus: 429, stage: "embedding" });
  assert.deepEqual((await index.manage("status")).lastIndexFailure, failure.failure);
  const fallback = await index.search({ query: "timeout" });
  assert.equal(fallback.retrieval.mode, "lexical");
  assert.equal(fallback.retrieval.semantic, "embedding_unavailable");
  assert.deepEqual(fallback.retrieval.failure, failure.failure);
  assert.doesNotMatch(JSON.stringify(fallback), new RegExp(privateFailure));
  assert.equal(fallback.results[0].metadata.id, "time-budget");
  fail = false;
  await index.manage("rebuild");
  source.change([knowledgeEntry("model-selection", "New verified evidence.", "superseded", next)]);
  assert.deepEqual((await index.search({ query: "latency" })).results, []);
  assert.equal((await index.manage("status")).documents, 1);
});

test("Git supersession controls indexed and fallback retrieval before paging and Workflow context freezing", { skip: !semanticLifecycle }, async t => {
  const db = await database(t, semanticLifecycle);
  const git = knowledgeFixture();
  for (const id of ["a-prior", "b-ordinary", "c-ordinary", "z-applicable"]) git.add(document(id, {
    applicableRevisions: id === "z-applicable" ? [{ kind: "workflow", id: "review", revision: next }] : [],
  }));
  const search = { query: "retry", workflowId: "review", workflowRevision: next, limit: 1 };
  const scope = { ...context, installationId: 9 };
  const make = provider => new KnowledgeSearchIndex(db, scope, git.repository, provider);
  const lexical = make(async () => undefined);
  assert.equal((await lexical.search(search)).results[0].metadata.id, "z-applicable");
  assert.equal((await git.repository.search(search)).results[0].metadata.id, "z-applicable");
  assert.equal((await lexical.search({ ...search, offset: 1 })).results[0].metadata.id, "a-prior");
  await git.repository.publish(document("replacement", { relationships: [{ kind: "supersedes", id: "a-prior" }] }), null, "reviewer");
  const hybrid = make(async () => ({ key: "authority-test", provider: "openai", model: "fixture", dimensions: 3, batchSize: 8,
    embed: async inputs => inputs.map(() => [1, 0, 0]) }));
  assert.equal((await hybrid.manage("status")).semantic, "index_incomplete");
  assert.equal((await hybrid.manage("refresh")).semantic, "ready");
  const read = { ...search, limit: 4 };
  const retrievers = [lexical, hybrid, git.repository];
  for (const retriever of retrievers) {
    const page = await retriever.search(read);
    assert.equal(page.results[0].metadata.id, "z-applicable");
    assert.ok(!page.results.some(item => item.metadata.id === "a-prior"));
    assert.equal((await retriever.search({ id: "a-prior" })).lifecycle.supersededBy[0].id, "replacement");
    assert.equal((await retriever.search({ status: "superseded" })).results[0].metadata.id, "a-prior");
  }
  assert.equal((await hybrid.search(read)).retrieval.mode, "hybrid");
  const frozen = await freezeKnowledgeContext(() => hybrid.search(read));
  assert.equal(frozen.retrieval, "hybrid");
  assert.ok(frozen.included.some(item => item.id === "replacement"));
  assert.ok(!frozen.included.some(item => item.id === "a-prior"));
});

test("cross-run analytics count retries, collapse overlapping waits and retain missing usage", { skip: !plain }, async t => {
  // This isolated scope shares the initialized test database.
  const pool = runtimePostgresPool({ connectionString: plain });
  t.after(() => pool.end());
  const db = new PostgresWorkflowDatabase(pool);
  const storage = new D1WorkflowRunStorage(db);
  const scope = { ...context, repositoryId: 97 };
  const value = run({ repositoryContext: scope, agentRevisions: { analyst: main }, revision: main });
  await storage.createRun(value);
  await storage.ensureGraphActivation(value.id, "analyse", "analytics-activation");
  await storage.claimGraphNode(value.id, "analyse", "PRIVATE REQUEST", "analytics-activation");
  await storage.failStep(value.id, "analyse", 1, 1, { category: "provider_timeout", safeMessage: "PRIVATE FAILURE", retryable: true });
  await storage.createAutomaticRetryAttempt(value.id, "analyse", "analytics-activation");
  await storage.claimGraphNode(value.id, "analyse", "PRIVATE RETRY", "analytics-activation");
  const journal = new AgentJournal(db);
  await journal.create({ id: "analytics-journal", nodeId: "analyse", activationId: "analytics-activation",
    generation: 1, runId: value.id, iteration: 1, attempt: 2, provider: "openai-agents", model: "effective-model", input: "PRIVATE PROMPT" });
  await storage.completeStep(value.id, "analyse", 1, 2, "PRIVATE OUTPUT");
  await storage.completeRun(value.id, "analyse", "PRIVATE OUTPUT");
  await db.prepare(`UPDATE workflow_runs SET created_at='2026-11-01T10:00:00Z',started_at='2026-11-01T10:00:00Z',
    completed_at='2026-11-01T10:00:10Z',execution_overrides=?::json WHERE id=?`)
    .bind(JSON.stringify([{ nodeId: "analyse", model: "per-node-model", reasoningEffort: "high", verbosity: "low" }]), value.id).run();
  await db.prepare(`INSERT INTO workflow_approvals
    (request_id,run_id,workflow_generation,node_id,activation_id,interrupt_id,message,review_text,status,requested_at,approved_at,consumed_at)
    VALUES (?,?,1,'review','first','a','PRIVATE','PRIVATE','approved','2026-11-01T10:00:01Z','2026-11-01T10:00:04Z','2026-11-01T10:00:04Z'),
           (?,?,1,'review','second','b','PRIVATE','PRIVATE','approved','2026-11-01T10:00:03Z','2026-11-01T10:00:05Z','2026-11-01T10:00:05Z')`)
    .bind(crypto.randomUUID(), value.id, crypto.randomUUID(), value.id).run();
  const window = { createdAfter: "2026-11-01T00:00:00Z", createdBefore: "2026-11-02T00:00:00Z" };
  const metrics = await executionAnalytics(db, scope, { ...window, agentRevision: main });
  assert.equal(metrics.sampleSize, 1);
  assert.equal(metrics.retries, 1);
  assert.equal(metrics.activations, 1);
  assert.equal(metrics.attempts, 2);
  assert.equal(metrics.meanCompletedDurationMs, 10_000);
  assert.equal(metrics.recordedHumanWaitMs, 4_000);
  assert.equal(metrics.meanDurationExcludingRecordedHumanWaitMs, 6_000);
  assert.equal(metrics.tokens.recordedTotal, null);
  assert.equal(metrics.ratesAmongTerminalRuns.succeeded, 1);
  assert.doesNotMatch(JSON.stringify(metrics), /PRIVATE/);
  const exact = await executionAnalytics(db, scope, { ...window, model: "effective-model", attempt: 2 });
  assert.equal(exact.attempts, 1);
  assert.equal(exact.retries, 1);
  assert.equal(exact.effectiveConfigurations[0].modelSource, "provider-journal");
  const reconstructed = await executionAnalytics(db, scope, { ...window, model: "per-node-model" });
  assert.equal(reconstructed.attempts, 1);
  assert.equal(reconstructed.effectiveConfigurations[0].modelSource, "frozen-settings");
  assert.equal(reconstructed.effectiveConfigurations[0].configuredReasoningEffort, "high");
  assert.equal(reconstructed.effectiveConfigurations[0].configuredVerbosity, "low");
  assert.equal((await executionAnalytics(db, scope, { ...window, model: "gpt-5" })).attempts, 0);
  assert.equal((await executionAnalytics(db, { ...scope, installationId: 12 }, window)).sampleSize, 0);
});

test("citation validity and proposal reviews remain scoped and durable across database clients", { skip: !plain }, async t => {
  const pool = runtimePostgresPool({ connectionString: plain });
  t.after(() => pool.end());
  const db = new PostgresWorkflowDatabase(pool);
  const storage = new D1WorkflowRunStorage(db);
  const value = run({ repositoryContext: context });
  await storage.createRun(value);
  await storage.ensureGraphActivation(value.id, "analyse", "proposal-origin");
  await storage.claimGraphNode(value.id, "analyse", "Investigate", "proposal-origin");
  await new AgentJournal(db).create({ id: "proposal-journal", nodeId: "analyse", activationId: "proposal-origin",
    generation: 1, runId: value.id, iteration: 1, attempt: 1, provider: "openai-agents", model: "fixture", input: "Investigate" });
  const result = withObservedEvidence("adt_execution_read",
    { id: value.id, workflowId: value.workflowId, workflowRevision: main, generation: 1 }, "observed-call");
  await db.prepare("UPDATE agent_continuations SET state='completed' WHERE id='proposal-journal'").run();
  await storage.completeStep(value.id, "analyse", 1, 1, "Evidence");
  await storage.completeRun(value.id, "analyse", "Evidence");

  await db.prepare(`INSERT INTO agent_tool_invocations
    (id,continuation_id,turn,ordinal,provider_call_id,tool_key,alias,frozen_json,arguments_json,target,fingerprint,state,result_json,admission_id,created_at)
    VALUES ('observed-call','proposal-journal',1,1,'call','adt_execution_read','adt_execution_read','{}','{}','fixture','fixture',
      'completed',?,'admitted',1)`).bind(JSON.stringify({ ok: true, result })).run();
  const reference = result.evidence[0].reference;
  const invalid = "0".repeat(64);
  const origin = { nodeId: "analyse", activationId: "proposal-origin" };
  assert.deepEqual((await resolveObservedEvidence(db, context, value.id, origin, [reference, invalid])).map(x => x.status),
    ["verified", "unverifiable"]);
  assert.equal((await resolveObservedEvidence(db, context, value.id, { ...origin, activationId: "other" }, [reference]))[0].status, "unverifiable");

  // A committed proposal projection records its generated output and revisions separately.
  const { createHash } = await import("node:crypto");
  const scope = createHash("sha256").update(JSON.stringify([context.repositoryId, context.installationId, context.owner, context.repository, context.branch, context.root])).digest("hex");
  const id = "f".repeat(64);
  const proposal = { version: 1, kind: "artifact-proposal", title: "Retry prompt", metadata: { id: "retry-prompt",
    title: "Retry prompt", description: "", type: "prompt", tags: [], aliases: [] }, body: "Original draft.\n",
    expectedRevision: null, rationale: "Reuse validated guidance", evidence: [reference] };
  await db.prepare(`INSERT INTO workflow_proposal_outputs VALUES (?,?,?,1,?,?,2,?)`)
    .bind(value.id,"result","offer","analyse","proposal-origin",JSON.stringify(proposal)).run();
  await db.prepare(`INSERT INTO workflow_proposals(id,repository_scope,run_id,activation_id,kind) VALUES (?,?,?,?,'artifact-proposal')`)
    .bind(id,scope,value.id,"result").run();
  await db.prepare(`INSERT INTO workflow_proposal_revisions(proposal_id,revision,document) VALUES (?,1,?)`)
    .bind(id,JSON.stringify(proposal)).run();

  const proposals = new WorkflowProposals(db, context);
  await assert.rejects(new WorkflowProposals(db, { ...context, branch: "other" }).detail(id), /proposal_not_found/);
  await assert.rejects(proposals.claimArtifact(id, 1, crypto.randomUUID(), 10), /proposal_conflict/);
  assert.equal((await proposals.detail(id)).evidence[0].status, "verified");
  await proposals.update(id, 1, "edit", 10, { ...proposal, body: "Reviewed draft.\n" });
  await assert.rejects(proposals.update(id, 1, "accept", 10), /proposal_conflict/);
  await new WorkflowProposals(db, context).update(id, 2, "accept", 10);
  assert.equal((await proposals.revision(id, 1)).body, "Original draft.\n");
  await assert.rejects(proposals.update(id, 2, "edit", 10, proposal), /proposal_conflict/);
  const requestId = crypto.randomUUID();
  assert.equal((await proposals.claimArtifact(id, 2, requestId, 10)).claimed, true);
  assert.equal((await proposals.claimArtifact(id, 2, requestId, 10)).claimed, false);
  await proposals.finishArtifact(id, requestId, 10, "uncertain");
  assert.equal((await proposals.claimArtifact(id, 2, crypto.randomUUID(), 10)).claimed, false);
});

test("accepted improvements freeze their implementation request and exact criterion evidence", { skip: !plain }, async t => {
  const pool = runtimePostgresPool({ connectionString: plain });
  t.after(() => pool.end());
  const db = new PostgresWorkflowDatabase(pool);
  const storage = new D1WorkflowRunStorage(db);
  const scope = { ...context, repositoryId: 132 };
  const origin = run({ repositoryContext: scope });
  await storage.createRun(origin);
  await storage.ensureGraphActivation(origin.id, "analyse", "improvement-origin");
  await storage.claimGraphNode(origin.id, "analyse", "Investigate", "improvement-origin");
  await storage.completeStep(origin.id, "analyse", 1, 1, "Evidence");
  await storage.completeRun(origin.id, "analyse", "Evidence");
  const { agentDigest } = await import("../../lib/agent-journal.ts");
  const repositoryScope = agentDigest([scope.repositoryId, scope.installationId, scope.owner, scope.repository, scope.branch, scope.root]);
  const proposalId = "e".repeat(64);
  const proposal = { version: 1, kind: "improvement-proposal", title: "Record timeout evidence", summary: "Preserve outcomes",
    target: { kind: "code", id: "adt-runtime", repository: "acme/managed-code", revision: main }, evidence: [],
    problem: "Execution timeout details are missing", proposedChange: "Record safe timing diagnostics", expectedBenefit: "Symptoms are observable",
    risks: [], dependencies: [], acceptanceCriteria: ["No execution content is included"], verificationApproach: "Inspect structured diagnostics",
    effort: "small", priority: "medium" };
  await db.prepare("INSERT INTO workflow_proposal_outputs VALUES (?,?,?,1,?,?,2,?)")
    .bind(origin.id,"result","offer","analyse","improvement-origin",JSON.stringify(proposal)).run();
  await db.prepare("INSERT INTO workflow_proposals(id,repository_scope,run_id,activation_id,kind) VALUES (?,?,?,?,'improvement-proposal')")
    .bind(proposalId,repositoryScope,origin.id,"result").run();
  await db.prepare("INSERT INTO workflow_proposal_revisions(proposal_id,revision,document) VALUES (?,1,?)")
    .bind(proposalId, JSON.stringify(proposal)).run();

  const current = new WorkflowProposals(db, scope);
  const requestId = crypto.randomUUID();
  const managed = { environmentKey: "runner", managed: true, owner: "acme", repository: "managed-code",
    repositoryId: 211, installationId: 90, baseBranch: "main" };
  const implementation = run({ repositoryContext: scope, initialInput: "Human-approved brief",
    managedCodeRepositoryContexts: { analyst: managed } });
  await storage.createRun(implementation);
  await assert.rejects(current.linkImplementation(proposalId, 1, requestId, implementation, 1), /proposal_conflict/);
  await current.update(proposalId, 1, "review", 1);
  await current.update(proposalId, 1, "accept", 1);
  await assert.rejects(current.linkImplementation(proposalId, 1, requestId, {
    ...implementation, managedCodeRepositoryContexts: { analyst: { ...managed, repository: "other" } },
  }, 1), /permission_denied/);
  await current.linkImplementation(proposalId, 1, requestId, implementation, 1);
  await current.linkImplementation(proposalId, 1, requestId, implementation, 1);
  await assert.rejects(current.linkImplementation(proposalId, 1, requestId, {
    ...implementation, initialInput: "Changed brief",
  }, 1), /proposal_conflict/);
  assert.equal((await current.detail(proposalId)).attempts.length, 1);

  await storage.ensureGraphActivation(implementation.id, "analyse", "implementation");
  await storage.claimGraphNode(implementation.id, "analyse", implementation.initialInput, "implementation");
  await storage.completeStep(implementation.id, "analyse", 1, 1, "Change completed");
  await storage.completeRun(implementation.id, "analyse", "Change completed");
  const recordId = crypto.randomUUID();
  const results = [{ criterion: 1, outcome: "not-verifiable", findings: "CI output is unavailable." }];
  const observed = { head: next, pullRequestNumber: 12, state: "open", merged: false,
    observedAt: new Date().toISOString(), checks: null, codeRunStatus: "succeeded" };
  await assert.rejects(current.verify(proposalId, recordId, requestId, main, results, observed, 1), /proposal_conflict/);
  await current.verify(proposalId, recordId, requestId, next, results, observed, 1);
  await assert.rejects(current.verify(proposalId, recordId, requestId, next,
    [{ ...results[0], outcome: "satisfied" }], observed, 1), /proposal_conflict/);
  const observedReview = (await current.detail(proposalId)).verification[0];
  assert.equal(observedReview.implementationRevision, next);
  assert.equal(observedReview.results[0].outcome, "not-verifiable");
});
