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

test("the nine section headers and global copy work during progressive loading and after independent actions", async t => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const repository = Promise.resolve({ value: contract, observedAt });
  const runtime = deferred();
  const observations = { repository, runtime: runtime.promise, runner: Promise.resolve(runner) };
  const freshness = Promise.resolve(snapshot);
  const validation = deferred();
  let validationAttempts = 0, copied, view;
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init = {}) => {
    requests.push([url, init.method ?? "GET"]);
    if (url === "/api/advisor/knowledge/index") return Response.json(knowledge);
    if (url === "/api/diagnostics/repository/validation") {
      if (++validationAttempts === 1) return validation.promise;
      return Response.json({ error: "private backend exception" }, { status: 503 });
    }
    if (url === "/api/files?action=readiness") return Response.json({
      state: "bucket_accessible", settings: { endpoint: "https://private-storage.local", bucket: "private-bucket", region: "private-region", pathStyle: true, maxFileBytes: 5000 },
      metrics: { files: 3, bytes: "42", pending: 0, unconfirmed: 1, failed: 0, extractionFailures: 0, integrityFailures: 0 },
    });
    assert.fail(`Unexpected request ${url}`);
  });
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { async writeText(value) { copied = value; } } });
  t.after(async () => {
    await act(async () => view?.unmount());
    delete navigator.clipboard;
  });

  await act(async () => {
    view = create(element(DiagnosticsObservations, null,
      element(DiagnosticReportsProvider, null, element(DiagnosticsMaintenanceProvider, null, element(ArtifactValidationProvider, null,
        element("header", null, element(DiagnosticCopyAction)),
        element(Suspense, { fallback: element(DiagnosticsOverallPanel, { pending: 3 }) },
          element(DiagnosticsOverall, { observations, authentication: repository, deploymentConfigured: false })),
        element(AuthenticationDomain, { initial: repository }),
        element(ArtifactLibraryDomain, { initial: repository }),
        element(ControlPlaneDomain, { deployment: null, observedAt, freshness }),
        element(Suspense, { fallback: element(DiagnosticDomainFrame, { id: "adt-runtime", state: "pending" }) },
          element(RuntimeDomain, { initial: runtime.promise })),
        element(RunnerDomain, { initial: observations.runner }),
        element(KnowledgeIndexStatusPanel, { diagnostics: true }),
        element(FileStorageDiagnostics, { operator: false }),
        element(MaintenanceDuePanel, { initial: freshness }),
      )))));
  });

  assert.equal(view.root.findAllByType("button").filter(item => text(item) === "Copy all technical details").length, 1);
  for (const id of sections) {
    const panel = view.root.findAllByType("section").find(node => node.props.id === id);
    assert.ok(panel, id);
    const header = panel.findByType("header");
    assert.equal(header.findByType("h2").props.id, panel.props["aria-labelledby"]);
    assert.ok(header.findAll(node => node.props.role === "status").length);
    assert.ok(button(header, "Copy technical details"));
  }
  assert.equal(requests.length, 1);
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
  assert.equal(source(result, "object-storage", "storageReadiness").state, "not_queried");
  assert.equal(source(result, "codex-runner", "workspaces").state, "not_queried");
  const login = await copy("authentication-access");
  assert.deepEqual(login.sections, [reportSection(result, "authentication-access")]);
  assert.equal(login.sections[0].evidence[0].details.authorization, "authorized");
  assert.doesNotMatch(copied, /private-user|55644|234667/);

  await act(async () => runtime.resolve(unavailableRuntime));
  result = await copy();
  assert.equal(reportSection(result, "overall").status, "failed");
  assert.equal(source(result, "overall", "overall").details.domains.length, 5);
  assert.equal(source(result, "adt-runtime", "runtime").state, "unavailable");
  assert.equal(source(result, "adt-runtime", "runtime").failure.requestId, unavailableRuntime.diagnostic.requestId);

  await act(async () => { void button(view.root, "Validate artifacts").props.onClick(); });
  assert.equal(source(await copy(), "artifact-library", "validation").state, "pending");
  await act(async () => validation.resolve(Response.json({ validation: { state: "invalid", revision, validCount: 7, invalidCount: 1,
    errors: [{ path: "private/path.md", code: "invalid_metadata", message: "private exception" },
      { path: "secret.md", code: "arbitrary_bad_value", message: "secret" }],
  } })));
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
  await act(async () => { void button(object, "Check readiness").props.onClick(); });
  const storage = source(await copy("object-storage"), "object-storage", "storageReadiness");
  assert.equal(storage.details.metrics.files, 3);
  assert.equal(storage.details.pathStyle, true);
  assert.doesNotMatch(copied, /private|storage.local/);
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
