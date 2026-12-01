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
