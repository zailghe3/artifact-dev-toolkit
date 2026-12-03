import assert from 'node:assert/strict';
import test from 'node:test';
import Module from 'node:module';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { installTsxHook } from './render-tsx.mjs';

const require = installTsxHook();
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let refreshRunner, refreshRuntime, refreshRepository;
const load = Module._load;
Module._load = function (name, ...args) {
  if (name === '@/app/(application)/diagnostics/actions') return {
    refreshRunnerObservation: () => refreshRunner(),
    refreshRuntimeObservation: () => refreshRuntime(),
    refreshRepositoryObservation: mode => refreshRepository(mode),
  };
  return load.call(this, name, ...args);
};
const { ArtifactLibraryDomain, AuthenticationDomain, DiagnosticsOverall, RunnerDomain, RuntimeDomain } = require('../components/DiagnosticsDomains.tsx');
const { DiagnosticsObservations } = require('../components/DiagnosticsObservations.tsx');
const { DiagnosticReportsProvider } = require('../components/DiagnosticCopyActions.tsx');
Module._load = load;

const time = '2026-11-26T12:00:00.000Z';
const later = '2026-11-26T12:01:00.000Z';
const control = (emergencyStopped, updatedAt = time) => ({
  emergencyStopped, updatedAt, hardRestart: { attempted: false, succeeded: false }, role: 'controller',
  executor: { healthy: true, generation: 'executor', activeExecutionId: null, activity: null, boundary: 'container' },
});
const unavailable = { state: 'unavailable' };
const available = value => ({ state: 'available', value });
const capabilities = { protocolVersion: 1, runnerVersion: 'a'.repeat(40), codexAvailable: true,
  deviceAuth: true, jobExecution: true, releaseMetadata: 'current', runnerRevision: 1, codexVersion: '1.2.3' };
const runner = value => ({
  connection: { state: 'connected', label: 'Connected', capabilities,
    compatibility: { protocol: 'compatible', runnerRevision: 'current', codexVersion: 'current' } },
  capabilities: available(capabilities), authentication: available({ connected: true }),
  control: value ? available(value) : unavailable,
  environments: available([{ environment: { key: 'fixture', name: 'Fixture', enabled: true, ready: true },
    workspace: { state: 'not-observed' }, sandbox: { state: 'not-observed' } }]),
  jobs: { state: 'not-observed' }, authEnvironment: { state: 'not-observed' },
});
const observe = (value, observedAt = time) => ({ observedAt, value });
const repository = {
  generatedAt: time, identity: { login: 'fixture', githubId: 42 },
  configuration: { backend: 'github', owner: 'fixture', repository: 'artifacts', branch: 'main', artifactRoot: 'artifacts',
    cacheBinding: 'configured', authSecrets: { GITHUB_APP_ID: 'configured', GITHUB_APP_CLIENT_ID: 'configured',
      GITHUB_APP_CLIENT_SECRET: 'configured', GITHUB_APP_PRIVATE_KEY: 'configured', SESSION_SECRET: 'configured' } },
  authorization: { repositoryMatches: true, liveState: 'authorized' }, installation: { state: 'detected' },
  permissions: { contentsRead: { effective: true, reason: 'granted' }, contentsWrite: { effective: true, reason: 'granted' } },
  repositoryRevision: { state: 'available', value: 'b'.repeat(40) }, cache: { state: 'fresh' }, validation: { state: 'not_run' },
};
const runtime = {
  configured: true, reachable: true, readinessAccepted: true, authenticationAccepted: true,
  protocolCompatible: true, capabilityAvailable: true, graphCapabilityAvailable: true, wrappingKeyMatches: true,
  adrianSecurityCapabilityAvailable: false, adrianSecurityTestCapabilityAvailable: false,
  runtimeRevision: 'c'.repeat(40), elapsedMs: 5,
};

const content = children => React.Children.toArray(children).map(child =>
  React.isValidElement(child) ? content(child.props.children) : String(child)).join('');

function button(node, name) {
  const match = node.findAllByType('button').find(item => (item.props['aria-label'] ?? content(item.props.children)) === name);
  assert.ok(match, `Missing button ${name}`);
  return match;
}
const section = (tree, heading) => tree.root.findByProps({ 'aria-labelledby': heading });
const runnerSection = tree => section(tree, 'codex-runner-heading');
const runtimeSection = tree => section(tree, 'adt-runtime-heading');
const overall = tree => section(tree, 'overall-heading');
const copiedSection = copies => copies.at(-1).sections[0];
const copiedEvidence = (copies, name) => copiedSection(copies).evidence.find(item => item.name === name);

async function click(node, name) {
  await act(async () => { button(node, name).props.onClick(); });
}
function expectControls(tree, stop, resume) {
  assert.equal(!button(runnerSection(tree), 'Emergency Stop Runner').props.disabled, stop);
  assert.equal(!button(runnerSection(tree), 'Resume Runner').props.disabled, resume);
}
function visibleText(node) {
  if (typeof node === 'string') return node;
  if (node.props['aria-hidden'] === 'true' || node.props.className === 'sr-only') return '';
  return node.children.map(visibleText).join('');
}
function matchingText(node, expected) {
  return node.findAll(item => typeof item.type === 'string' && (typeof expected === 'string'
    ? visibleText(item) === expected : expected.test(visibleText(item))));
}
function has(node, text) {
  assert.ok(matchingText(node, text).length, `Missing text ${text}`);
}
function lacks(node, text) {
  assert.equal(matchingText(node, text).length, 0, `Unexpected text ${text}`);
}

async function mount(t, initialControl, { repositoryResult = repository, runtimeResult = runtime } = {}) {
  const observations = {
    runner: Promise.resolve(observe(runner(initialControl))),
    runtime: Promise.resolve(observe(runtimeResult)),
    repository: Promise.resolve(observe(repositoryResult)),
  };
  const authentication = Promise.resolve(observe(repository));
  const props = { observations, authentication, deploymentConfigured: true };
  let tree;
  await act(async () => {
    tree = create(React.createElement(DiagnosticsObservations, null,
      React.createElement(DiagnosticReportsProvider, null,
        React.createElement(DiagnosticsOverall, props),
        React.createElement(AuthenticationDomain, { initial: authentication }),
        React.createElement(ArtifactLibraryDomain, { initial: observations.repository }),
        React.createElement(RuntimeDomain, { initial: observations.runtime }),
        React.createElement(RunnerDomain, { initial: observations.runner }),
      ),
    ));
  });
  t.after(() => act(() => tree.unmount()));
  return tree;
}

function mockFetch(t, handle) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body });
    return handle(url, init);
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

function clipboard(t) {
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const copies = [];
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => copies.push(JSON.parse(value)) } });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else delete navigator.clipboard;
  });
  return copies;
}

test('passive Runner refreshes reconcile external stop, resume, and a structured unavailable control observation', async t => {
  const calls = mockFetch(t, () => assert.fail('passive refresh should not call browser diagnostic or mutation endpoints'));
  const copies = clipboard(t);
  const tree = await mount(t, control(false));
  expectControls(tree, true, false);
  has(runnerSection(tree), 'Runner operational readinessReady');
  assert.deepEqual(calls, []);

  const pending = Promise.withResolvers();
  let passiveReads = 0;
  refreshRunner = () => { passiveReads++; return pending.promise; };
  await click(runnerSection(tree), 'Check Runner readiness');
  has(overall(tree), 'Waiting for required observations.');
  has(runtimeSection(tree), 'Management API readiness');
  has(section(tree, 'artifact-library-heading'), 'Catalogue health');
  assert.equal(passiveReads, 1);
  await act(async () => { pending.resolve(observe(runner(control(true, later)), later)); });
  expectControls(tree, false, true);
  has(runnerSection(tree), 'Needs attention');
  has(overall(tree), 'Codex Runner: Emergency-stop latch is active.');
  await click(runnerSection(tree), 'Copy technical details');
  assert.equal(copiedSection(copies).status, 'failed');
  assert.equal(copiedEvidence(copies, 'control').details.emergencyStopped, true);
  assert.equal(copiedEvidence(copies, 'control').observedAt, later);

  refreshRunner = async () => observe(runner(control(false, later)), later);
  await click(runnerSection(tree), 'Check Runner readiness');
  expectControls(tree, true, false);
  has(runnerSection(tree), 'Runner operational readinessReady');
  lacks(overall(tree), 'Codex Runner: Emergency-stop latch is active.');

  refreshRunner = async () => observe(runner(null), later);
  await click(runnerSection(tree), 'Check Runner readiness');
  expectControls(tree, false, false);
  has(runnerSection(tree), /^Last confirmed emergency stop was clear at .+This observation is historical\.$/);
  await click(runnerSection(tree), 'Copy technical details');
  assert.equal(copiedSection(copies).status, 'degraded');
  assert.equal(copiedEvidence(copies, 'control').state, 'stale');
  assert.equal(copiedEvidence(copies, 'control').details.emergencyStopped, false);
  assert.equal(copiedEvidence(copies, 'control').observedAt, later);
  assert.deepEqual(calls, []);
});

test('an initially unavailable observation becomes actionable after a later confirmation', async t => {
  const tree = await mount(t, null);
  expectControls(tree, false, false);
  refreshRunner = async () => observe(runner(control(true, later)), later);
  await click(runnerSection(tree), 'Check Runner readiness');
  expectControls(tree, false, true);

  refreshRunner = async () => { throw new Error('Runner observation failed'); };
  await click(runnerSection(tree), 'Check Runner readiness');
  expectControls(tree, false, false);
  has(runnerSection(tree), /^Last confirmed emergency stop was active at .+This observation is historical\.$/);
  has(runnerSection(tree), 'Check Runner readiness');
});

test('older passive and optional reads cannot replace a confirmed stop or resume', async t => {
  let confirmed = false;
  const original = globalThis.confirm;
  globalThis.confirm = () => confirmed;
  t.after(() => { globalThis.confirm = original; });
  const copies = clipboard(t);
  const pendingStop = Promise.withResolvers();
  const pendingResume = Promise.withResolvers();
  const pendingDetail = Promise.withResolvers();
  const pendingPassive = Promise.withResolvers();
  const calls = mockFetch(t, async (url, init) => {
    if (url.endsWith('/workspaces')) return Response.json({ workspaces: [] });
    if (url.endsWith('/jobs')) return Response.json({ capacity: { maxActive: 1, activeJobId: null }, jobs: [] });
    if (url.endsWith('/control') && !init.method) return pendingDetail.promise;
    if (url.endsWith('/control') && JSON.parse(init.body).action === 'emergency-stop') return pendingStop.promise;
    if (url.endsWith('/control') && JSON.parse(init.body).action === 'resume') return pendingResume.promise;
    assert.fail(`Unexpected request ${url}`);
  });
  const tree = await mount(t, control(false));
  await click(runnerSection(tree), 'Emergency Stop Runner');
  assert.equal(calls.length, 0, 'cancelling confirmation sends no mutation');
  await click(runnerSection(tree), 'Query operational details');
  refreshRunner = () => pendingPassive.promise;
  await click(runnerSection(tree), 'Check Runner readiness');

  confirmed = true;
  await click(runnerSection(tree), 'Emergency Stop Runner');
  assert.equal(button(runnerSection(tree), 'Stopping…').props.disabled, true);
  assert.equal(button(runnerSection(tree), 'Resume Runner').props.disabled, true);
  has(overall(tree), 'Waiting for required observations.');
  await act(async () => { pendingStop.resolve(Response.json(control(true, later))); });
  await act(async () => {
    pendingPassive.resolve(observe(runner(control(false)), later));
    pendingDetail.resolve(Response.json(control(false)));
  });
  expectControls(tree, false, true);
  has(overall(tree), 'Codex Runner: Emergency-stop latch is active.');
  await click(runnerSection(tree), 'Copy technical details');
  assert.equal(copiedEvidence(copies, 'control').details.emergencyStopped, true);
  assert.equal(copiedEvidence(copies, 'control').details.executorHealthy, undefined, 'pre-restart executor cannot be confirmed by a stop response');

  const duringResume = Promise.withResolvers();
  refreshRunner = () => duringResume.promise;
  await click(runnerSection(tree), 'Resume Runner');
  await click(runnerSection(tree), 'Check Runner readiness');
  await act(async () => { pendingResume.resolve(Response.json(control(false, later))); });
  await act(async () => { duringResume.resolve(observe(runner(control(true)), later)); });
  expectControls(tree, true, false);

  refreshRunner = async () => observe(runner(control(true, later)), later);
  await click(runnerSection(tree), 'Check Runner readiness');
  expectControls(tree, false, true);
  assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => JSON.parse(call.body).action), ['emergency-stop', 'resume']);
});

test('failed mutations remain uncertain through failed rechecks and optional control can reconcile despite a workspace failure', async t => {
  let detail = new Response(null, { status: 503 });
  const requestId = '8f405bc6-a1e4-46f8-bef1-51418ea45535';
  const calls = mockFetch(t, async (url, init) => {
    if (url.endsWith('/workspaces')) return new Response(null, { status: 503 });
    if (init?.method === 'POST') return Response.json({ error: 'unsafe_resume', runnerEvidence: {
      failureCause: 'executor_request_timeout', incidentId: requestId, opaque: 'private-control-data',
    } }, { status: 409 });
    if (url.endsWith('/control')) return detail.clone();
    assert.fail(`Unexpected request ${url}`);
  });
  const tree = await mount(t, control(true));
  await click(runnerSection(tree), 'Resume Runner');
  expectControls(tree, false, false);
  has(runnerSection(tree), /executor request timeout.*The result is unconfirmed.*Reference/i);
  has(runnerSection(tree), new RegExp(requestId));
  lacks(runnerSection(tree), /private-control-data/);
  await click(runnerSection(tree), 'Query operational details');
  expectControls(tree, false, false);
  has(runnerSection(tree), /executor request timeout.*The result is unconfirmed/i);
  detail = Response.json(control(false, later));
  await click(runnerSection(tree), 'Query operational details');
  expectControls(tree, true, false);
  has(runnerSection(tree), 'Runner operational readinessReady');
  has(runnerSection(tree), 'ADT returned an unreadable error response (HTTP 503).');
  assert.equal(calls.filter(call => call.method === 'POST').length, 1);
});

test('an inconsistent control receipt requires a fresh observation before enabling another action', async t => {
  const calls = mockFetch(t, async () => Response.json(control(true, later)));
  const tree = await mount(t, control(true));
  await click(runnerSection(tree), 'Resume Runner');
  expectControls(tree, false, false);
  has(runnerSection(tree), /unexpected format.*The result is unconfirmed/);
  assert.equal(calls.length, 1);
});

test('SQLite recovery keeps a mismatched receipt unconfirmed and gates further writes', async t => {
  const previousConfirm = globalThis.confirm;
  globalThis.confirm = () => true;
  t.after(() => { globalThis.confirm = previousConfirm; });
  const backupId = 'b-20260909T010203Z-abcdef123456';
  const calls = mockFetch(t, async (url, init) => {
    assert.ok(url.endsWith('/sqlite-storage'));
    if (init?.method === 'POST') {
      assert.deepEqual(JSON.parse(init.body), { action: 'restore', backupId });
      return Response.json({ backupId: 'b-20260909T010203Z-fedcba654321', rollbackOccurred: false });
    }
    return Response.json({
      status: { separateSqliteHomeConfigured: true, sqliteFilesystemClass: 'local', sqliteHomeReadable: true,
        sqliteHomeWritable: true, codexHomeFilesystemClass: 'network', backupDirectoryAvailable: true,
        backupDirectoryWritable: true, retainedBackupCount: 1, retention: 14, operation: 'idle' },
      backups: [{ backupId, createdAt: time, runnerVersion: 'a'.repeat(40), codexVersion: '1.2.3',
        databases: [{ filename: 'state.sqlite', size: 42, sha256: 'b'.repeat(64) }] }],
    });
  });
  const tree = await mount(t, control(true));
  await click(runnerSection(tree), 'Query storage & recovery');
  await click(runnerSection(tree), 'Restore backup');
  has(runnerSection(tree), /unexpected format.*The result is unconfirmed/);
  lacks(runnerSection(tree), /Restore completed/);
  assert.equal(button(runnerSection(tree), 'Restore backup').props.disabled, true);
  assert.deepEqual(calls.map(call => call.method), ['GET', 'POST']);
});

test('an older passive completion cannot replace a newer optional control observation', async t => {
  const earlier = Promise.withResolvers();
  refreshRunner = () => earlier.promise;
  mockFetch(t, async url => url.endsWith('/control') ? Response.json(control(true, later)) : Response.json({ workspaces: [] }));
  const tree = await mount(t, control(false));
  await click(runnerSection(tree), 'Check Runner readiness');
  await click(runnerSection(tree), 'Query operational details');
  await act(async () => { earlier.resolve(observe(runner(control(false)), later)); });
  expectControls(tree, false, true);
});

test('failed Runtime readiness refreshes keep historical evidence with its original timestamp', async t => {
  mockFetch(t, () => assert.fail('no automatic active diagnostics'));
  const copies = clipboard(t);
  const tree = await mount(t, control(false));
  refreshRuntime = async () => observe(null, later);
  await click(runtimeSection(tree), 'Check Runtime readiness');
  has(runtimeSection(tree), 'Historical evidence');
  has(runtimeSection(tree), 'Infrastructure readiness details');
  await click(runtimeSection(tree), 'Copy technical details');
  assert.equal(copiedSection(copies).status, 'stale');
  assert.equal(copiedEvidence(copies, 'runtime').state, 'stale');
  assert.equal(copiedEvidence(copies, 'runtime').observedAt, time);
  assert.equal(copiedEvidence(copies, 'runtime').attemptedAt, later);
  assert.equal(copiedEvidence(copies, 'runtime').details.runtimeRevision, runtime.runtimeRevision);
});

test('the independently confirmed authorization remains available when the initial catalogue fails', async t => {
  const tree = await mount(t, control(false), { repositoryResult: null });
  has(section(tree, 'authentication-access-heading'), 'Healthy');
  has(section(tree, 'artifact-library-heading'), 'Needs attention');
  has(overall(tree), 'Artifact Library: Artifact Library diagnostics is unavailable.');
  lacks(overall(tree), 'Authentication & access: Authentication diagnostics is unavailable.');
});

test('a Runtime retry replaces infrastructure and execution-path evidence together', async t => {
  const calls = mockFetch(t, () => assert.fail('Runtime readiness uses one scoped server observation'));
  const copies = clipboard(t);
  const probe = { requestId: 'd'.repeat(32), stage: 'complete', result: 'ok', authenticated: true,
    protocolCompatible: true, noncePersisted: true, accepted: true, dispatched: true, elapsedMs: 5 };
  const dependencies = Object.fromEntries(['postgres', 'checkpoints', 'workflow', 'broker'].map(key => [key, { status: 'available' }]));
  const diagnostic = { schema: 'adt.runtime-management.v1', management: probe, workflowHistory: probe, dependencies };
  const tree = await mount(t, control(false), {
    runtimeResult: { ...runtime, executionPath: { state: 'observed', diagnostic, observedAt: time } },
  });
  has(runtimeSection(tree), 'Verified');
  const issued = Promise.withResolvers();
  let count = 0;
  refreshRuntime = () => { count++; return issued.promise; };
  await click(runtimeSection(tree), 'Check Runtime readiness');
  await click(runtimeSection(tree), 'Check Runtime readiness');
  assert.equal(count, 1);
  has(overall(tree), 'Waiting for required observations.');
  await click(runtimeSection(tree), 'Copy technical details');
  assert.equal(copiedEvidence(copies, 'runtime').state, 'pending');
  assert.equal(copiedEvidence(copies, 'runtime').observedAt, time);
  await act(async () => issued.resolve(observe({
    ...runtime, runtimeRevision: 'd'.repeat(40), executionPath: { state: 'authorization_required', observedAt: later },
  }, later)));
  lacks(runtimeSection(tree), 'Verified');
  has(runtimeSection(tree), 'Repository authorization required');
  await click(runtimeSection(tree), 'Copy technical details');
  assert.equal(copiedEvidence(copies, 'runtime').details.runtimeRevision, 'd'.repeat(40));
  assert.equal(copiedEvidence(copies, 'executionPath').details.workflowStorageReadiness, 'not_verified');
  assert.equal(copiedEvidence(copies, 'executionPath').details.diagnostic, undefined);
  assert.equal(copiedEvidence(copies, 'executionPath').details.state, 'authorization_required');
  assert.equal(calls.length, 0);
});

test('a failed catalogue refresh disables validation and retains historical evidence for copying', async t => {
  const copies = clipboard(t);
  const tree = await mount(t, control(false));
  const library = section(tree, 'artifact-library-heading');
  has(library, 'Validate artifacts');
  refreshRepository = async () => observe(null, later);
  await click(library, 'Refresh repository observation');
  const current = section(tree, 'artifact-library-heading');
  has(current, 'Historical evidence');
  assert.equal(button(current, 'Validate artifacts').props.disabled, true);
  await click(current, 'Copy technical details');
  assert.equal(copiedEvidence(copies, 'catalogue').state, 'stale');
  assert.equal(copiedEvidence(copies, 'catalogue').observedAt, time);
  assert.equal(copiedEvidence(copies, 'catalogue').attemptedAt, later);
});

for (const outcome of ['completed', 'failed', 'deferred']) {
  test(`the catalogue status check reconciles a concurrent refresh that ${outcome}`, async t => {
    const copies = clipboard(t);
    const revision = repository.repositoryRevision.value;
    const prior = { configured: true, state: 'stale', revision: 'a'.repeat(40), refreshedAt: time, integrity: 'verified' };
    const tree = await mount(t, control(false), { repositoryResult: { ...repository, cache: { ...prior, refresh: 'in_progress' } } });
    const library = () => section(tree, 'artifact-library-heading');
    has(library(), 'Refresh result pending');
    has(library(), /Last observed catalogue/);
    has(overall(tree), 'Refresh result pending');
    await click(library(), 'Copy technical details');
    assert.equal(copiedSection(copies).status, 'pending');
    assert.equal(copiedEvidence(copies, 'catalogue').state, 'pending');
    assert.equal(copiedEvidence(copies, 'catalogue').details.cacheRevision, prior.revision);

    const request = Promise.withResolvers();
    const modes = [];
    refreshRepository = mode => { modes.push(mode); return request.promise; };
    await click(library(), 'Check refresh status');
    assert.equal(button(library(), 'Check refresh status').props.disabled, true);
    has(overall(tree), 'Waiting for required observations.');
    const cache = { ...prior, refresh: outcome, ...(outcome === 'completed' && { state: 'fresh', revision, refreshedAt: later }) };
    await act(async () => request.resolve(observe({ ...repository, generatedAt: later, cache }, later)));
    assert.deepEqual(modes, ['observe']);
    lacks(overall(tree), 'Refresh result pending');
    lacks(library(), 'Check refresh status');
    await click(library(), 'Copy technical details');
    assert.equal(copiedSection(copies).status, outcome === 'completed' ? 'healthy' : 'degraded');
    assert.equal(copiedEvidence(copies, 'catalogue').details.cacheRefresh, outcome);
    assert.equal(copiedEvidence(copies, 'catalogue').observedAt, later);
  });
}
