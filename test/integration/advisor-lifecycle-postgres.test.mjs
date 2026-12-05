import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initializeRuntimeDatabase, runtimePostgresPool } from "../../adt-runtime/dist/postgres.js";
import { createRuntimeServer } from "../../adt-runtime/dist/server.js";
import { createRuntimeApplication } from "../../adt-runtime/dist/workflow-application.js";
import { recordManagementNonce } from "../../adt-runtime/dist/operational-settings.js";
import { runtimeControl } from "../../lib/runtime-service-client.ts";
import { implementationEvidenceChanged } from "../../adt-runtime/src/advisor-proposal-contract.ts";
import { context } from "../support/advisor-fixtures.mjs";
import { installTsxHook } from "../render-tsx.mjs";

const url = process.env.ADT_TEST_ADVISOR_LIFECYCLE_URL;
const sha = text => createHash("sha1").update(text).digest("hex");
const json = (value, status = 200) => Response.json(value, { status });
const fixture = name => readFile(new URL(`../../test-fixtures/advisor-workflows/${name}`, import.meta.url), "utf8").then(JSON.parse);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test("Worker review, managed publication and continuation, grounded read-only verification and definition recovery use durable Runtime state", {
  skip: !url, timeout: 120_000,
}, async t => {
  const pool = runtimePostgresPool({ connectionString: url });
  const directory = await mkdtemp(join(tmpdir(), "adt-advisor-lifecycle-"));
  const authSecret = "advisor-lifecycle-fixture-signing-key".repeat(2);
  const reviewer = { githubId: 8, login: "reviewer" };
  const operator = { githubId: 9, login: "operator" };
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const env = { ADT_RUNTIME_AUTH_SECRET: authSecret, ADT_RUNTIME_WRAPPING_PUBLIC_KEY: publicKey,
    ADT_RUNTIME_WORKER_URL: "https://worker-fixture.example", SESSION_SECRET: authSecret,
    ADT_PERMISSION_RECOVERY_ADMINISTRATORS: `${context.repositoryId}:${operator.githubId}`,
    ADT_RUNTIME_EMBEDDING_CONNECTION: "fixture", ADT_RUNTIME_EMBEDDING_MODEL: "text-embedding-3-small",
    ADT_RUNTIME_EMBEDDING_DIMENSIONS: "1536",
    CODEX_RUNNER_BASE_URL: "https://runner-fixture.example", CODEX_RUNNER_ACCESS_CLIENT_ID: "test-id",
    CODEX_RUNNER_ACCESS_CLIENT_SECRET: "test-secret", CODEX_RUNNER_SHARED_SECRET: authSecret };
  const appEnv = { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: privateKey, GITHUB_APP_CLIENT_ID: "test-client",
    GITHUB_APP_CLIENT_SECRET: "test-client-secret", GITHUB_ARTIFACT_REPOSITORY_OWNER: context.owner,
    GITHUB_ARTIFACT_REPOSITORY_NAME: context.repository, GITHUB_ARTIFACT_REPOSITORY_BRANCH: context.branch };
  const previousEnv = Object.fromEntries(Object.keys(appEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, appEnv);
  const cf = Symbol.for("__cloudflare-context__");
  const previousContext = globalThis[cf];
  globalThis[cf] = { env };
  const previousFetch = globalThis.fetch;
  let runtime, application;
  t.after(async () => {
    await application?.stop();
    await runtime?.close();
    await pool.end();
    globalThis.fetch = previousFetch;
    globalThis[cf] = previousContext;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  const definitions = new Map();
  function put(path, value) {
    const raw = JSON.stringify(value);
    const file = { sha: sha(raw), content: Buffer.from(raw).toString("base64") };
    definitions.set(path, file);
    return file.sha;
  }
  const runnerAgent = { schemaVersion: 2, id: "implementation-agent", name: "Implementation agent", description: "", status: "draft",
    connectionKey: "codex-primary", prompt: { source: "custom", text: "Implement the authorised brief." },
    adapterOptions: { environmentKey: "runner", managedGit: true }, tools: [] };
  const studyAgent = { schemaVersion: 2, id: "advisor", name: "Advisor", description: "", status: "draft", executionPolicy: "read-only",
    connectionKey: "fixture", adapterOptions: {}, prompt: { source: "custom", text: "Generate the proposals." }, tools: [] };
  const verifierAgent = { ...studyAgent, id: "verification-agent", name: "Verifier", prompt: { source: "custom", text: "Assess approved criteria." },
    tools: ["adt_execution_metrics"] };
  const makeWorkflow = (id, agentId) => ({ schemaVersion: 2, id, name: id, description: "", status: "draft", executionPolicy: "read-only",
    nodes: [{ id: "analyse", blockType: "agent", blockVersion: 1, config: { agentId } }], edges: [], limits: { maxStepExecutions: 2 } });
  const generator = makeWorkflow("generate-improvements", "advisor");
  generator.nodes.push({ id: "offer", blockType: "improvement-proposal", blockVersion: 1, config: {} });
  generator.edges.push({ id: "analyse-to-offer", source: "analyse", target: "offer" });
  const managedWorkflow = await fixture("managed-implementation.workflow.json");
  const verifierWorkflow = makeWorkflow("advisor-verification", "verification-agent");
  const targetWorkflow = makeWorkflow("target-workflow", "advisor");
  const targetAgent = { ...studyAgent, id: "target-agent", name: "Target agent" };
  for (const agent of [studyAgent, runnerAgent, verifierAgent, targetAgent]) put(`agents/${agent.id}.agent.json`, agent);
  for (const workflow of [generator, managedWorkflow, verifierWorkflow, targetWorkflow]) put(`workflows/${workflow.id}.workflow.json`, workflow);

  const approvedBase = sha("managed baseline");
  let base = approvedBase;
  const prs = new Map(), jobs = new Map(), branches = new Map(), runnerStarts = [], gitMutations = [], stages = [];
  let verifierTurns = 0, forge = false, unavailablePull = false, unavailableDefinitions = false, continuation = true;
  const definitionWrites = new Map();
  const expiry = () => new Date(Date.now() + 60_000).toISOString();
  let actor = reviewer;
  const token = { token: "fixture-token", expiresAt: expiry(), permissions: { contents: "read" } };
  const access = { ...context, ...reviewer, repo: context.repository, ok: true, checkedAt: Date.now(),
    installationCredentialProvider: async capability => ({ ...token, permissions: { contents: capability === "write" ? "write" : "read" } }) };
  const requireWorker = installTsxHook();
  t.mock.method(requireWorker("../lib/auth.ts"), "requireApiRepositoryAccess", async () => ({ access: { ...access, ...actor },
    session: { id: "fixture-session", ...actor } }));
  const route = requireWorker("../app/api/advisor/improvements/route.ts");
  const indexRoute = requireWorker("../app/api/advisor/knowledge/index/route.ts");
  const resolveRun = requireWorker("../lib/workflow-run-admission.ts").resolveWorkflowRunSnapshot;

  const prValue = pr => ({ ...pr, node_id: `pr-node-${pr.number}`, html_url: `https://github.com/acme/managed-code/pull/${pr.number}`,
    head: { ref: pr.branch, sha: branches.get(pr.branch), repo: { id: 211 } }, base: { ref: "main", sha: base, repo: { id: 211 } },
    changed_files: 2 });
  globalThis.fetch = async (input, init = {}) => {
    const u = new URL(input instanceof Request ? input.url : input);
    const method = init.method ?? "GET", body = init.body ? JSON.parse(init.body) : undefined, path = u.pathname;
    if (u.host === "worker-fixture.example") {
      assert.equal(body.context.repositoryId, body.purpose === "publication" ? 211 : context.repositoryId);
      if (body.purpose === "publication") assert.match(body.authority, /^[A-Za-z0-9_-]{43}$/);
      return json({ protocolVersion: "adt-runtime-v1", ok: true, result: { ...token,
        permissions: body.capability === "write" ? { contents: "write" } : body.capability === "pull_requests" ? { pull_requests: "write" } : token.permissions } });
    }
    if (u.host === "runner-fixture.example") {
      if (path === "/v1/capabilities") return json({ protocolVersion: 1, runnerRevision: 22, runnerVersion: sha("runner"), codexVersion: "0.172.0",
        codexAvailable: true, deviceAuth: true, jobExecution: true, conversationContinuation: continuation });
      if (path === "/v1/environments") return json({ environments: [{ key: "runner", name: "Runner", ready: true, enabled: true,
        sandbox: "workspace-write", managedRepository: true }] });
      if (path.endsWith("/managed-repository")) return json({ environmentKey: "runner", managed: true, owner: "acme", repository: "managed-code", baseBranch: "main" });
      if (path === "/v1/auth/status") return json({ connected: true });
      if (path === "/v1/models") return json({ models: [{ id: "fixture", displayName: "Fixture", isDefault: true,
        defaultReasoningEffort: "medium", supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }] }] });
      if (path === "/v1/jobs" && method === "POST") {
        const { managedTask, conversationRef } = body;
        const source = managedTask.sourceBranch ? branches.get(managedTask.sourceBranch) : base;
        assert.equal(managedTask.expectedSourceRevision, source);
        if (managedTask.sourceBranch) {
          assert.equal(managedTask.expectedBaseRevision, base);
          assert.ok([...jobs.values()].some(job => job.jobId === conversationRef));
        }
        assert.equal(managedTask.expectedRepository.repo, "managed-code");
        const jobId = String(jobs.size + 1).padStart(48, "0"), branch = managedTask.sourceBranch ?? `adt/codex/${managedTask.taskId}`;
        jobs.set(managedTask.taskId, { branch, jobId });
        runnerStarts.push({ ...body, jobId });
        return json({ jobId, state: "queued" }, 202);
      }
      if (/^\/v1\/jobs\/[0-9]{48}$/.test(path)) return json({ jobId: path.split("/").at(-1), state: "completed", outputText: "Implemented and tested locally." });
      if (path === "/v1/repositories/publish") {
        const job = jobs.get(body.taskId);
        assert.ok(job);
        const commitSha = sha(body.taskId);
        branches.set(job.branch, commitSha);
        return json({ changed: true, branch: job.branch, baseBranch: "main", commitSha, repository: { owner: "acme", repo: "managed-code" } });
      }
      assert.fail(`Unexpected Runner operation ${method} ${path}`);
    }
    if (u.host !== "api.github.com") return previousFetch(input, init);
    if (path === "/users/operator") return json({ id: operator.githubId, login: operator.login });
    if (/^\/app\/installations\/\d+\/access_tokens$/.test(path)) return json({ token: "installation-fixture", permissions: body.permissions, expires_at: expiry() });
    const managed = "/repos/acme/managed-code";
    const library = "/repos/acme/private";
    if (path === `${managed}/installation`) return json({ id: 90 });
    if (path === managed) return json({ id: 211, name: "managed-code", owner: { login: "acme" } });
    if (path === `${managed}/git/ref/heads/main`) return json({ object: { sha: base } });
    if (path === `${library}/git/ref/heads/main`) return json({ object: { sha: sha("catalogue") } });
    if (path.startsWith(`${library}/git/trees/`)) return json({ tree: [] });
    if (path === `${managed}/pulls` && method === "GET") return json([...prs.values()].filter(pr => u.searchParams.get("head") === `acme:${pr.branch}`).map(prValue));
    if (path === `${managed}/pulls` && method === "POST") {
      const pr = { number: 70 + prs.size, state: "open", merged: false, branch: body.head, draft: body.draft };
      prs.set(pr.number, pr);
      gitMutations.push("create-pr");
      return json(prValue(pr), 201);
    }
    const pr = prs.get(Number(path.match(/\/pulls\/(\d+)/)?.[1]));
    if (pr && path.endsWith("/files")) return json([{ filename: "lib/diagnostics.ts", status: "modified", additions: 3, deletions: 1 }]);
    if (pr && method === "PATCH") { gitMutations.push("update-pr"); return json(prValue(pr)); }
    if (pr) return unavailablePull ? json({}, 503) : json(prValue(pr));
    if (path.endsWith("/check-runs")) return json({ total_count: 31, check_runs: [{ name: "Runtime tests", status: "completed",
      conclusion: "failure", head_sha: path.split("/").at(-2) }] });
    if (path.startsWith(`${library}/contents`)) {
      const name = path.slice(`${library}/contents`.length + 1);
      if (!name) return json([]);
      if (method === "GET") {
        if (unavailableDefinitions && (name === "agents" || name === "workflows")) return json({}, 503);
        const file = definitions.get(name);
        if (file) return json(file);
        const entries = [...definitions.keys()].filter(key => key.startsWith(`${name}/`)).map(path => ({ path, name: path.split("/").at(-1), type: "file" }));
        return json(entries, entries.length ? 200 : 404);
      }
      assert.equal(method, "PUT");
      assert.equal(body.branch, "main");
      if (definitions.get(name)?.sha !== body.sha) return json({}, 409);
      gitMutations.push(name);
      const mode = definitionWrites.get(name);
      if (mode === "unapplied") return json({}, 503);
      const fileSha = put(name, JSON.parse(Buffer.from(body.content, "base64").toString("utf8")));
      return mode === "lost-response" ? json({}, 503) : json({ content: { sha: fileSha } });
    }
    assert.fail(`Unexpected GitHub operation ${method} ${path}`);
  };

  const proposal = { version: 1, kind: "improvement-proposal", title: "Improve diagnostics", summary: "Record safe timings.",
    target: { kind: "code", id: "diagnostics", repository: "acme/managed-code", revision: base }, evidence: [],
    problem: "Timing data is missing", proposedChange: "Record elapsed time and classify failure", expectedBenefit: "Diagnosis is faster",
    risks: [], dependencies: [], acceptanceCriteria: ["The Runtime tests pass."], verificationApproach: "Check the exact PR head and Run metrics.",
    effort: "small", priority: "high" };
  const replacements = [targetAgent, targetWorkflow].map((value, index) => {
    const kind = index ? "workflow" : "agent", path = `${kind}s/${value.id}.${kind}.json`;
    return { ...proposal, title: `Update ${kind}`, target: { kind, id: value.id, revision: definitions.get(path).sha },
      replacementDefinition: { ...value, description: "Exact reviewed replacement" } };
  });
  const provider = async (_url, init) => {
    if (init.method === "GET" && String(_url).endsWith("/v1/models")) return json({ data: [{ id: "gpt-5" }] });
    const body = JSON.parse(init.body), prompt = body.messages.findLast(message => message.role === "user").content;
    let message;
    if (prompt === "Generate approved candidates") message = { role: "assistant", content: JSON.stringify({ version: 1, improvementProposals: [proposal, ...replacements] }) };
    else {
      verifierTurns++;
      assert.match(prompt, /exact implementation revision/);
      assert.match(prompt, /Runtime tests/);
      assert.match(prompt, /lib\/diagnostics.ts/);
      assert.deepEqual(body.tools?.map(item => item.function.name) ?? [], ["adt_execution_metrics"]);
      const observations = JSON.parse(prompt.split("Available evidence references\n")[1].split("\n\n")[0]);
      const journalTool = body.messages.findLast(message => message.role === "tool");
      if (!journalTool && !forge) message = { role: "assistant", content: null, tool_calls: [{ id: "read-metrics", type: "function", function: {
        name: "adt_execution_metrics", arguments: JSON.stringify({ workflowId: "managed-implementation" }),
      } }] };
      else {
        const journalRefs = [...(journalTool?.content.matchAll(/"reference"\s*:\s*"([a-f0-9]{64})"/g) ?? [])].map(match => match[1]);
        if (!forge) assert.ok(journalRefs.length > 0, "A granted native tool supplies supporting evidence");
        assert.ok(observations.some(item => item.label.startsWith("GitHub checks")));
        message = { role: "assistant", content: JSON.stringify({ version: 1, results: [{ criterion: 1, outcome: "not-satisfied",
          findings: "The observed Runtime check failed on this head.", evidence: forge ? ["0".repeat(64)] : [observations.find(item => item.label.startsWith("GitHub checks")).reference, journalRefs[0]] }],
          limitations: ["Production deployment was not observed."] }) };
      }
    }
    return json({ id: `fixture-provider-${verifierTurns}`, object: "chat.completion", model: "gpt-5", created: 1,
      choices: [{ index: 0, finish_reason: message.tool_calls ? "tool_calls" : "stop", message }] });
  };

  const installation = await initializeRuntimeDatabase(pool, join(directory, "root.json"));
  const dispatchErrors = [];
  runtime = await createRuntimeServer({ host: "127.0.0.1", port: 0, authSecret, privateKeyPem: privateKey, revision: "advisor-lifecycle-fixture",
    control: async command => {
      try { return await application.store(command); }
      catch (error) { dispatchErrors.push(`${command.operation}: ${error.message}`); throw error; }
    }, recordManagementNonce: (nonce, timestamp) => recordManagementNonce(pool, nonce, timestamp),
    providerHttp: { fetcher: provider }, logger() {} });
  await runtime.listen();
  env.ADT_RUNTIME_BASE_URL = `http://127.0.0.1:${runtime.server.address().port}`;
  application = createRuntimeApplication({ pool, ...installation, env, providerFetcher: provider, onError: stage => stages.push(stage) });
  const command = (operation, fields = {}) => runtimeControl({ baseUrl: env.ADT_RUNTIME_BASE_URL, authSecret }, { operation, repositoryId: context.repositoryId, ...fields });
  const secretRef = await command("vault", { method: "create", arguments: ["disposable-fixture-key"] });
  put("connections/fixture.connection.json", { schemaVersion: 1, id: "fixture", name: "Fixture", runtime: "openai-agents", provider: "openai",
    model: "gpt-5", credential: { source: "adt-vault", secretRef } });
  const browser = async (params = {}, body) => {
    const request = new Request(`https://worker-fixture.example/api/advisor/improvements?${new URLSearchParams(params)}`, body && {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
    });
    const response = await (body ? route.POST(request) : route.GET(request));
    return { status: response.status, value: await response.json() };
  };
  const action = async (body, expected = 200) => {
    const { status, value } = await browser({}, body);
    assert.equal(status, expected, JSON.stringify({ value, dispatchErrors }));
    return value;
  };
  const read = async (params, expected = 200) => {
    const { status, value } = await browser(params);
    assert.equal(status, expected, JSON.stringify({ value, dispatchErrors }));
    return value;
  };
  async function finish(runId) {
    let detail;
    for (let attempt = 0; attempt < 170; attempt++) {
      detail = await command("runs.detail", { runId });
      if (["succeeded", "failed", "rejected"].includes(detail.run.status)) break;
      await pause(85);
    }
    assert.equal(detail?.run.status, "succeeded", JSON.stringify({ failure: detail?.run.failureMessage, stages }));
    return detail;
  }
  application.start();

  const index = async (action) => {
    const request = new Request("https://worker-fixture.example/api/advisor/knowledge/index", action && { method: "POST", body: JSON.stringify({ action }) });
    const response = await (action ? indexRoute.POST(request) : indexRoute.GET(request));
    return { status: response.status, value: await response.json() };
  };
  assert.equal((await index()).value.semantic, "pgvector_binaries_missing");
  assert.equal((await index()).value.canMaintain, false);
  assert.equal((await index("refresh")).status, 403);
  actor = operator;
  assert.equal((await index("refresh")).status, 403);
  await command("permissions", { actorId: operator.githubId,
    change: { subject: { login: operator.login }, role: "knowledge_maintainer", granted: true } });
  assert.equal((await index("refresh")).value.canMaintain, true);
  actor = reviewer;
  assert.equal((await index("rebuild")).status, 403);

  const snapshot = await resolveRun(access, { kind: "workflow", id: generator.id }, "Generate approved candidates", crypto.randomUUID());
  const origin = await command("runs.launch", { snapshot, advisorVersion: 1 });
  await finish(origin.run.id);
  const listed = await read({});
  assert.equal(listed.length, 3);
  const id = listed.find(item => item.title === proposal.title).id;
  const approve = async (id, revision = 1) => {
    if (revision === 1) await action({ action: "review", id, revision });
    return action({ action: "accept", id, revision });
  };
  await approve(id);
  const implement = { action: "implement", id, revision: 1, workflowId: managedWorkflow.id,
    requestId: crypto.randomUUID(), mode: "initial", instructions: "Write safe timing diagnostics." };
  const [first, duplicate] = await Promise.all([action(implement, 201), action(implement, 201)]);
  assert.equal(first.runId, duplicate.runId);
  await action({ ...implement, requestId: crypto.randomUUID() }, 409);
  await finish(first.runId);
  const implementation = (await read({ id })).attempts[0];
  assert.equal(implementation.runId, first.runId);
  assert.equal(implementation.pullRequestNumber, 70);
  assert.deepEqual(gitMutations, ["create-pr"]);
  const inspect = await read({ id, attempt: implement.requestId });
  assert.equal(inspect.head, implementation.commitSha);
  assert.equal(inspect.checkCoverage, "truncated");
  assert.equal(inspect.totalChecks, 31);
  assert.equal(inspect.fileCoverage, "truncated");

  const verification = { action: "launch-verification", id, proposalRevision: 1, requestId: implement.requestId,
    implementationRevision: inspect.head, workflowId: verifierWorkflow.id, verificationId: crypto.randomUUID() };
  await action({ ...verification, workflowId: managedWorkflow.id }, 409);
  const [verifying, replay] = await Promise.all([action(verification, 201), action(verification, 201)]);
  assert.equal(verifying.runId, replay.runId);
  const verifiedRun = await finish(verifying.runId);
  assert.equal(verifiedRun.run.executionPolicy, "read-only");
  assert.deepEqual(gitMutations, ["create-pr"]);
  assert.ok(verifierTurns >= 2);
  assert.equal((await read({ id })).verification.length, 0);
  const draft = await read({ id, verificationDraft: verification.verificationId });
  assert.equal(draft.status, "reviewable");
  assert.deepEqual(draft.sources.map(item => item.source.kind).sort(), ["commit", "metrics"]);
  assert.equal(draft.context.observation.head, inspect.head);
  const accepted = await action({ action: "accept-verification", id, verificationId: verification.verificationId });
  assert.equal(accepted.verification[0].results[0].outcome, "not-satisfied");
  assert.equal(accepted.verification[0].evidence.supportingEvidence.length, 2);
  assert.ok(accepted.verification[0].evidence.limitations.some(text => text.includes("truncated")));
  const retain = await action({ action: "retain", id, recordId: verification.verificationId }, 201);
  assert.equal(retain.document.metadata.stage, "observation");
  assert.equal(retain.document.metadata.evidenceSources.length, 2);

  const correction = { ...implement, mode: "correction", correctionId: verification.verificationId, requestId: crypto.randomUUID() };
  const prBranch = prs.get(70).branch;
  branches.set(prBranch, sha("unreviewed change"));
  await action(correction, 409);
  await action({ action: "retain", id, recordId: verification.verificationId }, 409);
  assert.ok(implementationEvidenceChanged(accepted.verification[0].evidence, await read({ id, verificationHead: verification.verificationId })));
  unavailablePull = true;
  await read({ id, verificationHead: verification.verificationId }, 503);
  unavailablePull = false;
  branches.set(prBranch, inspect.head);
  continuation = false;
  await action(correction, 409);
  continuation = true;
  const corrected = await action(correction, 201);
  await finish(corrected.runId);
  const later = await read({ id });
  assert.equal(later.attempts[0].pullRequestNumber, implementation.pullRequestNumber);
  assert.equal(later.attempts[0].lineage.prior.reviewedHead, inspect.head);
  assert.match(later.attempts[0].brief, new RegExp(inspect.head));
  assert.match(later.attempts[0].brief, /observed Runtime check failed/);
  assert.match(later.attempts[0].brief, /Supporting verification evidence[\s\S]*GitHub checks/);
  assert.equal(runnerStarts[1].conversationRef, runnerStarts[0].jobId);
  assert.equal(runnerStarts[1].managedTask.sourceBranch, prBranch);
  assert.deepEqual(gitMutations, ["create-pr", "update-pr"]);

  forge = true;
  const newer = await read({ id, attempt: correction.requestId });
  const invalid = { ...verification, requestId: correction.requestId, verificationId: crypto.randomUUID(), implementationRevision: newer.head };
  await finish((await action(invalid, 201)).runId);
  const unverified = await read({ id, verificationDraft: invalid.verificationId });
  assert.equal(unverified.status, "invalid");
  assert.equal(unverified.failure.cause, "proposal_verification_evidence_unverified");
  await action({ action: "accept-verification", id, verificationId: invalid.verificationId }, 409);
  const replacement = { ...implement, mode: "replacement", requestId: crypto.randomUUID() };
  base = sha("changed base");
  await action(replacement, 409);
  const renewed = await action({ action: "renew-baseline", id, revision: 1, workflowId: managedWorkflow.id });
  assert.equal(renewed.state, "under-review");
  assert.equal(renewed.document.target.revision, base);
  assert.equal(renewed.history.find(item => item.revision === 1).decision, "accepted");
  await action({ ...replacement, revision: 2 }, 409);
  await approve(id, 2);
  await finish((await action({ ...replacement, revision: 2 }, 201)).runId);
  assert.equal(prs.size, 2);

  for (const kind of ["agent", "workflow"]) {
    const id = listed.find(item => item.title === `Update ${kind}`).id;
    const path = `${kind}s/target-${kind}.${kind}.json`;
    const publish = { action: "apply-definition", id, revision: 1, requestId: crypto.randomUUID() };
    await approve(id);
    definitionWrites.set(path, kind === "agent" ? "lost-response" : "unapplied");
    await Promise.all([action(publish), action({ ...publish, requestId: crypto.randomUUID() })]);
    assert.equal(gitMutations.filter(item => item === path).length, 1);
    const pending = await read({ id });
    assert.equal(pending.state, "uncertain");
    assert.equal(pending.publicationFailure.cause, "http_rejected");
    assert.equal(pending.publicationFailure.upstreamStatus, 503);
    assert.equal(pending.publicationFailure.outcome, "unconfirmed");
    const reconcile = { action: "reconcile", id, revision: 1 };
    unavailableDefinitions = true;
    const unobserved = (await action(reconcile)).definitionObservations[0];
    assert.equal(unobserved.status, "unavailable");
    assert.equal(unobserved.failure.cause, "http_rejected");
    assert.equal(unobserved.failure.upstreamStatus, 503);
    assert.deepEqual((await read({ id })).definitionObservations[0].failure, unobserved.failure);
    unavailableDefinitions = false;
    const observed = await action(reconcile);
    assert.equal(observed.definitionObservations[0].status, kind === "agent" ? "matching" : "unchanged");
    if (kind === "agent") assert.equal(observed.publication.provenance, "observed-in-git");
    else {
      const other = { ...targetWorkflow, description: "Conflicting target change" };
      put(path, other);
      assert.equal((await action(reconcile)).definitionObservations[0].status, "conflict");
      const review = await action({ action: "renew-baseline", id, revision: 1 });
      assert.equal(review.state, "under-review");
      assert.equal(review.history.find(item => item.revision === 1).decision, "accepted");
      await approve(id, 2);
      definitionWrites.set(path, "lost-response");
      await action({ ...publish, revision: 2, requestId: crypto.randomUUID() });
      assert.equal((await action({ ...reconcile, revision: 2 })).publication.provenance, "observed-in-git");
    }
  }
});
