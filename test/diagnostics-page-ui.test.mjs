import assert from "node:assert/strict";
import test from "node:test";
import { installTsxHook } from "./render-tsx.mjs";

const require = installTsxHook();
const React = require("react");
const { act, create } = require("react-test-renderer");
const { createElement: element, Suspense } = React;
const { DiagnosticCopyAction, DiagnosticReportsProvider } = require("../components/DiagnosticCopyActions.tsx");
const {
  ArtifactLibraryDomain, AuthenticationDomain, ControlPlaneDomain, DiagnosticDomainFrame,
  DiagnosticsOverall, DiagnosticsOverallPanel, RunnerDomain, RuntimeDomain,
} = require("../components/DiagnosticsDomains.tsx");
const { DiagnosticsObservations } = require("../components/DiagnosticsObservations.tsx");
const { DiagnosticsOverview } = require("../components/DiagnosticsOverview.tsx");
const { DiagnosticsMaintenanceProvider, MaintenanceDuePanel } = require("../components/DiagnosticsMaintenance.tsx");
const { ArtifactValidationProvider } = require("../components/ArtifactValidationAction.tsx");
const { KnowledgeIndexStatusPanel } = require("../components/KnowledgeIndexStatus.tsx");
const { FileStorageDiagnostics } = require("../components/FileStorageDiagnostics.tsx");

const observedAt = "2026-09-22T00:00:00.000Z";
const revision = "a".repeat(40);
const sections = ["overall", "authentication-access", "artifact-library", "application-control-plane", "adt-runtime",
  "codex-runner", "knowledge-index", "object-storage", "maintenance"];
const contract = {
  generatedAt: observedAt, identity: { login: "private-user", githubId: 123, sessionState: "valid" },
  configuration: { backend: "file", owner: "private-owner", repository: "private-repository", branch: "private-branch",
    artifactRoot: "/private/artefacts", cacheBinding: "configured", authSecrets: { SESSION_SECRET: "configured" } },
  authorization: { repositoryMatches: true, liveState: "authorized", repositoryIdPresent: true,
    installationIdPresent: true, lastCheckedAt: observedAt },
  installation: { state: "detected", repositoryId: 55644, installationId: 234667 },
  permissions: { contentsRead: { effective: true }, contentsWrite: { effective: true }, checkedAt: observedAt },
  repositoryRevision: { state: "available", value: revision },
  cache: { state: "fresh", revision, currentRevisionMatches: true, artifactCount: 8, integrity: "verified" },
  validation: { state: "not_run" },
};
const snapshot = { state: "current", checkedAt: observedAt,
  components: { worker: { state: "current" }, runtime: { state: "current" }, runner: { state: "current" } } };
const knowledge = { revision, indexedRevision: revision, lexical: "available", semantic: "ready", documents: 4,
  chunks: 4, embedded: 4, failed: 0, indexing: 0, retryAt: null, configuration: null };
const unavailableRuntime = { value: null, observedAt, diagnostic: { requestId: "bb832c93-01fc-470d-9064-1d227408edde" } };
const runner = { value: {
  connection: { state: "configuration-missing", label: "Runner configuration missing" },
  capabilities: { state: "unavailable", reason: "unknown" }, control: { state: "unavailable" },
  authentication: { state: "unavailable" }, environments: { state: "unavailable" },
}, observedAt };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { resolve, promise };
}
const text = node => typeof node === "string" ? node : node.children.map(text).join("");
const button = (node, name) => node.findAllByType("button").find(item => text(item) === name);
const reportSection = (report, domain) => report.sections.find(item => item.domain === domain);
const source = (report, domain, name) => reportSection(report, domain).evidence.find(item => item.name === name);
const overview = view => view.root.findByType("nav");
const tile = (view, id) => overview(view).findAllByType("a").find(link => link.props.href === `#${id}` && link.props["aria-label"]);

function renderDiagnostics({ observations, authentication = observations.repository, freshness = Promise.resolve(snapshot) }) {
  return create(element(DiagnosticsObservations, null,
    element(DiagnosticReportsProvider, null, element(DiagnosticsMaintenanceProvider, null, element(ArtifactValidationProvider, null,
      element("header", null, element(DiagnosticCopyAction)),
      element(DiagnosticsOverview),
      element(Suspense, { fallback: element(DiagnosticsOverallPanel, { pending: 3 }) },
        element(DiagnosticsOverall, { observations, authentication, deploymentConfigured: false })),
      element(AuthenticationDomain, { initial: authentication }),
      element(ArtifactLibraryDomain, { initial: observations.repository }),
      element(ControlPlaneDomain, { deployment: null, observedAt, freshness }),
      element(Suspense, { fallback: element(DiagnosticDomainFrame, { id: "adt-runtime", state: "pending" }) },
        element(RuntimeDomain, { initial: observations.runtime })),
      element(RunnerDomain, { initial: observations.runner }),
      element(KnowledgeIndexStatusPanel, { diagnostics: true }),
      element(FileStorageDiagnostics, { operator: false }),
      element(MaintenanceDuePanel, { initial: freshness }),
    )))));
}

test("the nine section headers and global copy work during progressive loading and after independent actions", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const repository = Promise.resolve({ value: contract, observedAt });
  const runtime = deferred();
  const observations = { repository, runtime: runtime.promise, runner: Promise.resolve(runner) };
  const freshness = Promise.resolve(snapshot);
  const validation = deferred();
  const readiness = deferred();
  let validationAttempts = 0, copied, view;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    requests.push([url, init.method ?? "GET"]);
    if (url === "/api/advisor/knowledge/index") return Response.json(knowledge);
    if (url === "/api/diagnostics/repository/validation") {
      if (++validationAttempts === 1) return validation.promise;
      return Response.json({ error: "private backend exception" }, { status: 503 });
    }
    if (url === "/api/files?action=readiness") return readiness.promise;
    assert.fail(`Unexpected request ${url}`);
  });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { async writeText(value) { copied = value; } } });
  t.after(async () => {
    await act(async () => view?.unmount());
    delete navigator.clipboard;
  });

  await act(async () => { view = renderDiagnostics({ observations, freshness }); });

  assert.equal(view.root.findAllByType("button").filter(item => text(item) === "Copy all technical details").length, 1);
  for (const id of sections) {
    const panel = view.root.findAllByType("section").find(node => node.props.id === id);
    assert.ok(panel, id);
    const header = panel.findByType("header");
    assert.equal(header.findByType("h2").props.id, panel.props["aria-labelledby"]);
    assert.ok(header.findAll(node => node.props.role === "status").length);
    assert.ok(button(header, "Copy technical details"));
    assert.ok(tile(view, id), `Overview links to ${id}`);
  }
  assert.match(tile(view, "adt-runtime").props["aria-label"], /Checking/);
  assert.match(tile(view, "object-storage").props["aria-label"], /Checking/);
  assert.deepEqual(requests, [["/api/advisor/knowledge/index", "GET"], ["/api/files?action=readiness", "GET"]]);
  const copy = async domain => {
    const before = requests.length;
    const target = domain ? view.root.findAllByType("section").find(item => item.props.id === domain).findByType("header") : view.root;
    await act(async () => button(target, domain ? "Copy technical details" : "Copy all technical details").props.onClick());
    assert.equal(requests.length, before);
    return JSON.parse(copied);
  };

  let result = await copy();
  assert.deepEqual(result.sections.map(section => section.domain), sections);
  assert.equal(reportSection(result, "overall").status, "pending");
  assert.equal(source(result, "adt-runtime", "runtime").state, "pending");
  assert.equal(source(result, "object-storage", "storageReadiness").state, "pending");
  assert.equal(source(result, "codex-runner", "workspaces").state, "not_queried");
  const login = await copy("authentication-access");
  assert.deepEqual(login.sections, [reportSection(result, "authentication-access")]);
  assert.equal(login.sections[0].evidence[0].details.authorization, "authorized");
  assert.doesNotMatch(copied, /private-user|55644|234667/);

  await act(async () => runtime.resolve(unavailableRuntime));
  assert.match(tile(view, "adt-runtime").props["aria-label"], /Unavailable/);
  assert.equal(requests.length, 2);
  result = await copy();
  assert.equal(reportSection(result, "overall").status, "failed");
  assert.equal(source(result, "overall", "overall").details.domains.length, 5);
  assert.equal(source(result, "adt-runtime", "runtime").state, "unavailable");
  assert.equal(source(result, "adt-runtime", "runtime").failure.requestId, unavailableRuntime.diagnostic.requestId);

  await act(async () => { void button(view.root, "Validate artifacts").props.onClick(); });
  assert.match(tile(view, "artifact-library").props["aria-label"], /Refreshing/);
  assert.equal(source(await copy(), "artifact-library", "validation").state, "pending");
  await act(async () => validation.resolve(Response.json({ validation: { state: "invalid", revision, validCount: 7, invalidCount: 1,
    errors: [{ path: "private/path.md", code: "invalid_metadata", message: "private exception" },
      { path: "secret.md", code: "arbitrary_bad_value", message: "secret" }],
  } })));
  assert.match(tile(view, "artifact-library").props["aria-label"], /Unavailable/);
  assert.ok(overview(view).findAllByType("a").some(link => link.props.href === "#artifact-validation-result"));
  const latest = source(await copy(), "artifact-library", "validation");
  assert.equal(latest.state, "observed");
  assert.deepEqual(latest.details.codes, ["invalid_metadata"]);
  assert.equal(latest.details.omittedErrorCount, 1);
  assert.doesNotMatch(copied, /private|arbitrary_bad_value/);
  await act(async () => button(view.root, "Validate artifacts again").props.onClick());
  const stale = source(await copy(), "artifact-library", "validation");
  assert.equal(stale.state, "stale");
  assert.equal(stale.observedAt, latest.observedAt);
  assert.equal(stale.failure.httpStatus, 503);

  const object = view.root.findAllByType("section").find(item => item.props.id === "object-storage");
  assert.equal(button(object, "Validate write, read and delete"), undefined);
  assert.equal(button(object, "Reconcile file operations"), undefined);
  assert.equal(button(object, "Check readiness").props["aria-busy"], true);
  await act(async () => readiness.resolve(Response.json({
    state: "bucket_accessible", settings: { endpoint: "https://private-storage.local", bucket: "private-bucket", region: "private-region", pathStyle: true, maxFileBytes: 5000 },
    metrics: { files: 3, bytes: "42", pending: 0, unconfirmed: 1, failed: 0, extractionFailures: 0, integrityFailures: 0 },
  })));
  const storage = source(await copy("object-storage"), "object-storage", "storageReadiness");
  assert.equal(storage.state, "observed");
  assert.equal(object.findByType("time").props.dateTime, storage.observedAt);
  assert.deepEqual(source(await copy(), "object-storage", "storageReadiness"), storage);
  assert.equal(storage.details.metrics.files, 3);
  assert.equal(storage.details.pathStyle, true);
  assert.doesNotMatch(copied, /private|storage.local/);
  assert.match(tile(view, "object-storage").props["aria-label"], /Healthy/);
});

test("healthy core services coexist with incomplete semantic indexing and optional unconfigured storage", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const repository = Promise.resolve({ value: contract, observedAt });
  const available = { status: "available" };
  const runtime = { configured: true, reachable: true, readinessAccepted: true, authenticationAccepted: true,
    protocolCompatible: true, capabilityAvailable: true, graphCapabilityAvailable: true, wrappingKeyMatches: true, elapsedMs: 1,
    executionPath: { state: "observed", observedAt, diagnostic: {
      management: { result: "ok", requestId: "c".repeat(32), elapsedMs: 1 }, workflowHistory: { result: "ok" },
      dependencies: { postgres: available, checkpoints: available, workflow: available, broker: available },
    } },
  };
  const capabilities = { protocolVersion: 1, runnerVersion: revision, releaseMetadata: "current", codexAvailable: true,
    deviceAuth: true, jobExecution: true, runnerRevision: 1, codexVersion: "1.2.3" };
  const healthyRunner = { ...runner.value,
    connection: { state: "connected", label: "Connected", capabilities,
      compatibility: { protocol: "compatible", runnerRevision: "current", codexVersion: "current" } },
    capabilities: { state: "available", value: capabilities },
    authentication: { state: "available", value: { connected: true } },
    control: { state: "available", value: { emergencyStopped: false, updatedAt: observedAt,
      hardRestart: { attempted: false, succeeded: false }, role: "integrated", executor: null } },
    environments: { state: "available", value: [{ environment: { key: "fixture", name: "Fixture", enabled: true, ready: true },
      workspace: { state: "not-observed" }, sandbox: { state: "not-observed" } }] },
    jobs: { state: "not-observed" }, authEnvironment: { state: "not-observed" },
  };
  // One healthy core with independent optional observations, including two wire forms for missing storage.
  const metrics = { files: 0, bytes: "0", pending: 0, unconfirmed: 0, failed: 0, extractionFailures: 0, integrityFailures: 0 };
  const readiness = [
    Response.json({ state: "storage_not_configured", metrics }),
    Response.json({ code: "storage_not_configured" }, { status: 503 }),
    Response.json({ state: "storage_permission_denied", metrics }),
    Response.json({}, { status: 503 }),
    Response.json({ state: "bucket_accessible", metrics }),
  ];
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url);
    if (url === "/api/advisor/knowledge/index") return Response.json({ ...knowledge, semantic: "index_incomplete", embedded: 2 });
    assert.equal(url, "/api/files?action=readiness");
    return readiness.shift();
  });
  let view, copied;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { async writeText(value) { copied = JSON.parse(value); } } });
  t.after(async () => {
    await act(async () => view?.unmount());
    delete navigator.clipboard;
  });
  await act(async () => {
    view = renderDiagnostics({ observations: { repository, runtime: Promise.resolve({ value: runtime, observedAt }),
      runner: Promise.resolve({ value: healthyRunner, observedAt }) } });
  });
  assert.deepEqual(calls, ["/api/advisor/knowledge/index", "/api/files?action=readiness"]);
  for (const id of sections.slice(0, 6)) assert.match(tile(view, id).props["aria-label"], /Healthy$/);
  assert.match(tile(view, "maintenance").props["aria-label"], /Up to date$/);
  assert.match(tile(view, "knowledge-index").props["aria-label"], /Degraded$/);
  assert.match(text(tile(view, "knowledge-index")), /Lexical search available.*Semantic indexing is incomplete/);
  const knowledgeIssue = overview(view).findAllByType("a").find(link => link.props.href === "#knowledge-index-readiness");
  assert.match(text(knowledgeIssue), /Semantic indexing is incomplete/);
  assert.ok(view.root.findAllByType("div").some(node => node.props.id === "knowledge-index-readiness"));

  const storagePanel = view.root.findAllByType("section").find(node => node.props.id === "object-storage");
  const check = async () => act(async () => { void button(storagePanel, "Check readiness").props.onClick(); });
  const copy = async () => {
    await act(async () => button(view.root, "Copy all technical details").props.onClick());
    return source(copied, "object-storage", "storageReadiness");
  };
  const assertStorage = (pattern, issue = false) => {
    assert.match(tile(view, "object-storage").props["aria-label"], pattern);
    assert.match(text(storagePanel.findByType("header")), pattern);
    assert.equal(overview(view).findAllByType("a").some(link => link.props.href === "#object-storage-readiness"), issue);
    assert.equal(tile(view, "overall").props["aria-label"], "Core operational health, Healthy");
  };
  assertStorage(/Not configured/);
  assert.equal((await copy()).details.state, "storage_not_configured");
  await check();
  assertStorage(/Not configured/);
  assert.equal(storagePanel.findAll(node => node.props.role === "alert").length, 0);
  assert.equal((await copy()).failure.cause, "storage_not_configured");
  await check();
  assertStorage(/Unavailable/, true);
  const failed = await copy();
  assert.equal(failed.details.state, "storage_permission_denied");
  await check();
  assertStorage(/Historical evidence/);
  const historical = await copy();
  assert.equal(historical.state, "stale");
  assert.equal(historical.observedAt, failed.observedAt);
  await check();
  assertStorage(/Healthy/);
  assert.deepEqual(calls, ["/api/advisor/knowledge/index", ...Array(5).fill("/api/files?action=readiness")]);
});

test("storage readiness runs once under Strict Mode, aborts on unmount and remains retryable", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const first = deferred();
  const remount = deferred();
  const metrics = { files: 0, bytes: "0", pending: 0, unconfirmed: 0, failed: 0, extractionFailures: 0, integrityFailures: 0 };
  const signals = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    signals.push(init?.signal);
    assert.equal(url, "/api/files?action=readiness");
    assert.equal(init.method ?? "GET", "GET");
    if (signals.length === 1) return first.promise;
    if (signals.length === 2) return remount.promise;
    return Response.json({ state: "bucket_accessible", metrics });
  });
  let view;
  t.after(async () => act(async () => view?.unmount()));
  async function mount() {
    await act(async () => {
      view = create(element(React.StrictMode, null,
        element(DiagnosticReportsProvider, null, element(FileStorageDiagnostics, { operator: true }))));
    });
  }
  const check = () => button(view.root, "Check readiness");
  await mount();
  assert.equal(signals.length, 1);
  assert.equal(check().props.disabled, true);
  assert.ok(button(view.root, "Validate write, read and delete"));
  assert.ok(button(view.root, "Reconcile file operations"));
  await act(async () => check().props.onClick());
  assert.equal(signals.length, 1);
  await act(async () => view.unmount());
  assert.equal(signals[0].aborted, true);

  await mount();
  assert.equal(signals.length, 2);
  await act(async () => first.resolve(Response.json({ state: "bucket_accessible", metrics })));
  assert.equal(check().props["aria-busy"], true);
  assert.doesNotMatch(text(view.root), /Bucket access verified/);
  await act(async () => remount.resolve(Response.json({}, { status: 503 })));
  assert.match(text(view.root), /Not verified/);
  assert.ok(view.root.findAll(node => node.props.role === "alert").length);
  assert.equal(check().props.disabled, false);

  await act(async () => check().props.onClick());
  assert.equal(signals.length, 3);
  assert.equal(check().props.disabled, false);
  assert.match(text(view.root), /Bucket access verified/);
});

test("Runner reports bound workspace evidence and preserve confirmed control across an older query and an uncertain resume", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const initialControl = { emergencyStopped: false, updatedAt: observedAt, hardRestart: { attempted: false, succeeded: false }, role: "integrated", executor: null };
  const capabilities = { protocolVersion: 1, runnerVersion: revision, releaseMetadata: "legacy", codexAvailable: true, deviceAuth: true, jobExecution: true };
  const initial = Promise.resolve({ observedAt, value: {
    connection: { state: "connected", label: "Connected to ChatGPT", capabilities },
    capabilities: { state: "available", value: capabilities }, authentication: { state: "available", value: { connected: true } },
    control: { state: "available", value: initialControl }, environments: { state: "unavailable" },
    jobs: { state: "not-observed" }, authEnvironment: { state: "not-observed" },
  } });
  const delayed = deferred();
  const calls = [];
  const workspaces = Array.from({ length: 18 }, (_, index) => ({
    environment: { key: `private-${index}`, name: `Private workspace ${index}`, enabled: true, ready: true, managedRepository: true },
    managedRepository: { owner: "private-owner", repository: "private-repo", baseBranch: "private-branch" },
    diagnostics: { filesystemReady: true, gitAvailable: true, gitRepository: false, headCommit: null, dirty: null },
    sandboxDiagnostic: { state: "unsupported" },
  }));
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    const parts = url.split("/");
    const endpoint = parts.at(-1);
    if (endpoint === "workspaces") return Response.json({ workspaces });
    if (endpoint === "jobs") return Response.json({ capacity: { maxActive: 1, activeJobId: null }, jobs: [] });
    if (endpoint !== "control") assert.fail(`Unexpected request ${url}`);
    if (init.method !== "POST") return delayed.promise;
    const { action } = JSON.parse(init.body);
    calls.push(action);
    if (action === "resume") throw new Error("private upstream exception");
    return Response.json({ ...initialControl, emergencyStopped: true });
  });
  let allowStop = false, copyText, view;
  Object.defineProperty(globalThis, "confirm", { configurable: true, value: () => allowStop });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { async writeText(value) { copyText = value; } } });
  t.after(async () => {
    await act(async () => view?.unmount());
    delete globalThis.confirm;
    delete navigator.clipboard;
  });
  await act(async () => {
    view = create(element(DiagnosticReportsProvider, null,
      element(DiagnosticsObservations, null, element(RunnerDomain, { initial }))));
  });
  async function click(label) {
    await act(async () => button(view.root, label).props.onClick());
  }
  async function copy() {
    await click("Copy technical details");
    return JSON.parse(copyText);
  }
  await click("Emergency Stop Runner");
  assert.deepEqual(calls, []);
  await click("Query operational details");
  assert.equal(source(await copy(), "codex-runner", "control").state, "pending");
  allowStop = true;
  await click("Emergency Stop Runner");
  await act(async () => delayed.resolve(Response.json(initialControl)));
  assert.deepEqual(calls, ["emergency-stop"]);
  const confirmed = await copy();
  assert.equal(source(confirmed, "codex-runner", "control").details.emergencyStopped, true);
  assert.equal(source(confirmed, "codex-runner", "workspaces").details.omittedCount, 3);
  assert.equal(source(confirmed, "codex-runner", "workspaces").details.workspaces[0].rootCheckout, false);
  assert.match(text(view.root), /No checkout \(expected for managed roots\)/);
  assert.doesNotMatch(copyText, /private-owner|private-repo|private-branch|Private workspace/);

  await click("Resume Runner");
  const stale = source(await copy(), "codex-runner", "control");
  assert.equal(stale.state, "stale");
  assert.equal(stale.observedAt, source(confirmed, "codex-runner", "control").observedAt);
  assert.equal(stale.failure.outcome, "unconfirmed");
  assert.ok(button(view.root, "Emergency Stop Runner").props.disabled);
  assert.ok(button(view.root, "Resume Runner").props.disabled);
  assert.deepEqual(calls, ["emergency-stop", "resume"]);
});
