import test from "node:test";
import assert from "node:assert/strict";
import { buildDiagnosticReport } from "../lib/diagnostic-reports.ts";

test("Artifact reports distinguish inspection limits from refresh outcomes and preserve historical evidence", () => {
  const base = { domain: "artifact-library", observedAt: "2026-09-22T00:00:00.000Z", repository: "owner/repo",
    branch: "main", validation: "not_run", validationCodes: [], cacheRevision: "a".repeat(40) };
  const fresh = buildDiagnosticReport({ ...base, state: "healthy", catalogue: "fresh", snapshotIntegrity: "inspection_limited", cacheRevisionMatches: true });
  assert.match(fresh.summary, /Full snapshot inspection exceeded the automatic inspection limit/);
  assert.doesNotMatch(fresh.summary, /refresh deferred|failed/i);
  assert.equal(JSON.parse(fresh.technical).technical.cacheRevisionMatches, true);
  const pending = buildDiagnosticReport({ ...base, state: "pending", catalogue: "stale", cacheRefresh: "in_progress" });
  assert.match(pending.summary, /Last observed catalogue was stale.*at the time of observation/);
  assert.equal(JSON.parse(pending.technical).status, "pending");
  const deferred = buildDiagnosticReport({ ...base, state: "degraded", catalogue: "stale", cacheRefresh: "deferred", cacheRefreshReason: "automatic_refresh_budget" });
  assert.match(deferred.summary, /refresh deferred/);
  assert.doesNotMatch(deferred.summary, /inspection|failed/i);
  assert.throws(() => buildDiagnosticReport({ ...base, state: "degraded", catalogue: "stale", cacheRefreshReason: "private upstream error" }));
});

const runner = { domain: "codex-runner", observedAt: "2026-09-22T00:00:00.000Z", state: "failed", connection: "connected", protocol: "compatible", runnerRelease: "current", codexVersion: "current", runnerBuild: "a".repeat(40), emergencyStop: true, executorHealthy: false };
test("domain report builder emits deterministic safe summary and technical fields", () => {
  const report = buildDiagnosticReport(runner);
  assert.match(report.summary, /Codex Runner diagnostics[\s\S]*Emergency stop is active/);
  const parsed = JSON.parse(report.technical);
  assert.equal(parsed.schema, "adt.safe-diagnostics.v1");
  assert.deepEqual(Object.keys(parsed.technical).sort(), ["codexVersion", "connection", "emergencyStop", "executorHealthy", "protocol", "runnerBuild", "runnerRelease"]);
});

test("report boundary rejects every representative secret-bearing or arbitrary field", () => {
  for (const unsafe of [
    { token: "ghp-secret" }, { accessToken: "secret" }, { authorization: "Bearer secret" }, { privateKey: "PRIVATE KEY" },
    { cfAccessClientSecret: "secret" }, { runnerSharedSecret: "secret" }, { cookie: "session=secret" },
    { environment: { SESSION_SECRET: "secret" } }, { upstreamError: { body: "arbitrary" } },
  ]) assert.throws(() => buildDiagnosticReport({ ...runner, ...unsafe }), /unrecognized|invalid/i);
});

test("summary reasons are derived from allow-listed states rather than caller text", () => {
  assert.throws(() => buildDiagnosticReport({ ...runner, reasons: ["Bearer secret"] }), /unrecognized/i);
  assert.doesNotMatch(buildDiagnosticReport(runner).summary, /Bearer|secret/i);
});

test("artifact report represents queried validation outcomes", () => {
  const base = { domain: "artifact-library", observedAt: "2026-09-22T00:00:00.000Z", state: "healthy", repository: "acme/artifacts", branch: "main", catalogue: "fresh", validationCodes: [] };
  assert.match(buildDiagnosticReport({ ...base, validation: "valid" }).technical, /"validation": "valid"/);
  assert.match(buildDiagnosticReport({ ...base, state: "failed", validation: "invalid", invalidCount: 1, validationCodes: ["invalid_frontmatter"] }).summary, /Artifact validation: invalid/);
  assert.match(buildDiagnosticReport({ ...base, state: "degraded", validation: "unavailable" }).summary, /Artifact validation: unavailable/);
});

test('ADT Runtime report includes bounded release freshness evidence',()=>{const value={domain:'adt-runtime',observedAt:'2026-09-22T00:00:00.000Z',state:'healthy',configured:true,reachable:true,authenticationAccepted:true,protocolCompatible:true,openaiAgents:true,langgraphGraph:true,adrianSecurity:true,adrianSecurityTest:true,wrappingKeyCompatible:true,elapsedMs:12,runtimeRevision:'a'.repeat(40),runtimeFreshness:'superseded',runtimeReleaseRevision:17,expectedRuntimeReleaseRevision:18,httpStatus:200},technical=JSON.parse(buildDiagnosticReport(value).technical).technical;assert.equal(technical.runtimeFreshness,'superseded');assert.equal(technical.runtimeRevision,'a'.repeat(40));assert.equal(technical.runtimeReleaseRevision,17);assert.equal(technical.expectedRuntimeReleaseRevision,18);assert.doesNotMatch(JSON.stringify(technical),/secret|credential/i)});

test("v2 fails closed on nested raw data and oversized evidence while retaining unaffected sources", async () => {
  const { buildDiagnosticsPageReport, diagnosticEvidence, DIAGNOSTIC_COLLECTION_LIMIT } = await import("../lib/diagnostic-reports.ts");
  const at = "2026-09-22T00:00:00.000Z";
  const job = { state: "completed", createdAt: at, updatedAt: at };
  const observations = new Map([
    ["jobs", diagnosticEvidence({ active: false, omittedCount: 0, jobs: Array(DIAGNOSTIC_COLLECTION_LIMIT + 1).fill(job) }, at)],
    ["deployment", diagnosticEvidence({ deployedRevision: "a".repeat(40), raw: { prompt: "private content" } }, at)],
    ["storageValidation", diagnosticEvidence({ state: "operational" }, at)],
    ["control", diagnosticEvidence({ emergencyStopped: true, role: "controller", updatedAt: at, hardRestartAttempted: false,
      hardRestartSucceeded: false, executorFailure: { requestId: "https://internal/private" } }, at)],
  ]);
  const report = buildDiagnosticsPageReport(new Map([["codex-runner", "unexpected freeform text"]]), observations);
  const payload = JSON.parse(report);
  const evidence = name => payload.sections.flatMap(section => section.evidence).find(item => item.name === name);
  assert.equal(payload.schema, "adt.safe-diagnostics.v2");
  for (const name of ["jobs", "deployment", "control"]) {
    assert.equal(evidence(name).state, "unavailable");
    assert.equal(evidence(name).omitted, "invalid_evidence");
  }
  assert.equal(evidence("storageValidation").details.state, "operational");
  assert.doesNotMatch(report, /private|unexpected freeform/);
});

const reportByteLimit = 48 * 1024;
const observedAt = "2026-09-22T00:00:00.000Z";
const attemptedAt = "2026-09-22T00:02:00.000Z";
const revision = "a".repeat(64);
const classifiedFailure = {
  cause: "repository_manager_response_invalid",
  secondaryCause: "repository_manager_authentication_rejected",
  requestId: "bb832c93-01fc-470d-9064-1d227408edde",
  httpStatus: 503,
  outcome: "unconfirmed",
};
const executionFailure = {
  cause: "managed_publication_write_permission_missing",
  secondaryCause: "repository_authorization_storage_failed",
  upstreamStatus: 503,
  component: "repository_manager",
  operation: "repository_definition_read",
  upstreamCode: "permission_error",
  outcome: "not_started",
};

test("aggregate overflow trims Runner history while preserving observation metadata and unrelated evidence", async () => {
  const { buildDiagnosticsPageReport, diagnosticEvidence, DIAGNOSTIC_COLLECTION_LIMIT } = await import("../lib/diagnostic-reports.ts");
  const domains = ["authentication-access", "artifact-library", "application-control-plane", "adt-runtime", "codex-runner"];
  const statuses = new Map(domains.map(domain => [domain, "degraded"]));
  const workspaceRows = Array.from({ length: DIAGNOSTIC_COLLECTION_LIMIT }, (_, index) => ({
    enabled: true, ready: index === 0, managed: true, repositoryIdentityAvailable: true,
    filesystemReady: true, gitAvailable: true, rootCheckout: true, rootHead: index.toString(16).padStart(64, "a"),
    rootDirty: false, sandbox: "unavailable", sandboxBackend: "bubblewrap", sandboxReason: "network_namespace_unavailable",
    readinessFailure: index === 0 ? undefined : classifiedFailure,
    workspaceFailure: index === 0 ? undefined : classifiedFailure,
  }));
  const jobs = Array.from({ length: DIAGNOSTIC_COLLECTION_LIMIT }, (_, index) => ({
    state: index === 0 ? "completed" : index === DIAGNOSTIC_COLLECTION_LIMIT - 1 ? "running" : "failed",
    createdAt: observedAt, updatedAt: attemptedAt, jobId: index.toString(16).padStart(48, "b"),
    ...(index > 0 && index < DIAGNOSTIC_COLLECTION_LIMIT - 1 ? { failure: classifiedFailure } : {}),
  }));
  const activeJobId = jobs.at(-1).jobId;
  const common = { attemptedAt, failure: classifiedFailure };
  const management = {
    requestId: "a".repeat(32), stage: "authentication", result: "nonce_persistence_unavailable",
    authenticated: false, protocolCompatible: false, noncePersisted: false, accepted: false, dispatched: false,
    httpStatus: 503, elapsedMs: 1500, cause: "broker_replay_storage_unavailable", execution: executionFailure,
  };
  const dependency = { status: "unavailable", elapsedMs: 1500, result: "storage_query_unavailable", cause: "broker_replay_storage_unavailable" };
  const observations = new Map([
    ["overall", diagnosticEvidence({
      domains: domains.map(domain => ({ domain, status: "degraded" })),
      contributors: Array.from({ length: 8 }, (_, index) => ({ domain: "application-control-plane", check: `infrastructure-readiness-component-status-check-${index}` })),
      omittedCount: 0,
    }, observedAt, common)],
    ["authentication", diagnosticEvidence({
      repositoryMatch: "match", authorization: "temporarily_unavailable", installation: "unavailable", contentsRead: "unknown",
      contentsWrite: "unknown", appConfiguration: "configured", sessionConfiguration: "configured",
      authorizationCheckedAt: observedAt, permissionsCheckedAt: observedAt, failure: executionFailure,
      repositoryIdVerified: true, installationIdVerified: true,
    }, observedAt, common)],
    ["catalogue", diagnosticEvidence({
      backend: "github", cacheBinding: "configured", catalogue: "degraded", repositoryRevision: revision, cacheRevision: revision,
      cacheRevisionMatches: "unknown", snapshotIntegrity: "inspection_limited", cacheRefresh: "failed", cacheRefreshReason: "cache_refresh_unavailable",
      cacheRefreshedAt: observedAt, artifactCount: 1200, cacheDiagnostic: executionFailure, refreshDiagnostic: executionFailure,
    }, observedAt, common)],
    ["catalogueAction", diagnosticEvidence({
      action: "refresh", revision, refreshedAt: observedAt, outcome: "degraded", failure: executionFailure,
    }, observedAt, common)],
    ["validation", diagnosticEvidence({
      state: "unavailable", revision, validCount: 1190, invalidCount: 23, codes: Array(20).fill("unsupported_encoding"),
      omittedErrorCount: 3, failure: executionFailure,
    }, observedAt, common)],
    ["freshness", diagnosticEvidence({
      state: "unknown", components: Object.fromEntries(["worker", "runtime", "runner"].map(key => [key, {
        state: "unknown", deployedRevision: revision, deployedReleaseRevision: 400, expectedReleaseRevision: 401,
        unknownReason: "observation_unavailable",
      }])),
    }, observedAt, common)],
    ["runtime", diagnosticEvidence({
      configured: true, reachable: true, authenticationAccepted: false, infrastructureReadiness: "unavailable",
      elapsedMs: 1500, runtimeRevision: revision, runtimeFreshness: "current", runtimeReleaseRevision: 400,
      expectedRuntimeReleaseRevision: 400, httpStatus: 503, failure: executionFailure,
      reference: "a".repeat(32),
    }, observedAt, common)],
    ["executionPath", diagnosticEvidence({
      state: "observed", managementReadiness: "unavailable", workflowStorageReadiness: "unavailable",
      diagnostic: {
        schema: "adt.runtime-management.v1", management, workflowHistory: management,
        dependencies: Object.fromEntries(["postgres", "checkpoints", "workflow", "broker"].map(key => [key, dependency])),
      },
    }, observedAt, common)],
    ["runner", diagnosticEvidence({
      connection: "unavailable", protocol: "unknown", runnerRelease: "unknown", codexVersion: "unknown", runnerBuild: revision,
      codexCliReady: "unknown", deviceAuthSupported: "unknown", jobExecutionSupported: "unknown", chatGptAuthenticated: "unknown",
      protocolVersion: 300, releaseRevision: 400, expectedReleaseRevision: 401,
      environments: { configured: 15, enabled: 15, ready: 1, managed: 15 },
      capabilityFailure: classifiedFailure, authFailure: classifiedFailure, environmentFailure: classifiedFailure,
    }, observedAt, common)],
    ["control", diagnosticEvidence({
      emergencyStopped: true, updatedAt: observedAt, role: "controller", executorHealthy: false,
      hardRestartAttempted: true, hardRestartSucceeded: false, hardRestartReason: "request_failed",
      restartFailure: classifiedFailure, executorFailure: classifiedFailure,
    }, observedAt, common)],
    ["jobs", diagnosticEvidence({ active: true, activeJobId, workflowAttemptMatched: true, jobs, omittedCount: 0 }, observedAt, common)],
    ["workspaces", diagnosticEvidence({ workspaces: workspaceRows, omittedCount: 2 }, observedAt, common)],
    ["maintenance", diagnosticEvidence({ freshness: "unknown", targets: [] }, observedAt, common)],
  ]);

  // Assemble the uncapped aggregate from copies that each fit in isolation.
  const baseline = JSON.parse(buildDiagnosticsPageReport(statuses, new Map()));
  baseline.sections = baseline.sections.map(({ domain }) => JSON.parse(buildDiagnosticsPageReport(statuses, observations, domain)).sections[0]);
  const invalid = baseline.sections.flatMap(section => section.evidence).filter(item => item.omitted !== undefined);
  assert.deepEqual(invalid.map(item => item.name), [], "every fixture detail must validate");
  const fullSize = Buffer.byteLength(JSON.stringify(baseline, null, 2), "utf8");
  assert.ok(fullSize > reportByteLimit, `validated fixture must overflow (${fullSize} bytes)`);

  const report = buildDiagnosticsPageReport(statuses, observations);
  assert.ok(Buffer.byteLength(report, "utf8") <= reportByteLimit);
  assert.equal(buildDiagnosticsPageReport(statuses, new Map([...observations].reverse())), report);

  const actual = JSON.parse(report);
  for (const expected of baseline.sections) {
    const section = actual.sections.find(item => item.domain === expected.domain);
    assert.ok(section);
    if (expected.domain !== "codex-runner") assert.deepEqual(section, expected);
  }

  const actualRunner = actual.sections.find(section => section.domain === "codex-runner");
  const fullRunner = baseline.sections.find(section => section.domain === "codex-runner");
  const workspace = actualRunner.evidence.find(item => item.name === "workspaces");
  const { details, ...metadata } = workspace;
  assert.deepEqual(metadata, { name: "workspaces", state: "stale", observedAt, attemptedAt, failure: classifiedFailure, omitted: "size_limit" });
  assert.ok(details.workspaces.length > 0 && details.workspaces.length < workspaceRows.length);
  assert.ok(details.workspaces.every(row => row.workspaceFailure?.requestId === classifiedFailure.requestId));
  assert.deepEqual(details.workspaces, workspaceRows.slice(1, details.workspaces.length + 1));
  assert.equal(details.omittedCount, 2 + workspaceRows.length - details.workspaces.length);
  const retainedJobs = actualRunner.evidence.find(item => item.name === "jobs");
  assert.deepEqual(retainedJobs, {
    name: "jobs", state: "stale", observedAt, attemptedAt, failure: classifiedFailure, omitted: "size_limit",
    details: { active: true, activeJobId, workflowAttemptMatched: true, jobs: jobs.slice(1), omittedCount: 1 },
  });
  const nonCollection = item => item.name !== "workspaces" && item.name !== "jobs";
  assert.deepEqual(actualRunner.evidence.filter(nonCollection), fullRunner.evidence.filter(nonCollection));
  assert.deepEqual(JSON.parse(buildDiagnosticsPageReport(statuses, observations, "codex-runner")).sections, [fullRunner]);
});

test("section overflow omits an oversized backup date and retains its storage status and failure references", async () => {
  const { buildDiagnosticsPageReport, diagnosticEvidence, validateDiagnosticEvidence } = await import("../lib/diagnostic-reports.ts");
  const details = {
    separateSqliteHomeConfigured: true, sqliteFilesystemClass: "local", sqliteHomeReadable: true, sqliteHomeWritable: true,
    codexHomeFilesystemClass: "local", backupDirectoryAvailable: true, backupDirectoryWritable: true, backupCount: 1,
    retainedBackupCount: 1, retention: 7, operation: "idle", lastBackupFailure: classifiedFailure,
    lastSuccessfulBackupAt: " ".repeat(reportByteLimit) + "September 22, 2026",
  };
  const storage = diagnosticEvidence(details, observedAt, { attemptedAt, failure: classifiedFailure });
  const full = validateDiagnosticEvidence("runnerStorage", storage);
  assert.equal(full.omitted, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(full), "utf8") > reportByteLimit);
  const observations = new Map([
    ["runnerStorage", storage],
    ["runnerRecovery", diagnosticEvidence({ action: "backup", confirmed: true }, observedAt)],
  ]);

  const emptyStatuses = new Map();
  const sectionReport = buildDiagnosticsPageReport(emptyStatuses, observations, "codex-runner");
  const pageReport = buildDiagnosticsPageReport(emptyStatuses, observations);
  for (const report of [sectionReport, pageReport]) {
    assert.ok(Buffer.byteLength(report, "utf8") <= reportByteLimit);
    const runner = JSON.parse(report).sections.find(section => section.domain === "codex-runner");
    const { lastSuccessfulBackupAt: discarded, ...preserved } = details;
    assert.ok(discarded.length > reportByteLimit);
    assert.deepEqual(runner.evidence.find(item => item.name === "runnerStorage"), {
      name: "runnerStorage", state: "stale", observedAt, attemptedAt, failure: classifiedFailure,
      details: preserved, omitted: "size_limit",
    });
    assert.deepEqual(runner.evidence.find(item => item.name === "runnerRecovery").details, { action: "backup", confirmed: true });
  }
});
