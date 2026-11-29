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

async function database(t, url) {
  const directory = await mkdtemp(join(tmpdir(), "adt-advisor-"));
  const pool = runtimePostgresPool({ connectionString: url });
  t.after(async () => { await pool.end(); await rm(directory, { recursive: true, force: true }); });
  await initializeRuntimeDatabase(pool, join(directory, "root.json"));
  return new PostgresWorkflowDatabase(pool);
}

const plain = process.env.ADT_TEST_ADVISOR_POSTGRES_URL;
const semantic = process.env.ADT_TEST_ADVISOR_PGVECTOR_URL;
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
  assert.equal(result.retrieval.semantic, "pgvector_unavailable");
  assert.equal(result.results[0].metadata.id, "time-budget");
  assert.equal(providerCalls, 0);

  const unrelated = knowledgeSource();
  unrelated.change([]);
  const other = new KnowledgeSearchIndex(db, { ...context, repositoryId: 52 }, unrelated, async () => undefined);
  assert.deepEqual((await other.search({ query: "timeout" })).results, []);
  assert.equal((await index.manage("status")).documents, 2);
});

test("pgvector uses published chunks, reuses unchanged embeddings, rebuilds by configuration and handles Git removal", { skip: !semantic }, async t => {
  const db = await database(t, semantic);
  const source = knowledgeSource();
  let key = "fixture-v1";
  let fail = false;
  const calls = [];
  const index = new KnowledgeSearchIndex(db, context, source, async () => ({
    key, provider: "openai", model: "fixture", dimensions: 3, batchSize: 8,
    async embed(inputs) {
      calls.push(inputs);
      if (fail) throw Error("fixture unavailable");
      return inputs.map(input => /credentials|latency|Runtime/i.test(input) ? [1, 0, 0] : [0, 1, 0]);
    },
  }));
  const first = await index.search({ query: "latency" });
  assert.equal(first.retrieval.mode, "hybrid", JSON.stringify(first.retrieval));
  assert.equal(first.results[0].metadata.id, "time-budget");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], ["latency"]);

  await index.search({ query: "latency" });
  assert.equal(calls.length, 3);
  const stored = await index.manage("status");
  assert.equal(stored.embedded, stored.chunks);
  key = "fixture-v2";
  fail = true;
  const fallback = await index.search({ query: "timeout" });
  assert.equal(fallback.retrieval.mode, "lexical");
  assert.equal(fallback.retrieval.semantic, "embedding_unavailable");
  assert.equal(fallback.results[0].metadata.id, "time-budget");
  fail = false;
  await index.manage("rebuild");
  source.change([knowledgeEntry("model-selection", "New verified evidence.", "superseded", next)]);
  assert.deepEqual((await index.search({ query: "latency" })).results, []);
  assert.equal((await index.manage("status")).documents, 1);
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
    completed_at='2026-11-01T10:00:10Z' WHERE id=?`).bind(value.id).run();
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
