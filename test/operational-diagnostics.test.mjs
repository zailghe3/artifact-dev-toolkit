import test from "node:test";
import assert from "node:assert/strict";
import { installTsxHook } from "./render-tsx.mjs";
const require = installTsxHook();
const { authenticationDiagnosticChecks, authEnvironmentStatusPresentation, deriveOperationalDomains, operationalContributors, operationalOverall, runnerDiagnosticChecks, runtimeDiagnosticChecks, runtimeDiagnosticDomain, withArtifactValidation } = require("../lib/operational-diagnostics.ts");
const { deriveOverallDiagnosticsState } = require("../lib/diagnostics-overall.ts");
const { collectSafeRunnerDiagnostics } = require("../lib/codex-runner-diagnostics.ts");
const { CodexRunnerError } = require("../lib/codex-runner-client.ts");

const runtime = (changes = {}) => ({ configured: true, reachable: true, authenticationAccepted: true, protocolCompatible: true, capabilityAvailable: true, graphCapabilityAvailable: true, wrappingKeyMatches: true, runtimeRevision: "runtime-revision", elapsedMs: 12, ...changes });
const connection = (changes = {}) => ({ state: "connected", label: "Connected to ChatGPT", capabilities: { protocolVersion: 1, runnerVersion: "a".repeat(40), codexAvailable: true, deviceAuth: true, jobExecution: true, releaseMetadata: "current", runnerRevision: 1, codexVersion: "1.2.3" }, compatibility: { protocol: "compatible", runnerRevision: "current", codexVersion: "current" }, auth: { connected: true }, ...changes });
const authEnvironment = { runnerReachable: true, codexAppServerReady: true, codexVersion: "1.2.3", codexVersionMatchesExpected: true, codexNativeLibc: "glibc", codexAddressPolicyApplies: true, customCaSource: "none", systemCaBundlePresent: true, systemCaBundleReadable: true, systemCaBundleNonEmpty: true, httpProxyConfigured: false, httpsProxyConfigured: false, allProxyConfigured: false, noProxyConfigured: false, dnsResolution: "ok", ipv4Available: true, ipv6Available: false, systemResolverFirstFamily: "ipv4", runnerAddressPolicy: "system_default", runnerAddressPolicyEffective: true, kernelIpv6Disabled: false, ipv4TcpConnectivity: "ok", ipv6TcpConnectivity: "unavailable", ipv4TlsConnectivity: "ok", ipv6TlsConnectivity: "unavailable", deviceAuthRoute: { responseReceived: true, status: 405 }, codexHomeReadable: true, codexHomeWritable: true, summary: [] };
const readyEnvironment = { environment: { key: "dev", name: "Dev", enabled: true, ready: true, sandbox: "workspace-write" }, workspace: { state: "available", value: { environmentKey: "dev", filesystemReady: true, gitAvailable: true, gitRepository: true, headCommit: "a".repeat(40), dirty: false } }, sandbox: { state: "available", value: { environmentKey: "dev", status: "available", backend: "container", reason: "ok" } } };
const runner = (changes = {}) => ({ connection: connection(), capabilities: { state: "available", value: connection().capabilities }, authentication: { state: "available", value: { connected: true } }, control: { state: "available", value: { emergencyStopped: false, updatedAt: "2026-01-01T00:00:00Z", hardRestart: { attempted: false, succeeded: false }, role: "integrated", executor: null } }, environments: { state: "available", value: [readyEnvironment] }, jobs: { state: "available", value: { capacity: { maxActive: 1, activeJobId: null }, jobs: [] } }, authEnvironment: { state: "available", value: authEnvironment }, ...changes });
const configuredSecrets = { GITHUB_APP_ID: "configured", GITHUB_APP_CLIENT_ID: "configured", GITHUB_APP_CLIENT_SECRET: "configured", GITHUB_APP_PRIVATE_KEY: "configured", SESSION_SECRET: "configured" };
const repository = (changes = {}) => ({ identity: { login: "operator", githubId: 42 }, configuration: { backend: "github", owner: "acme", repository: "artifacts", branch: "main", artifactRoot: "artifacts", cacheBinding: "configured", authSecrets: { ...configuredSecrets } }, authorization: { repositoryMatches: true, liveState: "authorized" }, installation: { state: "detected" }, permissions: { contentsRead: { effective: true, reason: "granted" }, contentsWrite: { effective: true, reason: "granted" } }, repositoryRevision: { state: "available", value: "abc" }, cache: { state: "fresh" }, validation: { state: "valid" }, ...changes });

const domain = (repo = repository(), runtimeValue = runtime(), runnerValue = runner(), key = "authentication-access") => deriveOperationalDomains(repo, runtimeValue, runnerValue, true).find(item => item.key === key);

test("repository/auth aggregation covers every visible access and grouped configuration check", () => {
  assert.equal(domain().state, "healthy");
  const mismatch = repository({ authorization: { repositoryMatches: false, liveState: "not_checked" } });
  const mismatchDomain = domain(mismatch);
  assert.equal(mismatchDomain.state, "failed");
  assert.ok(operationalContributors(deriveOperationalDomains(mismatch, runtime(), runner(), true), 20).contributors.some(item => item.href === "#repository-match"));
  for (const [name, state, id] of [["GITHUB_APP_ID", "missing", "github-app-configuration"], ["SESSION_SECRET", "invalid", "session-configuration"]]) {
    const value = repository(); value.configuration.authSecrets[name] = state;
    const access = domain(value); assert.equal(access.state, "failed", id);
    assert.ok(operationalContributors(deriveOperationalDomains(value, runtime(), runner(), true), 20).contributors.some(item => item.href === `#${id}`));
  }
  const unknown = repository({ authorization: { repositoryMatches: "unknown", liveState: "not_checked" }, installation: { state: "unknown" }, permissions: { contentsRead: { effective: "unknown", reason: "not_checked" }, contentsWrite: { effective: "unknown", reason: "not_checked" } } });
  assert.equal(domain(unknown).state, "degraded");
});

test("every visible negative auth check contributes to bounded needs attention without secrets", () => {
  const value = repository({ authorization: { repositoryMatches: false, liveState: "denied" }, installation: { state: "missing" }, permissions: { contentsRead: { effective: false, reason: "permission_missing" }, contentsWrite: { effective: false, reason: "permission_missing" } } });
  for (const name of Object.keys(value.configuration.authSecrets)) value.configuration.authSecrets[name] = "missing";
  const domains = deriveOperationalDomains(value, runtime(), runner(), true), contributors = operationalContributors(domains, 30);
  const negativeIds = authenticationDiagnosticChecks(value).filter(check => check.status.tone === "negative").map(check => `#${check.id}`);
  assert.ok(negativeIds.every(href => contributors.contributors.some(item => item.href === href)));
  assert.doesNotMatch(JSON.stringify(contributors), /GITHUB_APP_PRIVATE_KEY|SESSION_SECRET|provider-secret|ciphertext/i);
});

test("Artifact Library uses one repository presentation for domain and visible card health", () => {
  const missingIdentity = repository(); delete missingIdentity.configuration.owner;
  let library = domain(missingIdentity, runtime(), runner(), "artifact-library");
  assert.equal(library.state, "failed");
  assert.equal(library.checks.find(check => check.id === "artifact-repository").status.tone, "negative");
  const fileBackend = repository(); fileBackend.configuration = { ...fileBackend.configuration, backend: "file" }; delete fileBackend.configuration.owner; delete fileBackend.configuration.repository;
  library = domain(fileBackend, runtime(), runner(), "artifact-library");
  assert.equal(library.checks.find(check => check.id === "artifact-repository").status.tone, "positive");
  const missingCache = repository(); missingCache.configuration.cacheBinding = "missing";
  library = domain(missingCache, runtime(), runner(), "artifact-library");
  assert.equal(library.state, "failed"); assert.ok(library.checks.some(check => check.id === "cache-binding"));
});

test("inspection limits leave current metadata healthy and a refresh outcome pending until re-observed", () => {
  const catalogue = cache => repository({ cache, validation: { state: "not_run" } });
  const library = value => domain(value, runtime(), runner(), "artifact-library");
  const fresh = catalogue({ state: "fresh", integrity: "inspection_limited" });
  assert.equal(library(fresh).state, "healthy");
  assert.equal(operationalOverall([library(fresh)]).state, "healthy");
  assert.equal(deriveOverallDiagnosticsState(fresh), "healthy");

  const pending = catalogue({ state: "stale", refresh: "in_progress" });
  assert.equal(deriveOverallDiagnosticsState(pending), "pending");
  const pendingDomain = library(pending);
  assert.equal(pendingDomain.state, "pending");
  assert.equal(operationalOverall([pendingDomain]).state, "pending");
  assert.deepEqual(operationalContributors([pendingDomain]).contributors, []);
  assert.equal(withArtifactValidation([pendingDomain], { state: "valid" })[0].state, "pending");

  for (const cache of [{ state: "stale", refresh: "deferred", integrity: "inspection_limited" },
    { state: "stale", refresh: "failed" }, { state: "missing" }, { state: "degraded" }]) {
    assert.equal(library(catalogue(cache)).state, "degraded");
  }
  const unavailable = catalogue({ state: "unavailable" });
  assert.equal(library(unavailable).state, "failed");
  assert.equal(deriveOverallDiagnosticsState(unavailable), "unavailable");
});

test("Runtime requires configuration and both current-main capabilities with prerequisite semantics", () => {
  assert.equal(domain(repository(), runtime({ configured: false }), runner(), "adt-runtime").state, "failed");
  assert.equal(operationalOverall(deriveOperationalDomains(repository(), runtime({ configured: false }), runner(), true)).state, "failed");
  assert.equal(domain(repository(), runtime({ graphCapabilityAvailable: false }), runner(), "adt-runtime").state, "failed");
  assert.equal(domain(repository(), runtime({ capabilityAvailable: false }), runner(), "adt-runtime").state, "failed");
  assert.equal(domain(repository(), runtime(), runner(), "adt-runtime").state, "degraded");
  const unreachable = runtimeDiagnosticChecks(runtime({ reachable: false, authenticationAccepted: null, protocolCompatible: false, capabilityAvailable: false, graphCapabilityAvailable: false, wrappingKeyMatches: false }));
  for (const id of ["runtime-authentication", "runtime-protocol", "runtime-capability", "runtime-graph-capability", "runtime-wrapping-key"]) assert.equal(unreachable.find(check => check.id === id).status.label, "Not verified");
});

test("Runtime aggregation requires an operational management and scoped storage observation", () => {
  const state = diagnostic => runtimeDiagnosticDomain({
    ...runtime(), executionPath: diagnostic ? { state: "observed", diagnostic } : undefined,
  });
  const available = { status: "available" };
  const diagnostic = { management: { result: "ok" }, workflowHistory: { result: "ok" }, dependencies: {
    postgres: available, checkpoints: available, workflow: available, broker: { status: "unavailable" },
  } };
  assert.equal(state().state, "degraded");
  assert.equal(state({ ...diagnostic, workflowHistory: undefined }).state, "degraded");
  assert.equal(state().checks.find(check => check.id === "runtime-workflow-storage").status.label, "Not verified");
  assert.equal(state(diagnostic).state, "healthy");
  const unavailable = state({ ...diagnostic, dependencies: { ...diagnostic.dependencies, workflow: { status: "unavailable" } } });
  assert.equal(unavailable.state, "failed");
  assert.equal(unavailable.checks.find(check => check.id === "runtime-management").status.label, "Available");
  const rejected = state({
    management: { result: "authentication_failed" },
    dependencies: Object.fromEntries(Object.keys(diagnostic.dependencies).map(key => [key, { status: "not_verified" }])),
  });
  assert.equal(rejected.state, "failed");
  assert.equal(rejected.checks.find(check => check.id === "runtime-workflow-storage").status.label, "Not verified");
});

test("Runner operational observations and CLI compatibility prevent false Healthy claims", () => {
  const cases = [
    runner({ control: { state: "available", value: { emergencyStopped: true, updatedAt: "2026-01-01T00:00:00Z", hardRestart: { attempted: false, succeeded: false }, role: "integrated", executor: null } } }),
    runner({ control: { state: "available", value: { emergencyStopped: false, updatedAt: "2026-01-01T00:00:00Z", hardRestart: { attempted: false, succeeded: false }, role: "controller", executor: { healthy: false, generation: "g", activeExecutionId: null, activity: null, boundary: "container" } } } }),
    runner({ environments: { state: "available", value: [{ environment: { key: "dev", name: "Dev", enabled: true, ready: true, sandbox: "workspace-write" }, workspace: { state: "unavailable" }, sandbox: { state: "available", value: { environmentKey: "dev", status: "available", backend: "container", reason: "ok" } } }] } }),
    runner({ environments: { state: "available", value: [{ environment: { key: "dev", name: "Dev", enabled: true, ready: true, sandbox: "workspace-write" }, workspace: { state: "available", value: { filesystemReady: true } }, sandbox: { state: "available", value: { environmentKey: "dev", status: "unavailable", backend: "bubblewrap", reason: "permission_denied" } } }] } }),
    runner({ jobs: { state: "unavailable" } }),
    runner({ connection: connection({ compatibility: { protocol: "compatible", runnerRevision: "current", codexVersion: "mismatch" } }) }),
  ];
  for (const value of cases) assert.notEqual(domain(repository(), runtime(), value, "codex-runner").state, "healthy");
  const jobs = runnerDiagnosticChecks(cases[4]).find(check => check.id === "runner-operations"); assert.equal(jobs.status.label, "Unknown");
  assert.equal(runnerDiagnosticChecks(cases[5]).find(check => check.id === "runner-codex-cli").status.label, "Version mismatch");
  const missing = runner({ connection: { state: "configuration-missing", label: "missing" }, capabilities: { state: "unavailable", reason: "unknown" }, authentication: { state: "unavailable" } });
  assert.equal(domain(repository(), runtime(), missing, "codex-runner").state, "not-configured");
  assert.equal(operationalOverall(deriveOperationalDomains(repository(), runtime(), missing, true)).state, "degraded");
});

test("Runner newer than ADT is uncertain, while an older Runner still requires update", () => {
  const newer = runner({ connection: connection({ compatibility: { protocol: "compatible", runnerRevision: "runner_newer_than_adt", codexVersion: "current" } }) });
  const newerCheck = runnerDiagnosticChecks(newer).find(check => check.id === "runner-revision");
  assert.equal(newerCheck.status.label, "Runner newer than ADT");
  assert.equal(newerCheck.status.tone, "warning");
  assert.notEqual(newerCheck.status.label, "Update required");
  assert.equal(domain(repository(), runtime(), newer, "codex-runner").state, "degraded");
  const older = runner({ connection: connection({ compatibility: { protocol: "compatible", runnerRevision: "update_available", codexVersion: "current" } }) });
  const olderCheck = runnerDiagnosticChecks(older).find(check => check.id === "runner-revision");
  assert.equal(olderCheck.status.label, "Update required");
  assert.equal(olderCheck.status.tone, "negative");
  assert.equal(domain(repository(), runtime(), older, "codex-runner").state, "failed");
});

test("safe Runner collector isolates read-only observations and never invokes functional or mutation methods", async () => {
  const called = [], client = { capabilities: async () => connection().capabilities, authStatus: async () => ({ connected: true }), controlStatus: async () => { called.push("controlStatus"); throw Error("private"); }, environments: async () => { called.push("environments"); return []; }, jobs: async limit => { called.push(`jobs:${limit}`); return { capacity: { maxActive: 1, activeJobId: null }, jobs: [] }; }, authEnvironmentDiagnostics: async () => { called.push("authEnvironmentDiagnostics"); return authEnvironment; }, workspaceDiagnostics: async () => { throw Error("unused"); }, sandboxDiagnostics: async () => { throw Error("unused"); }, testCodex: async () => { called.push("testCodex"); }, emergencyStop: async () => { called.push("emergencyStop"); } };
  const result = await collectSafeRunnerDiagnostics({ clientFactory: () => client, logger: () => {} });
  assert.equal(result.control.state, "unavailable"); assert.equal(result.jobs.state, "available");
  assert.equal(result.authEnvironment.state, "not-observed");
  assert.deepEqual(called.sort(), ["controlStatus", "environments", "jobs:5"].sort());
});

test("presentation models never serialize private Runner or secret inputs", () => {
  const value = runner(); value.privatePath = "/private/workspace"; value.token = "provider-secret";
  assert.doesNotMatch(JSON.stringify(runnerDiagnosticChecks(value)), /private\/workspace|provider-secret|token|remote|filename|authority/);
});

test("Runner capability evidence preserves reachability when CLI or authentication is unavailable", () => {
  const noCodexCapabilities = { ...connection().capabilities, codexAvailable: false, deviceAuth: false };
  const noCodex = runner({ connection: { ...connection(), state: "unavailable", label: "Runner unavailable", capabilities: noCodexCapabilities }, capabilities: { state: "available", value: noCodexCapabilities } });
  let checks = runnerDiagnosticChecks(noCodex);
  assert.equal(checks.find(check => check.id === "runner-reachability").status.label, "Available");
  assert.equal(checks.find(check => check.id === "runner-protocol").status.label, "Compatible");
  assert.equal(checks.find(check => check.id === "runner-revision").status.label, "Current");
  assert.equal(checks.find(check => check.id === "runner-codex-cli").status.label, "Unavailable");
  assert.equal(checks.find(check => check.id === "runner-revision").value, String(noCodexCapabilities.runnerRevision));
  assert.equal(checks.find(check => check.id === "runner-codex-cli").value, noCodexCapabilities.codexVersion);
  assert.equal(checks.find(check => check.id === "runner-device-auth").status.label, "Unavailable");
  assert.equal(checks.find(check => check.id === "runner-job-execution").status.label, "Available");
  assert.doesNotMatch(JSON.stringify(checks), /Runner capabilities could not be reached/);
  assert.notEqual(domain(repository(), runtime(), noCodex, "codex-runner").state, "healthy");

  const authUnknown = runner({ connection: { ...connection(), state: "unavailable", label: "Auth unavailable" }, authentication: { state: "unavailable" } });
  checks = runnerDiagnosticChecks(authUnknown);
  assert.equal(checks.find(check => check.id === "runner-reachability").status.label, "Available");
  assert.equal(checks.find(check => check.id === "runner-protocol").status.label, "Compatible");
  assert.equal(checks.find(check => check.id === "runner-authentication").status.label, "Unknown");
  assert.ok(checks.some(check => check.id === "runner-operations"));

  const noDeviceCapabilities = { ...connection().capabilities, deviceAuth: false };
  const noDevice = runner({ connection: { ...connection(), state: "update-required", label: "Update", capabilities: noDeviceCapabilities }, capabilities: { state: "available", value: noDeviceCapabilities } });
  checks = runnerDiagnosticChecks(noDevice);
  assert.equal(checks.find(check => check.id === "runner-protocol").status.label, "Compatible");
  assert.equal(checks.find(check => check.id === "runner-device-auth").status.label, "Unavailable");

  const unreachable = runner({ connection: { state: "unavailable", label: "Unavailable" }, capabilities: { state: "unavailable", reason: "unreachable" }, authentication: { state: "unavailable" } });
  assert.equal(runnerDiagnosticChecks(unreachable).find(check => check.id === "runner-reachability").status.label, "Unavailable");
});

test("Runner Healthy readiness requires at least one enabled ready environment", () => {
  for (const environments of [[], [{ ...readyEnvironment, environment: { ...readyEnvironment.environment, enabled: false } }], [{ ...readyEnvironment, environment: { ...readyEnvironment.environment, ready: false } }]]) {
    const value = runner({ environments: { state: "available", value: environments } });
    assert.equal(domain(repository(), runtime(), value, "codex-runner").state, "failed");
  }
  const healthy = runner();
  assert.equal(runnerDiagnosticChecks(healthy).find(check => check.id === "runner-environments").status.label, "Ready");
  assert.equal(domain(repository(), runtime(), healthy, "codex-runner").state, "healthy");
});

test("intentionally unobserved active auth diagnostics do not degrade passive Runner or overall health", () => {
  const passive = runner({ authEnvironment: { state: "not-observed" } });
  const checks = runnerDiagnosticChecks(passive);
  assert.equal(checks.some(check => check.id === "runner-auth-environment"), false);
  assert.equal(domain(repository(), runtime(), passive, "codex-runner").state, "healthy");
  assert.equal(operationalOverall(deriveOperationalDomains(repository(), runtime(), passive, true)).state, "degraded");

  const failedObservation = runner({ authEnvironment: { state: "unavailable" } });
  const failedCheck = runnerDiagnosticChecks(failedObservation).find(check => check.id === "runner-auth-environment");
  assert.equal(failedCheck.status.label, "Unknown");
  assert.equal(failedCheck.status.tone, "warning");
  assert.equal(domain(repository(), runtime(), failedObservation, "codex-runner").state, "degraded");

  const activeCheck = runnerDiagnosticChecks(runner()).find(check => check.id === "runner-auth-environment");
  assert.equal(activeCheck.status.label, "Ready");
  assert.equal(activeCheck.status.tone, "positive");
});

test("auth-environment health requires a viable bounded TLS route and readable configured CA", () => {
  assert.equal(authEnvironmentStatusPresentation(authEnvironment).tone, "positive");
  assert.equal(authEnvironmentStatusPresentation({ ...authEnvironment, ipv6Available: true, ipv4TlsConnectivity: "failed", ipv6TlsConnectivity: "failed", deviceAuthRoute: { responseReceived: false } }).tone, "negative");
  assert.equal(authEnvironmentStatusPresentation({ ...authEnvironment, dnsResolution: "ok", ipv4TlsConnectivity: "failed", ipv6TlsConnectivity: "unavailable", deviceAuthRoute: { responseReceived: false } }).tone, "negative");
  assert.equal(authEnvironmentStatusPresentation({ ...authEnvironment, customCaSource: "ssl_cert_file", customCaFileReadable: false }).tone, "negative");
  assert.equal(authEnvironmentStatusPresentation({ ...authEnvironment, dnsResolution: "failed", ipv4TlsConnectivity: "failed", deviceAuthRoute: { responseReceived: true, status: 405 }, httpsProxyConfigured: true }).tone, "negative");
  assert.equal(authEnvironmentStatusPresentation({ ...authEnvironment, ipv4Available: false, ipv6Available: true, ipv4TlsConnectivity: "unavailable", ipv6TlsConnectivity: "ok" }).tone, "positive");
  assert.equal(authEnvironmentStatusPresentation({ ...authEnvironment, ipv6Available: true, ipv4TlsConnectivity: "failed", ipv6TlsConnectivity: "failed", deviceAuthRoute: { responseReceived: true, status: 407 } }).tone, "negative");
});

test("historical restart failure follows current execution-boundary health", () => {
  const failedRestart = { attempted: true, succeeded: false, reason: "request_failed" };
  const active = runner({ control: { state: "available", value: { emergencyStopped: true, updatedAt: "2026-01-01T00:00:00Z", hardRestart: failedRestart, role: "controller", executor: { healthy: true, generation: "new", activeExecutionId: null, activity: null, boundary: "container" } } } });
  assert.equal(runnerDiagnosticChecks(active).find(check => check.id === "runner-hard-restart").status.tone, "negative");
  const recovered = runner({ control: { state: "available", value: { emergencyStopped: false, updatedAt: "2026-01-01T00:00:00Z", hardRestart: failedRestart, role: "controller", executor: { healthy: true, generation: "new", activeExecutionId: null, activity: null, boundary: "container" } } } });
  assert.equal(runnerDiagnosticChecks(recovered).find(check => check.id === "runner-hard-restart").status.tone, "warning");
  assert.notEqual(domain(repository(), runtime(), recovered, "codex-runner").state, "failed");
  const unhealthy = runner({ control: { state: "available", value: { emergencyStopped: false, updatedAt: "2026-01-01T00:00:00Z", hardRestart: { attempted: true, succeeded: true }, role: "controller", executor: { healthy: false, generation: "new", activeExecutionId: null, activity: null, boundary: "container" } } } });
  assert.equal(domain(repository(), runtime(), unhealthy, "codex-runner").state, "failed");
});

test("safe Runner collector retains capability and other observations when auth status fails", async () => {
  const calls = [], client = { capabilities: async () => connection().capabilities, authStatus: async () => { throw Error("private auth body"); }, controlStatus: async () => { calls.push("control"); return runner().control.value; }, environments: async () => { calls.push("environments"); return []; }, jobs: async () => { calls.push("jobs"); return { capacity: { maxActive: 1, activeJobId: null }, jobs: [] }; }, authEnvironmentDiagnostics: async () => { calls.push("auth-environment"); return authEnvironment; }, workspaceDiagnostics: async () => { throw Error("unused"); }, sandboxDiagnostics: async () => { throw Error("unused"); } };
  const logs = [], result = await collectSafeRunnerDiagnostics({ clientFactory: () => client, logger: value => logs.push(value) });
  assert.equal(result.capabilities.state, "available");
  assert.equal(result.authentication.state, "unavailable");
  assert.equal(result.control.state, "available");
  assert.equal(result.environments.state, "available");
  assert.equal(result.jobs.state, "available");
  assert.equal(result.authEnvironment.state, "not-observed");
  assert.doesNotMatch(JSON.stringify({ result, logs }), /private auth body/);
  assert.deepEqual(calls.sort(), ["control", "environments", "jobs"].sort());
});

test("unconfirmed Runner reads carry their own safe component, cause and reference to the check", async () => {
  const incidentId = "12345678-1234-4321-8765-123456789abc";
  const authFailure = new CodexRunnerError("runner_unavailable", undefined, "app_server_unavailable", {
    origin: "app_server", failureCause: "app_server_rpc_timeout", incidentId, private: "private upstream data",
  });
  const fixture = {
    capabilities: async () => connection().capabilities,
    authStatus: async () => { throw authFailure; },
    controlStatus: async () => runner().control.value,
    environments: async () => [readyEnvironment.environment],
    workspaceDiagnostics: async () => { throw new CodexRunnerError("runner_unavailable", "dns_failure"); },
    sandboxDiagnostics: async () => null,
    jobs: async () => { throw new CodexRunnerError("invalid_response"); },
  };
  const logs = [];
  const result = await collectSafeRunnerDiagnostics({clientFactory: () => fixture, logger: value => logs.push(value)});
  assert.deepEqual(result.authentication.failure, {category: "runner_unavailable", transport: undefined,
    origin: "app_server", failureCause: "app_server_rpc_timeout", incidentId});
  const checks = runnerDiagnosticChecks(result);
  const get = id => checks.find(item => item.id === id).status;
  assert.match(get("runner-authentication").description, new RegExp(incidentId));
  assert.match(get("runner-authentication").description, /did not respond before the deadline/);
  assert.match(get("runner-environment-dev-workspace").description, /dns failure/);
  assert.equal(get("runner-operations").label, "Unknown");
  assert.doesNotMatch(JSON.stringify({checks, result, logs}), /private upstream data/);
});

test("unified Runner collection probes sandbox only for known integrated enabled environments", async () => {
  const run = async ({ role, controlFails = false, enabled = true }) => {
    const calls = [], client = {
      capabilities: async () => connection().capabilities,
      authStatus: async () => ({ connected: true }),
      controlStatus: async () => { calls.push("control"); if (controlFails) throw Error("unknown control"); return { ...runner().control.value, role }; },
      environments: async () => [{ key: "dev", name: "Dev", enabled, ready: enabled, sandbox: "workspace-write" }],
      workspaceDiagnostics: async key => { calls.push(`workspace:${key}`); return readyEnvironment.workspace.value; },
      sandboxDiagnostics: async key => { calls.push(`sandbox:${key}`); return readyEnvironment.sandbox.value; },
      jobs: async () => ({ capacity: { maxActive: 1, activeJobId: null }, jobs: [] }),
      authEnvironmentDiagnostics: async () => authEnvironment,
      testCodex: async () => { calls.push("testCodex"); },
      emergencyStop: async () => { calls.push("emergencyStop"); },
      resume: async () => { calls.push("resume"); },
      startJob: async () => { calls.push("startJob"); },
    };
    const result = await collectSafeRunnerDiagnostics({ clientFactory: () => client, logger: () => {} });
    return { calls, result };
  };
  const integrated = await run({ role: "integrated" });
  assert.ok(integrated.calls.includes("sandbox:dev"));
  assert.equal(integrated.result.environments.value[0].sandbox.state, "available");
  const split = await run({ role: "controller" });
  assert.doesNotMatch(JSON.stringify(split.calls), /sandbox|testCodex|emergencyStop|resume|startJob/);
  assert.equal(split.result.environments.value[0].sandbox.state, "not-observed");
  const unknown = await run({ role: "controller", controlFails: true });
  assert.doesNotMatch(JSON.stringify(unknown.calls), /sandbox|testCodex|emergencyStop|resume|startJob/);
  assert.equal(unknown.result.environments.value[0].sandbox.state, "not-observed");
  const disabled = await run({ role: "integrated", enabled: false });
  assert.doesNotMatch(JSON.stringify(disabled.calls), /workspace|sandbox|testCodex|emergencyStop|resume|startJob/);
  assert.equal(disabled.result.environments.value[0].workspace.state, "not-observed");
});

test("capability failure classification preserves protocol response and transport semantics", async () => {
  const collect = async error => {
    const calls = [];
    const result = await collectSafeRunnerDiagnostics({ clientFactory: () => ({ capabilities: async () => { calls.push("capabilities"); throw error; }, authStatus: async () => { calls.push("auth"); throw Error("must not run"); }, controlStatus: async () => { calls.push("control"); return runner().control.value; }, environments: async () => { calls.push("environments"); return []; }, workspaceDiagnostics: async () => { calls.push("workspace"); throw Error("must not run"); }, sandboxDiagnostics: async () => { calls.push("sandbox"); throw Error("must not run"); }, jobs: async () => { calls.push("jobs"); return runner().jobs.value; }, authEnvironmentDiagnostics: async () => { calls.push("auth-environment"); return authEnvironment; } }), logger: () => {} });
    assert.deepEqual(calls, ["capabilities"]);
    assert.equal(result.authEnvironment.state, "not-observed");
    return result;
  };
  const update = await collect(new CodexRunnerError("runner_update_required"));
  let checks = runnerDiagnosticChecks(update);
  assert.equal(update.capabilities.reason, "update-required");
  assert.equal(update.connection.state, "update-required");
  assert.equal(checks.find(check => check.id === "runner-reachability").status.label, "Available");
  assert.equal(checks.find(check => check.id === "runner-protocol").status.label, "Update required");
  const transport = await collect(new CodexRunnerError("runner_unavailable", "timeout"));
  checks = runnerDiagnosticChecks(transport);
  assert.equal(transport.capabilities.reason, "unreachable");
  assert.equal(checks.find(check => check.id === "runner-reachability").status.label, "Unavailable");
  assert.equal(checks.find(check => check.id === "runner-protocol").status.label, "Unknown");
});

test("failed Runner capabilities degrade the overall diagnostics model without blocking safe fallback checks", async () => {
  const unavailable = await collectSafeRunnerDiagnostics({ clientFactory: () => ({ capabilities: async () => { throw new CodexRunnerError("runner_unavailable", "timeout"); } }), logger: () => {} });
  const runnerDomain = domain(repository(), runtime(), unavailable, "codex-runner");
  assert.equal(runnerDomain.state, "failed");
  assert.equal(runnerDomain.checks.find(check => check.id === "runner-reachability").status.label, "Unavailable");
  assert.ok(runnerDomain.checks.length > 1);
});

test("passive split sandbox Not observed does not degrade an otherwise healthy Runner",()=>{const passive=runner({environments:{state:"available",value:[{...readyEnvironment,sandbox:{state:"not-observed"}}]}}),domain=deriveOperationalDomains(repository(),runtime(),passive,true).find(value=>value.key==="codex-runner");assert.equal(domain.state,"healthy");const failed=runner({environments:{state:"available",value:[{...readyEnvironment,sandbox:{state:"available",value:{environmentKey:"dev",status:"unavailable",backend:"container",reason:"execution_probe_failed"}}}]}});assert.equal(deriveOperationalDomains(repository(),runtime(),failed,true).find(value=>value.key==="codex-runner").state,"failed")});

test('Runtime diagnostics present canonical component freshness instead of revision observation',()=>{
 const base={configured:true,reachable:true,authenticationAccepted:true,protocolCompatible:true,capabilityAvailable:true,graphCapabilityAvailable:true,adrianSecurityCapabilityAvailable:true,adrianSecurityTestCapabilityAvailable:true,wrappingKeyMatches:true,runtimeRevision:'a'.repeat(40),runtimeSourceHeadRevision:'b'.repeat(40),elapsedMs:5};
 for(const [runtimeFreshness,label] of [['current','Current'],['superseded','Update required'],['unknown','Not verified']]){const check=runtimeDiagnosticChecks({...base,runtimeFreshness}).find(item=>item.id==='runtime-freshness');assert.equal(check.status.label,label);assert.match(check.value,/aaaaaaaaaaaa/);assert.doesNotMatch(check.status.label,/Observed/);if(runtimeFreshness==='superseded')assert.match(check.guidance,/latest applicable ADT Runtime image/)}
});
