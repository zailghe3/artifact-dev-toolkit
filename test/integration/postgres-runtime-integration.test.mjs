import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer as createTcpServer } from 'node:net';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtemp, chmod, copyFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { initializeRuntimeDatabase, runtimePostgresPool } from '../../adt-runtime/dist/postgres.js';
import { PostgresWorkflowDatabase } from '../../adt-runtime/dist/workflow-database.js';
import { workflowLeases, WorkflowLeaseLost } from '../../adt-runtime/dist/workflow-leases.js';
import { D1ProviderCredentialVault } from '../../lib/provider-credential-vault.ts';
import { resolveApiKeySnapshotCredential } from '../../lib/git-workflow-provider-connection-store.ts';
import { D1WorkflowRunStorage } from '../../lib/workflow-d1-storage.ts';
import { D1WorkflowApprovalStore } from '../../lib/workflow-approvals.ts';
import { D1LangGraphCheckpointStore } from '../../lib/langgraph-checkpoints.ts';
import { createRuntimeServer } from '../../adt-runtime/dist/server.js';
import { signature } from '../../adt-runtime/dist/protocol.js';
import { operationalSettings, recordManagementNonce } from '../../adt-runtime/dist/operational-settings.js';
import { OPERATIONAL_SETTINGS_BYTES, OPERATIONAL_SETTINGS_PATH } from '../../adt-runtime/dist/operational-settings-contract.js';
import { RemoteOpenAIAgentsRuntime, requestRuntimeOperationalSettings, runtimeRequestId, signedHeaders } from '../../lib/adt-runtime-client.ts';
import { diagnoseRuntimeManagement, runtimeControl, WORKFLOW_HISTORY_LIMIT } from '../../lib/runtime-service-client.ts';
import { RepositoryBrokerError } from '../../adt-runtime/src/runtime-control-contract.ts';
import { AdtDataTools } from '../../lib/adt-data-tools.ts';
import { nativeFixture } from '../support/native-adt-fixture.mjs';
import { run as workflowRun } from '../support/advisor-fixtures.mjs';
import { installTsxHook } from '../render-tsx.mjs';
import { workflowRunActivity } from "../../lib/workflow-run-activity.ts";
import { executeJournaledWorkflowAgent } from "../../lib/workflow-agent-execution.ts";
import { assertRunSkills } from "../../lib/skill-admission.ts";
import { workflowDefinitionSchema, agentDefinitionSchema, compileWorkflowV2ExecutionPlan, validateAgentConnectionOptions } from '../../lib/workflow-definitions.ts';
import { codexRunnerDescriptor } from '../../lib/workflow-connections.ts';
import { conversationRunKey } from '../../adt-runtime/src/conversation-contract.ts';

const connectionString = process.env.ADT_TEST_POSTGRES_URL;

let workerRouteContext;
function loadSettingsRoutes(getRepositoryAccess, getEnvironment) {
  workerRouteContext = { getRepositoryAccess, getEnvironment };
  const require = installTsxHook();
  const Module = require('node:module');
  const originalLoad = Module._load;
  Module._load = function(name, parent, isMain) {
    if (name === '@/lib/auth') return { requireApiRepositoryAccess: request => workerRouteContext.getRepositoryAccess(request) };
    if (name === '@opennextjs/cloudflare') return { getCloudflareContext: () => ({ env: workerRouteContext.getEnvironment() }) };
    return originalLoad.call(this, name, parent, isMain);
  };
  try {
    return {
      'codex.list': require('../app/api/workflow-codex-environments/route.ts').GET,
      'runs.detail': require('../app/api/workflow-runs/[runId]/route.ts').GET,
    };
  } finally {
    Module._load = originalLoad;
  }
}

async function verifyProductionStartup(t, keyPath, pool) {
  let brokerUp = true;
  let runnerReply, job, jobId;
  let starts = 0, lookups = 0, polls = 0, proxyRequests = 0;
  const handleJson = (response, value, status = 200) => response.writeHead(status, { 'content-type': 'application/json' })
    .end(JSON.stringify(value));
  const runner = createHttpServer(async (request, response) => {
    if (request.url === '/api/runtime-repository-credential') {
      request.resume();
      const value = brokerUp
        ? { ok: true, result: { token: 'fixture-github-token', expiresAt: '2027-01-01', permissions: { contents: 'read' } } }
        : { ok: false, code: 'github_broker_unavailable' };
      return response.writeHead(brokerUp ? 200 : 503, { 'content-type': 'application/json' })
        .end(JSON.stringify({ protocolVersion: 'adt-runtime-v1', ...value }));
    }
    if (request.url.startsWith('http://')) {
      proxyRequests++;
      return handleJson(response, { error: 'proxy_must_not_receive_runner_requests' }, 500);
    }
    assert.equal(request.headers.host, 'codex-runner-controller:8789');
    assert.equal(request.headers['cf-access-client-id'], undefined);
    assert.equal(request.headers['cf-access-client-secret'], undefined);
    assert.match(request.headers['x-adt-request-id'], /^adt-[a-f0-9-]{36}$/);
    if (request.headers['x-codex-runner-secret'] !== 'fixture-runner-secret') return handleJson(response, { error: 'unauthorized' }, 401);
    if (runnerReply && request.url === (runnerReply.path ?? '/v1/capabilities')) {
      return response.writeHead(runnerReply.status, { 'content-type': 'application/json', ...runnerReply.headers })
        .end(JSON.stringify(runnerReply.body));
    }
    if (request.url === '/v1/jobs' && request.method === 'POST') {
      starts++;
      let raw = '';
      for await (const chunk of request) raw += chunk;
      job = JSON.parse(raw);
      jobId = createHash('sha256').update(job.idempotencyKey).digest('hex').slice(0, 48);
      // Commit admission before losing the receipt to exercise exact digest reconciliation.
      response.destroy();
      return;
    }
    if (request.url.startsWith('/v1/jobs/by-idempotency/')) {
      lookups++;
      assert.equal(request.url.split('/').at(-1), createHash('sha256').update(job.idempotencyKey).digest('hex'));
      return handleJson(response, { jobId, state: 'running' });
    }
    if (request.url === `/v1/jobs/${jobId}`) {
      polls++;
      return handleJson(response, { jobId, state: 'completed', outputText: 'Completed through Swarm transport.' });
    }
    const value = request.url === '/v1/capabilities'
      ? { protocolVersion: 1, runnerVersion: 'a'.repeat(40), runnerRevision: 19, codexVersion: '0.159.3',
          codexAvailable: true, deviceAuth: true, jobExecution: true }
      : request.url === '/v1/auth/status' ? { connected: true, authMode: 'chatgpt' }
      : request.url === '/v1/control/status' ? { emergencyStopped: false, updatedAt: new Date().toISOString(),
        hardRestart: { attempted: false, succeeded: false }, role: 'controller',
        executor: { healthy: true, generation: 'fixture-executor', activeExecutionId: null, activity: null, boundary: 'container' } }
      : undefined;
    return handleJson(response, value ?? { error: 'not_found' }, value ? 200 : 404);
  }).listen(8789, '127.0.0.1');
  await once(runner, 'listening');
  t.after(() => runner.close());
  const reservation = createTcpServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const db = new URL(connectionString);
  const authSecret = 'postgres-production-startup-test'.repeat(2);
  const resolver = join(dirname(keyPath), 'runner-dns.cjs');
  const secret = join(dirname(keyPath), 'runner-secret');
  await writeFile(secret, 'fixture-runner-secret\n', { mode: 0o600 });
  await writeFile(resolver, `
    const dns = require("node:dns");
    const lookup = dns.lookup;
    dns.lookup = (name, ...args) => lookup(name === "codex-runner-controller" ? "127.0.0.1" : name, ...args);
  `);
  const child = spawn(process.execPath, [new URL('../../adt-runtime/dist/server.js', import.meta.url).pathname], { env: {
    NODE_ENV: 'production', NODE_OPTIONS: `--require=${resolver}`, NODE_USE_ENV_PROXY: '1',
    HTTP_PROXY: 'http://127.0.0.1:8789', NO_PROXY: '127.0.0.1',
    ADT_RUNTIME_HOST: '127.0.0.1', ADT_RUNTIME_PORT: String(port), ADT_RUNTIME_AUTH_SECRET: authSecret,
    ADT_RUNTIME_REVISION: 'fixture-runtime-build-revision',
    ADT_RUNTIME_DB_HOST: db.hostname, ADT_RUNTIME_DB_PORT: db.port, ADT_RUNTIME_DB_NAME: db.pathname.slice(1),
    ADT_RUNTIME_DB_USER: decodeURIComponent(db.username), ADT_RUNTIME_DB_PASSWORD: decodeURIComponent(db.password),
    ADT_RUNTIME_ROOT_KEY_FILE: keyPath,
    ADT_RUNTIME_WORKER_URL: `http://127.0.0.1:${runner.address().port}`,
    CODEX_RUNNER_TRANSPORT: 'swarm-internal', CODEX_RUNNER_BASE_URL: 'http://codex-runner-controller:8789',
    CODEX_RUNNER_SHARED_SECRET_FILE: secret,
  } });
  const closed = once(child, 'close');
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let diagnostic = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-131_072); });
  const target = `http://127.0.0.1:${port}`;
  let proxyMode = 'forward';
  const proxy = createHttpServer((request, response) => {
    if (!request.url.startsWith('/runtime/')) return response.writeHead(404).end();
    const path = request.url.slice('/runtime'.length);
    if (proxyMode === 'settings-not-routed' && path === OPERATIONAL_SETTINGS_PATH) {
      request.resume();
      return response.writeHead(404).end();
    }
    if (proxyMode === 'html' && request.method === 'POST') {
      request.resume();
      setTimeout(() => response.writeHead(502, { 'content-type': 'text/html' }).end('<html>private upstream prompt</html>'), 30);
      return;
    }
    const headers = { ...request.headers };
    if (proxyMode === 'strip-signature' && request.method === 'POST') delete headers['x-adt-signature'];
    if (proxyMode === 'unsupported-protocol' && request.method === 'POST') {
      headers['x-adt-protocol'] = 'adt-runtime-v2';
      headers['x-adt-signature'] = signature(authSecret, request.method, path,
        headers['x-adt-timestamp'], headers['x-adt-nonce'], headers['x-adt-content-sha256'], headers['x-adt-protocol']);
    }
    const upstream = httpRequest(new URL(path, target), { headers, method: request.method }, forwarded => {
      response.writeHead(forwarded.statusCode, forwarded.headers);
      forwarded.pipe(response);
    });
    upstream.on('error', () => response.writeHead(502).end());
    request.pipe(upstream);
  }).listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());
  const baseUrl = `http://127.0.0.1:${proxy.address().port}/runtime`;
  const config = { baseUrl, authSecret };
  const scope = { repositoryId: 123, installationId: 12, owner: 'fixture', repository: 'artifacts', branch: 'main', root: 'artifacts' };
  const list = { operation: 'runs.list', repositoryId: scope.repositoryId, limit: 1 };
  const readiness = () => new RemoteOpenAIAgentsRuntime(config).diagnose();
  let admitted = true;
  const environment = { ADT_RUNTIME_BASE_URL: baseUrl, ADT_RUNTIME_AUTH_SECRET: authSecret };
  const routes = loadSettingsRoutes(() => admitted ? { access: scope } : Response.json({}, { status: 401 }), () => environment);
  const getSettings = operation => routes[operation](new Request('https://adt.example/api/workflow-codex-environments?repositoryId=7'));
  const workerEvents = [];
  const info = console.info;
  const workerLog = t.mock.method(console, 'info', entry => {
    if (typeof entry === 'string' && entry.includes('worker_runtime_operational_settings_request')) workerEvents.push(JSON.parse(entry));
    else info(entry);
  });
  const runtimeLog = event => diagnostic.split('\n').slice(0, -1).filter(line => line.includes(`"event":"${event}"`));
  const settingsLog = () => runtimeLog('runtime_operational_settings_request');
  const findRuntimeEvent = (event, matches) => runtimeLog(event).map(line => JSON.parse(line)).find(matches);
  const waitForRuntimeEvent = async (event, matches) => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const record = findRuntimeEvent(event, matches);
      if (record) return record;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail(`Expected a correlated ${event} log record`);
  };
  const assertCorrelated = async (worker, runtimeStatus) => {
    assert.match(worker.requestId, /^[\w-]{32}$/);
    assert.ok(worker.elapsedMs >= 0);
    const event = 'runtime_operational_settings_request';
    const matches = record => record.requestId === worker.requestId;
    if (runtimeStatus === undefined) assert.equal(findRuntimeEvent(event, matches), undefined);
    else {
      const runtime = await waitForRuntimeEvent(event, matches);
      assert.equal(runtime.httpStatus, runtimeStatus);
      assert.equal(runtime.stage, worker.stage);
      assert.equal(runtime.classification, worker.classification);
      if (runtime.operation) assert.equal(runtime.operation, worker.operation);
    }
  };
  const assertSettingsFailure = async (operation, code, stage, status, runtimeStatus) => {
    const response = await getSettings(operation);
    assert.equal(response.status, status);
    const body = await response.json();
    const expectedCause = ({response_validation:'response_json_invalid',nonce:'postgres_permission_denied',storage:'postgres_permission_denied'})[stage];
    const expectedKeys = expectedCause ? ['code', 'error', 'executionDiagnostic', 'requestId'] : ['code', 'error', 'requestId'];
    assert.deepEqual(Object.keys(body).sort(), expectedKeys);
    if (expectedCause) assert.equal(body.executionDiagnostic?.cause, expectedCause);
    assert.equal(body.code, code);
    const worker = workerEvents.at(-1);
    assert.equal(worker.requestId, body.requestId);
    assert.equal(worker.operation, operation);
    assert.equal(worker.classification, code);
    assert.equal(worker.stage, stage);
    await assertCorrelated(worker, runtimeStatus);
  };
  try {
    let ready = false;
    for (let attempt = 0; attempt < 160 && child.exitCode === null; attempt++) {
      ready = await fetch(`${baseUrl}/healthz`, { signal: AbortSignal.timeout(500) }).then(response => response.ok, () => false);
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.equal(ready, true, diagnostic);
    const reported = await readiness();
    assert.equal(reported.readinessAccepted, true);
    const startup = diagnostic.split('\n').map(line => {
      try { return JSON.parse(line); } catch { return null; }
    }).find(record => record?.event === 'runtime_started');
    const release = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../../adt-runtime/release.json', import.meta.url), 'utf8'));
    assert.equal(startup.runtimeRevision, 'fixture-runtime-build-revision');
    assert.equal(startup.runtimeReleaseRevision, release.releaseRevision);
    assert.equal(startup.protocolVersion, `adt-runtime-v${release.protocolVersion}`);
    assert.equal(startup.port, port);
    const vault = (method, ...args) => runtimeControl(config, {
      operation: 'vault', repositoryId: scope.repositoryId, method, arguments: args,
    });
    await assert.rejects(vault('hasCredential', 'private-invalid-vault-id'), error =>
      error.code === 'vault_secret_id_invalid' && error.observation.httpStatus === 400 &&
      error.observation.result === 'operation_rejected' && error.observation.dispatched &&
      /^[\w-]{32}$/.test(error.observation.requestId));
    const secret = await vault('create', 'private-vault-value');
    try {
      assert.equal(await vault('hasCredential', secret), true);
      await pool.query('UPDATE provider_credential_vault SET encrypted_credential=$1 WHERE secret_id=$2',
        ['private-corrupt-ciphertext', secret]);
      await assert.rejects(vault('hasCredential', secret), error =>
        error.code === 'vault_decryption_failed' && error.observation.httpStatus === 503);
    } finally {
      await vault('delete', secret);
    }

    for (const [connectionType, configuration, code] of [
      ['openai-responses', { unexpected: true }, 'provider_configuration_invalid'],
      ['ollama-chat', { baseUrl: 'private-invalid-endpoint', authMode: 'none' }, 'ollama_configuration_invalid'],
    ]) {
      await assert.rejects(runtimeControl(config, { operation: 'provider', repositoryId: scope.repositoryId,
        request: { action: 'models', connectionType, configuration, credentials: { source: 'input' } },
      }), error => error.code === code && error.observation.httpStatus === 422 && error.observation.result === 'operation_rejected');
    }

    assert.deepEqual(await runtimeControl(config, list), []);
    admitted = false;
    assert.equal((await getSettings('codex.list')).status, 401);
    assert.equal(workerEvents.length, 0);
    admitted = true;
    const readEmptySettings = async () => {
      for (const [operation, expected] of [
        ['codex.list', { environments: [] }],
      ]) {
        const response = await getSettings(operation);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), expected);
        const worker = workerEvents.at(-1);
        assert.equal(worker.operation, operation);
        assert.equal(worker.stage, 'complete');
        assert.equal(worker.classification, 'ok');
        await assertCorrelated(worker, 200);
      }
    };
    await readEmptySettings();
    environment.ADT_RUNTIME_BASE_URL = `${baseUrl}///`;
    assert.deepEqual(await runtimeControl({ ...config, baseUrl: environment.ADT_RUNTIME_BASE_URL }, list), []);
    await readEmptySettings();
    environment.ADT_RUNTIME_BASE_URL = baseUrl;
    const good = await diagnoseRuntimeManagement(config, scope);
    assert.equal(good.management.result, 'ok');
    assert.equal(good.management.dispatched, true);
    assert.equal(good.workflowHistory.result, 'ok');
    assert.notEqual(good.management.requestId, good.workflowHistory.requestId);
    assert.equal(good.dependencies.postgres.status, 'available');
    assert.equal(good.dependencies.checkpoints.status, 'available');
    assert.equal(good.dependencies.workflow.status, 'available');
    assert.equal(good.dependencies.broker.status, 'available');
    assert.doesNotMatch(JSON.stringify(good), /fixture-github-token/);
    brokerUp = false;
    const optionalFailure = await diagnoseRuntimeManagement(config, scope);
    assert.equal(optionalFailure.management.result, 'ok');
    assert.equal(optionalFailure.dependencies.workflow.status, 'available');
    assert.equal(optionalFailure.dependencies.broker.status, 'unavailable');

    const runnerCaps = await runtimeControl(config, { operation: 'runner', repositoryId: scope.repositoryId, method: 'capabilities', arguments: [] });
    const runnerAuth = await runtimeControl(config, { operation: 'runner', repositoryId: scope.repositoryId, method: 'authStatus', arguments: [] });
    assert.equal(runnerCaps.result.codexAvailable, true);
    assert.equal(runnerAuth.result.connected, true);
    const control = { operation: 'runner', repositoryId: scope.repositoryId, method: 'controlStatus', arguments: [] };
    const runnerControl = await runtimeControl(config, control);
    assert.equal(runnerControl.result.emergencyStopped, false);
    assert.equal(runnerControl.result.executor.healthy, true);
    for (const [status, body, headers, code, managementStatus] of [
      [401, { error: 'unauthorized' }, {}, 'runner_unauthorized', 502],
      [403, {}, {}, 'runner_unauthorized', 502],
      [503, {}, {}, 'runner_unavailable', 503],
      [200, {}, {}, 'invalid_response', 502],
      [200, { protocolVersion: 2, runnerVersion: 'a'.repeat(40), codexAvailable: false, deviceAuth: false, jobExecution: true },
        {}, 'runner_update_required', 409],
    ]) {
      runnerReply = { status, body, headers };
      await assert.rejects(runtimeControl(config, { operation: 'runner.release' }), error =>
        error.code === code && error.observation.httpStatus === managementStatus &&
        error.observation.result === 'operation_rejected');
    }
    runnerReply = { path: '/v1/environments', status: 503, body: {
      error: 'repository_manager_unavailable', origin: 'repository_manager',
      failureCause: 'repository_manager_timeout', private: 'synthetic-private-manager-response',
    } };
    const repositoryFailure = await runtimeControl(config, {
      operation: 'runner', repositoryId: scope.repositoryId, method: 'environments', arguments: [],
    });
    assert.deepEqual(repositoryFailure, { ok: false, failure: { category: 'runner_unavailable',
      runnerCode: 'repository_manager_unavailable', details: { origin: 'repository_manager', failureCause: 'repository_manager_timeout' } } });
    const downstream = await waitForRuntimeEvent('runtime_runner_operation', event => event.reason === 'repository_manager_timeout');
    assert.equal(downstream.transport, 'swarm-internal');
    assert.equal(downstream.outcome, 'runner_unavailable');
    assert.match(downstream.clientRequestId, /^adt-[a-f0-9-]{36}$/);
    const management = await waitForRuntimeEvent('runtime_management_request', event => event.requestId === downstream.requestId);
    assert.equal(management.httpStatus, 200);
    assert.doesNotMatch(runtimeLog('runtime_runner_operation').join('\n'), /synthetic-private-manager-response|fixture-runner-secret|codex-runner-controller:/);
    runnerReply = undefined;
    const advisorScope = { ...scope, repositoryId: 889 };
    const newTurn = id => ({ conversationId: crypto.randomUUID(), turnId: crypto.randomUUID(), after: null,
      target: { kind: 'workflow', id }, message: 'private-runner-integration-message', exactTurnIds: [] });
    const prepare = submission => runtimeControl(config, { operation: 'conversations.prepare', repositoryId: advisorScope.repositoryId,
      scope: advisorScope, submission, advisorShortcut: true });
    const connection = codexRunnerDescriptor(true);
    const agent = validateAgentConnectionOptions(agentDefinitionSchema.parse({
      schemaVersion: 2, id: 'execute', name: 'Execute', description: '', status: 'draft',
      connectionKey: 'codex-primary', prompt: { source: 'custom', text: 'private-runner-integration-prompt' },
      adapterOptions: { environmentKey: 'example' },
    }), connection);
    const launchAdvisor = (submission, executionPolicy) => {
      const workflow = { schemaVersion: 2, id: submission.target.id, name: 'Review', description: '', status: 'draft',
        executionPolicy, nodes: [{ id: 'execute', blockType: 'agent', blockVersion: 1, config: { agentId: agent.id } }],
        edges: [], limits: { maxStepExecutions: 1 } };
      const run = workflowRun({ workflow, executionPlan: compileWorkflowV2ExecutionPlan(workflow, [agent]), agents: [agent],
        connections: [connection], repositoryContext: advisorScope, initialInput: submission.message,
        clientIdempotencyKey: conversationRunKey(submission) });
      return runtimeControl(config, { operation: 'runs.launch', repositoryId: advisorScope.repositoryId,
        snapshot: run, conversation: submission, initiatorId: 9, advisorShortcut: true });
    };
    const original = newTurn('advisor'), replacement = newTurn('analysis');
    assert.equal(await prepare(original), null);
    await assert.rejects(prepare(replacement), { code: 'advisor_selection_changed' });
    const launched = await launchAdvisor(original, 'standard');
    assert.equal(launched.conversationId, original.conversationId);
    const runState = () => runtimeControl(config, { operation: 'runs.detail', repositoryId: advisorScope.repositoryId, runId: launched.runId });
    for (let i = 0; i < 80; i++) {
      if (['succeeded', 'failed'].includes((await runState()).run.status)) break;
      await new Promise(resolve => setTimeout(resolve, 125));
    }
    const completed = await runState();
    assert.equal(completed.run.status, 'succeeded', JSON.stringify(completed.run.status));
    assert.equal(completed.attempts[0].outputText, 'Completed through Swarm transport.');
    assert.equal(starts, 1);
    assert.equal(lookups, 1);
    assert.ok(polls >= 1);
    assert.equal(proxyRequests, 0);
    const save = settings => requestRuntimeOperationalSettings(config, { operation: 'advisor.save',
      repositoryId: advisorScope.repositoryId, ...settings });
    await save({ revision: 0, settings: { workflowId: 'analysis', override: { connectionKey: 'legacy', model: 'legacy-model' } } });
    assert.equal((await prepare(original)).replay, true);
    await assert.rejects(prepare(newTurn('advisor')), { code: 'advisor_selection_changed' });
    assert.equal(await prepare(replacement), null);
    await assert.rejects(launchAdvisor(replacement), { code: 'workflow_policy_commissioning_required' });
    const next = await launchAdvisor(replacement, 'standard');
    assert.equal(next.conversationId, replacement.conversationId);
    const advisorList = { operation: 'conversations.list', repositoryId: advisorScope.repositoryId, scope: advisorScope, actorId: 9, query: '' };
    const currentHistory = await runtimeControl(config, { ...advisorList, target: replacement.target });
    assert.deepEqual(currentHistory.items.map(item => item.target.id), ['analysis']);
    const history = await runtimeControl(config, advisorList);
    assert.deepEqual(history.items.map(item => item.target.id).sort(), ['advisor', 'analysis']);
    assert.equal((await runState()).run.workflowId, 'advisor');
    assert.doesNotMatch(diagnostic, /private-runner-integration-(message|prompt)/);
    await assert.rejects(runtimeControl(config, { operation: 'runs.diagnose', repositoryId: 7, scope }), error =>
      error.message === 'permission_denied' && error.observation.httpStatus === 403 && error.observation.dispatched === true);

    proxyMode = 'strip-signature';
    const rejected = await diagnoseRuntimeManagement(config, scope);
    assert.equal(rejected.management.result, 'authentication_failed');
    assert.equal(rejected.management.httpStatus, 401);
    assert.equal(rejected.management.authenticated, false);
    assert.equal(rejected.management.dispatched, false);
    assert.equal(rejected.dependencies.workflow.status, 'not_verified');
    assert.equal(rejected.workflowHistory.result, 'authentication_failed');
    await assert.rejects(runtimeControl(config, list), error =>
      error.code === 'runtime_authentication_failed' && error.observation.httpStatus === 401 &&
      error.observation.stage === 'authentication' && /^[\w-]{32}$/.test(error.observation.requestId));
    assert.equal((await readiness()).readinessAccepted, true);
    await assertSettingsFailure('codex.list', 'runtime_settings_authentication_failed', 'authentication', 503, 401);

    proxyMode = 'unsupported-protocol';
    const incompatible = await diagnoseRuntimeManagement(config, scope);
    assert.equal(incompatible.management.result, 'protocol_incompatible');
    assert.equal(incompatible.workflowHistory.httpStatus, 409);
    await assert.rejects(runtimeControl(config, list), error =>
      error.code === 'protocol_incompatible' && error.observation.httpStatus === 409 &&
      error.observation.authenticated === true && error.observation.protocolCompatible === false &&
      /^[\w-]{32}$/.test(error.observation.requestId));
    await assertSettingsFailure('codex.list', 'runtime_settings_protocol_incompatible', 'protocol', 502, 409);

    proxyMode = 'html';
    const malformed = await diagnoseRuntimeManagement(config, scope);
    assert.equal(malformed.management.result, 'malformed_response');
    assert.equal(malformed.management.httpStatus, 502);
    assert.ok(malformed.management.elapsedMs >= 25);
    assert.equal(malformed.management.authenticated, null);
    assert.equal(malformed.dependencies.postgres.status, 'not_verified');
    assert.doesNotMatch(JSON.stringify(malformed), /private upstream prompt/);
    await assertSettingsFailure('codex.list', 'runtime_settings_response_invalid', 'response_validation', 502);
    proxyMode = 'settings-not-routed';
    await assertSettingsFailure('codex.list', 'runtime_settings_endpoint_unavailable', 'routing', 502);
    proxyMode = 'forward';

    await pool.query('REVOKE INSERT ON management_request_nonces FROM CURRENT_USER');
    try {
      assert.equal((await readiness()).readinessAccepted, true);
      const nonce = await diagnoseRuntimeManagement(config, scope);
      assert.equal(nonce.management.result, 'nonce_persistence_unavailable');
      assert.equal(nonce.management.httpStatus, 503);
      assert.equal(nonce.management.authenticated, true);
      assert.equal(nonce.management.protocolCompatible, true);
      assert.equal(nonce.management.dispatched, false);
      assert.equal(nonce.dependencies.workflow.status, 'not_verified');
      await assert.rejects(runtimeControl(config, list), error =>
        error.code === 'nonce_persistence_unavailable' && error.observation.result === 'nonce_persistence_unavailable');
      await assertSettingsFailure('codex.list', 'runtime_settings_nonce_unavailable', 'nonce', 503, 503);
    } finally {
      await pool.query('GRANT INSERT ON management_request_nonces TO CURRENT_USER');
    }

    await pool.query('REVOKE SELECT ON workflow_codex_environments FROM CURRENT_USER');
    try {
      assert.deepEqual(await runtimeControl(config, list), []);
      await assertSettingsFailure('codex.list', 'runtime_settings_storage_unavailable', 'storage', 503, 503);
    } finally {
      await pool.query('GRANT SELECT ON workflow_codex_environments TO CURRENT_USER');
    }
    // The browser query parameter cannot override the repository admitted by the Worker.
    assert.deepEqual(await operationalSettings(pool)({ operation: 'advisor.get', repositoryId: scope.repositoryId }),
      { settings: { workflowId: null, override: null }, revision: 0 });
    await readEmptySettings();

    await pool.query('REVOKE SELECT ON workflow_runs FROM CURRENT_USER');
    try {
      const storage = await diagnoseRuntimeManagement(config, scope);
      assert.equal(storage.management.dispatched, true);
      assert.equal(storage.dependencies.postgres.status, 'available');
      assert.equal(storage.dependencies.workflow.status, 'unavailable');
      assert.equal(storage.dependencies.workflow.result, 'storage_query_unavailable');
      assert.equal(storage.workflowHistory.httpStatus, 503);
      assert.equal(storage.workflowHistory.cause, "postgres_permission_denied");
      await assert.rejects(runtimeControl(config, list), error =>
        error.code === 'storage_query_unavailable' && error.observation.result === 'storage_query_unavailable');
      assert.doesNotMatch(JSON.stringify(storage), /SELECT|permission denied for table|fixture-runner-secret|private upstream prompt/);
    } finally {
      await pool.query('GRANT SELECT ON workflow_runs TO CURRENT_USER');
    }
    assert.deepEqual(await runtimeControl(config, list), []);
    const storage = new D1WorkflowRunStorage(new PostgresWorkflowDatabase(pool), undefined, scope.repositoryId);
    const older = { ...workflowRun({ repositoryContext: scope }), status: 'succeeded', createdAt: '2026-01-01T00:00:00Z' };
    const newest = { ...workflowRun({ repositoryContext: scope }), status: 'succeeded', createdAt: '2026-01-02T00:00:00Z' };
    await storage.createRun(older);
    await storage.createRun(newest);
    await pool.query('UPDATE workflow_runs SET agent_snapshots_json = $1 WHERE id = $2',
      [JSON.stringify({ damaged: 'private malformed snapshot' }), older.id]);
    try {
      assert.deepEqual((await runtimeControl(config, list)).map(run => run.id), [newest.id]);
      await assert.rejects(runtimeControl(config, { ...list, limit: WORKFLOW_HISTORY_LIMIT }), { code: 'storage_data_invalid' });
      const damagedHistory = await diagnoseRuntimeManagement(config, scope);
      assert.equal(damagedHistory.management.result, 'ok');
      assert.equal(damagedHistory.workflowHistory.result, 'storage_data_invalid');
      assert.equal(damagedHistory.dependencies.postgres.status, 'available');
      assert.equal(damagedHistory.dependencies.workflow.status, 'unavailable');
      assert.doesNotMatch(JSON.stringify(damagedHistory), /private malformed snapshot|SENSITIVE_INPUT/);
      const isolated = await diagnoseRuntimeManagement(config, { ...scope, repositoryId: scope.repositoryId + 1 });
      assert.equal(isolated.dependencies.workflow.status, 'available');
    } finally {
      await pool.query('DELETE FROM workflow_runs WHERE id IN ($1, $2)', [newest.id, older.id]);
    }
    assert.match(diagnostic, new RegExp(`"requestId":"${good.management.requestId}"`));
    assert.match(diagnostic, new RegExp(`"requestId":"${good.workflowHistory.requestId}"`));
    assert.doesNotMatch(diagnostic, /SELECT|permission denied for table|fixture-runner-secret|fixture-client-secret|fixture-github-token|private upstream prompt|private malformed snapshot|SENSITIVE_INPUT/);
    assert.doesNotMatch(diagnostic, /private-invalid-vault-id|private-vault-value|private-corrupt-ciphertext|private-invalid-endpoint/);
    for (const log of [settingsLog().join('\n'), JSON.stringify(workerEvents)]) {
      assert.doesNotMatch(log, /private malformed settings value|private upstream prompt|permission denied for table|repositoryId|x-adt-(nonce|signature)/);
      assert.ok(!log.includes(authSecret));
    }
  } finally {
    workerLog.mock.restore();
    proxy.close();
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
    await closed;
    clearTimeout(timer);
  }
}

test('Runtime initializes PostgreSQL and retains its scoped vault and Workflow journals over restart', {
  skip: !connectionString && 'Set ADT_TEST_POSTGRES_URL to a disposable empty PostgreSQL database',
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'adt-root-key-'));
  const keyPath = join(directory, 'root.json');
  let pool = runtimePostgresPool({ connectionString });
  t.after(async () => {
    await pool.end();
    await rm(directory, { recursive: true });
  });

  const [installation, concurrent] = await Promise.all([
    initializeRuntimeDatabase(pool, keyPath),
    initializeRuntimeDatabase(pool, keyPath),
  ]);
  assert.equal(installation.rootKey.fingerprint(), concurrent.rootKey.fingerprint());
  assert.equal((await stat(keyPath)).mode & 0o777, 0o600);
  await t.test('governs initial and model-directed Skill use and keeps content out of activity', async () => {
    const db = new PostgresWorkflowDatabase(pool);
    const storage = new D1WorkflowRunStorage(db);
    const vault = new D1ProviderCredentialVault(db, version => installation.rootKey.vaultKey(42, version), 1, undefined, undefined, 42);
    const ids = ['required-skill', 'selected-skill', 'discoverable-skill'];
    const revision = 'a'.repeat(40), commit = 'b'.repeat(40);
    const skills = ids.map((id, index) => ({ id, revision, ...(index === 0 ? { mandatory: true } : {}) }));
    const agent = agentDefinitionSchema.parse({ schemaVersion: 2, id: 'skill-fixture', name: 'Skill fixture', description: '', status: 'draft',
      connectionKey: 'agents', prompt: { source: 'custom', text: 'Classify the example.' }, skills, tools: ['adt_workflow_read'] });
    const workflow = workflowDefinitionSchema.parse({ schemaVersion: 2, id: 'skill-review', name: 'Skill review', description: '', status: 'draft',
      nodes: [{ id: 'analyse', blockType: 'agent', blockVersion: 4, config: { agentId: agent.id, executionOverrides: ['skills'] } }],
      edges: [], limits: { maxStepExecutions: 1 } });
    const run = workflowRun({ workflow, agents: [agent], executionPlan: compileWorkflowV2ExecutionPlan(workflow, [agent]) });
    run.skillSnapshot = { version: 1, catalogues: { [agent.id]: skills.map(grant => ({ ...grant, commit, description: `Description for ${grant.id}` })) },
      selections: [{ nodeId: 'analyse', skills: { selected: [{ id: ids[1], revision }] } }] };
    assertRunSkills(run);
    await storage.createRun(run);
    const activationId = 'skill-activation';
    await storage.ensureGraphActivation(run.id, 'analyse', activationId);
    const scope = { runId: run.id, workflowGeneration: 1, nodeId: 'analyse', activationId, iteration: 1, attempt: 1 };
    const touched = [];
    const skillRepository = {
      manifest: async (id, receivedCommit, receivedRevision) => {
        assert.equal(receivedCommit, commit);
        assert.equal(receivedRevision, revision);
        touched.push(id);
        return { instructions: `PRIVATE_INSTRUCTIONS_${id}`, resources: [{ path: 'references/rules.md', size: 16, executable: false }] };
      },
      resource: async (id, receivedCommit, receivedRevision, path, canRead) => {
        assert.equal(id, ids[2]); assert.equal(receivedCommit, commit); assert.equal(receivedRevision, revision);
        assert.equal(path, 'references/rules.md'); assert.ok(canRead({ path, size: 16, executable: false }));
        return { path, bytes: Buffer.from('PRIVATE_FIXTURE_RULE') };
      },
    };
    const runtime = { agentOperation: async (path, { request }) => {
      assert.equal(path, '/v1/agents/progress');
      assert.match(request.conversation[0].text, /PRIVATE_INSTRUCTIONS_required-skill/);
      assert.match(request.conversation[0].text, /PRIVATE_INSTRUCTIONS_selected-skill/);
      assert.doesNotMatch(request.conversation[0].text, /PRIVATE_INSTRUCTIONS_discoverable-skill/);
      assert.deepEqual(request.tools.map(tool => tool.name).sort(), ['adt_skill', 'adt_workflow_read']);
      const propose = (name, args) => ({ version: 1, text: '', calls: [{ id: `call-${request.turn}`, name, arguments: args }] });
      const last = request.conversation.at(-1);
      if (request.turn === 1) return propose('adt_skill', { action: 'discover' });
      const result = JSON.parse(last.text).result;
      if (request.turn === 2) {
        assert.equal(result.skills[2].id, ids[2]);
        assert.equal(result.instructions, undefined);
        return propose('adt_skill', { action: 'load', id: ids[2] });
      }
      if (request.turn === 3) {
        assert.match(result.instructions, /PRIVATE_INSTRUCTIONS_discoverable-skill/);
        return propose('adt_skill', { action: 'read', id: ids[2], path: 'references/rules.md' });
      }
      if (request.turn === 4) {
        assert.equal(result.text, 'PRIVATE_FIXTURE_RULE');
        return propose('adt_workflow_read', { workflowId: workflow.id });
      }
      assert.ok(result.matchedWorkflow || result.observation);
      return { version: 1, text: 'Classified', calls: [] };
    } };
    let outcome;
    for (let index = 0; index < 22; index++) {
      const detail = await storage.getRun(run.id);
      assert.deepEqual(detail.run.skillSnapshot, run.skillSnapshot);
      outcome = await executeJournaledWorkflowAgent({ env: {}, scope, inputText: 'Review this example', detail, attempt: detail.attempts.at(-1),
        agent: detail.run.agentSnapshots[agent.id], storage, database: db, vault, skillRepository, configuration: {}, runtime,
        repositoryCredential: async () => ({ token: 'fixture', permissions: { contents: 'read' } }),
        resolveConnection: async (_key, value) => ({ ...value, credential: 'test' }),
        nativeData: { authorize: async () => {}, execute: async () => ({ matchedWorkflow: true }) } });
      if (outcome.state !== 'pending') break;
    }
    assert.deepEqual(outcome, { state: 'completed', outputText: 'Classified' });
    assert.deepEqual(touched, ids);
    const activity = await workflowRunActivity(db, run.id);
    const consumed = activity.entries.find(entry => entry.skills?.length).skills;
    assert.deepEqual(consumed.map(skill => [skill.id, skill.required, skill.selected, [...skill.observations].sort()]), [
      [ids[0], true, false, ['discovered', 'mandatory']], [ids[1], false, true, ['discovered', 'selected']], [ids[2], false, false, ['autonomous', 'discovered', 'resource']],
    ]);
    assert.doesNotMatch(JSON.stringify(activity), /PRIVATE_|references\/rules/);

    // Simulate an already persisted Run with settings that now fail initial Skill policy.
    const conflicted = { ...run, id: crypto.randomUUID(), executionOverrides: [{ nodeId: 'analyse', tools: [] }] };
    assert.throws(() => assertRunSkills(conflicted), /skill_initial_tool_disabled/);
    await storage.createRun(conflicted);
    await pool.query('UPDATE workflow_runs SET execution_overrides=$1 WHERE id=$2', [JSON.stringify(conflicted.executionOverrides), conflicted.id]);
    await storage.ensureGraphActivation(conflicted.id, 'analyse', activationId);
    const detail = await storage.getRun(conflicted.id);
    const blocked = await executeJournaledWorkflowAgent({ env: {}, scope: { ...scope, runId: conflicted.id },
      inputText: 'Review this example', detail, attempt: detail.attempts.at(-1), agent: detail.run.agentSnapshots[agent.id],
      storage, database: db, vault, configuration: {}, resolveConnection: async (_key, value) => ({ ...value, credential: 'test' }),
      skillRepository: { manifest: async () => assert.fail('Conflicting initial Skill must not read a manifest') },
      runtime: { agentOperation: async () => assert.fail('Conflicting initial Skill must not reach the model') },
    });
    assert.equal(blocked.state, 'failed');
    assert.match(blocked.safeMessage, /need Skill access/);
  });
  await verifyProductionStartup(t, keyPath, pool);
  const openVault = (root, repositoryId, version = 1) =>
    new D1ProviderCredentialVault(new PostgresWorkflowDatabase(pool),
      keyVersion => root.vaultKey(repositoryId, keyVersion), version, undefined, undefined, repositoryId);

  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048, privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  const authSecret = 'postgres-integration-runtime-auth'.repeat(2);
  const startRuntime = async () => {
    const runtime = await createRuntimeServer({
      host: '127.0.0.1', port: 0, authSecret, privateKeyPem: keys.privateKey,
      revision: 'postgres-integration', operateSettings: command => operationalSettings(pool)(command),
      recordManagementNonce: (nonce, timestamp) => recordManagementNonce(pool, nonce, timestamp), logger() {},
    });
    await runtime.listen();
    return runtime;
  };
  let runtime = await startRuntime();
  t.after(() => runtime.close());
  const config = { baseUrl: `http://127.0.0.1:${runtime.server.address().port}`, authSecret };
  const advisor = (command, fetcher) => requestRuntimeOperationalSettings(config, command, fetcher);

  const { status } = await fetch(config.baseUrl + OPERATIONAL_SETTINGS_PATH, { method: 'POST', body: '{}' });
  assert.equal(status, 401);
  const oversized = ' '.repeat(OPERATIONAL_SETTINGS_BYTES + 1);
  const oversizedResponse = await fetch(config.baseUrl + OPERATIONAL_SETTINGS_PATH, {
    method: 'POST', body: oversized, headers: await signedHeaders(authSecret, 'POST', OPERATIONAL_SETTINGS_PATH,
      oversized, randomBytes(24).toString('base64url')),
  });
  assert.equal(oversizedResponse.status, 413);
  assert.equal((await oversizedResponse.json()).code, 'runtime_settings_body_too_large');
  const repositoryId = 42;
  const current = { operation: 'advisor.get', repositoryId };
  assert.deepEqual(await advisor(current), { settings: { workflowId: null, override: null }, revision: 0 });
  await assert.rejects(advisor(current, async (url, init) => {
    const upstream = await fetch(url, init);
    assert.equal(upstream.status, 200);
    return Response.json({ ...await upstream.json(), result: { settings: null, revision: 0 } });
  }), { code: 'runtime_settings_response_invalid' });
  await assert.rejects(advisor(current, async () => Response.json({ protocolVersion: 'adt-runtime-v1', ok: false,
    error: { code: 'runtime_authentication_failed', safeMessage: 'private upstream detail' },
  }, { status: 401 })), { code: 'runtime_settings_authentication_failed' });
  const settings = { workflowId: 'review', override: null };
  const update = { operation: 'advisor.save', repositoryId, revision: 0, settings };
  let sent;
  assert.deepEqual(await advisor(update, async (url, init) => {
    sent = [url, init];
    return fetch(url, init);
  }), { settings, revision: 1 });
  const inMemoryReplay = await fetch(...sent);
  assert.equal(inMemoryReplay.status, 401);
  assert.equal((await inMemoryReplay.json()).code, 'runtime_settings_authentication_failed');
  await advisor(current, async (url, init) => {
    const tampered = await fetch(url, { ...init, body: JSON.stringify({ ...current, repositoryId: 7 }) });
    assert.equal(tampered.status, 401);
    return fetch(url, init);
  });
  assert.deepEqual(await advisor(update), { settings, revision: 1 });
  await assert.rejects(advisor({ ...update, settings: { ...settings, workflowId: 'other' } }), /advisor_settings_conflict/);
  await assert.rejects(advisor({ ...update, settings: { ...settings, token: 'unexpected-value' } }), { code: 'runtime_settings_request_rejected' });
  assert.equal((await advisor({ ...current, repositoryId: 7 })).revision, 0);
  const lastRevision = { ...update, repositoryId: 77, revision: 2_147_483_646 };
  await pool.query('INSERT INTO advisor_settings (repository_id, settings_json, revision) VALUES ($1, $2, $3)',
    [lastRevision.repositoryId, settings, lastRevision.revision]);
  const finalRecord = { settings: { ...settings, workflowId: 'final' }, revision: 2_147_483_647 };
  assert.deepEqual(await advisor({ ...lastRevision, settings: finalRecord.settings }), finalRecord);
  assert.deepEqual(await advisor({ ...current, repositoryId: lastRevision.repositoryId }), finalRecord);
  await assert.rejects(advisor({ ...lastRevision, revision: finalRecord.revision }), { code: 'runtime_settings_request_rejected' });

  const environment = { key: 'review', name: 'Review', externalEnvironmentId: 'runner-review', enabled: false };
  const codex = command => requestRuntimeOperationalSettings(config, { repositoryId, ...command });
  const saveEnvironment = { operation: 'codex.save', environment, idempotencyKey: 'codex-save-1' };
  assert.deepEqual(await codex(saveEnvironment), environment);
  await assert.rejects(codex({ ...saveEnvironment, environment: { ...environment, enabled: true } }), /runtime_settings_conflict/);
  assert.deepEqual(await codex({ operation: 'codex.list' }), [environment]);
  assert.deepEqual(await codex({ operation: 'codex.list', repositoryId: 7 }), []);
  assert.equal(await codex({ operation: 'codex.delete', key: environment.key, idempotencyKey: 'codex-delete-1' }), null);
  assert.deepEqual(await codex(saveEnvironment), environment);
  assert.deepEqual(await codex({ operation: 'codex.list' }), []);

  const vault = openVault(installation.rootKey, 17);
  const secret = await vault.create('integration-credential');
  const ciphertext = (await pool.query('SELECT encrypted_credential FROM provider_credential_vault WHERE secret_id = $1', [secret])).rows[0].encrypted_credential;
  assert.doesNotMatch(ciphertext, /integration-credential/);
  await assert.rejects(openVault(installation.rootKey, 7).resolve(secret), /vault_secret_unavailable/);
  assert.deepEqual(await vault.resolveWithRevision(secret), { value: 'integration-credential', revision: 1 });

  let currentDb = new PostgresWorkflowDatabase(pool);
  const database = {
    dialect: 'postgres',
    prepare: sql => currentDb.prepare(sql),
    batch: statements => currentDb.batch(statements),
  };
  const fixture = await nativeFixture(t, { db: database, vault });

  assert.equal((await fixture.step()).state, 'pending');
  assert.equal(fixture.models, 1);

  await pool.end();
  pool = runtimePostgresPool({ connectionString });
  const restarted = await initializeRuntimeDatabase(pool, keyPath);
  assert.equal(restarted.rootKey.fingerprint(), installation.rootKey.fingerprint());
  await runtime.close();
  runtime = await startRuntime();
  config.baseUrl = `http://127.0.0.1:${runtime.server.address().port}`;
  const durableReplay = await fetch(config.baseUrl + OPERATIONAL_SETTINGS_PATH, sent[1]);
  assert.equal(durableReplay.status, 401);
  const originalNonce = sent[1].headers['x-adt-nonce'];
  assert.deepEqual(await durableReplay.json(), {
    protocolVersion: 'adt-runtime-v1', ok: false, code: 'runtime_settings_replay_rejected',
    requestId: createHash('sha256').update(originalNonce).digest('base64url').slice(0, 32),
  });
  assert.deepEqual(await advisor(current), { settings, revision: 1 });
  const rotatedVault = openVault(restarted.rootKey, 17, 2);
  assert.equal(await rotatedVault.resolve(secret), 'integration-credential');
  assert.equal(await rotatedVault.replaceIfRevision(secret, 1, 'rotated-credential'), true);
  assert.equal(await rotatedVault.replaceIfRevision(secret, 1, 'lost-update'), false);
  assert.equal(await rotatedVault.resolve(secret), 'rotated-credential');
  assert.equal((await pool.query('SELECT master_key_version FROM provider_credential_vault WHERE secret_id = $1', [secret])).rows[0].master_key_version, 2);

  currentDb = new PostgresWorkflowDatabase(pool);
  const db = currentDb;
  const result = await fixture.finish();
  assert.equal(result.state, 'completed');
  assert.equal(fixture.models, 2);
  assert.equal(fixture.reads, 1);
  assert.equal((await fixture.step()).outputText, result.outputText);
  assert.equal(fixture.models, 2);

  const store = new D1WorkflowRunStorage(db);
  const run = await store.getRun(fixture.value.id);
  assert.equal(run.attempts[0].graphActivationId, 'activation');

  const pollingRun = workflowRun();
  await store.createRun(pollingRun);
  await store.ensureGraphActivation(pollingRun.id, 'analyse', 'poll-activation');
  const { attempt: poll } = await store.claimGraphNode(pollingRun.id, 'analyse', 'existing input', 'poll-activation');
  const identity = [poll.runId, poll.stepId, poll.iteration, poll.attempt];
  const observation = { component: 'codex_runner', operation: 'provider_poll', stage: 'response', outcome: 'unconfirmed',
    runnerRequest: { origin: 'executor', failureCause: 'executor_request_timeout', incidentId: '12345678-1234-1234-1234-123456789abc' } };
  await store.persistProviderTask(...identity, 'existing-task', 3000);
  await store.persistProviderProgress(...identity, 'runner_status_temporarily_unavailable', 5000, undefined, undefined, observation);
  const waiting = (await new D1WorkflowRunStorage(db).getRun(pollingRun.id)).attempts[0];
  assert.equal(waiting.status, 'waiting_provider');
  assert.equal(waiting.providerTaskId, 'existing-task');
  assert.deepEqual(waiting.failureDiagnostic, observation);
  await store.persistProviderProgress(...identity, 'running', 3000);
  assert.equal((await store.getRun(pollingRun.id)).attempts[0].failureDiagnostic, undefined);
  await store.persistProviderProgress(...identity, 'runner_status_temporarily_unavailable', 5000, undefined, undefined, observation);
  await store.completeStep(...identity, 'verified result');
  assert.equal((await store.getRun(pollingRun.id)).attempts[0].failureDiagnostic, undefined);

  let providerCalls = 0;
  const malformed = await nativeFixture(t, { db, vault, remote: { agentOperation: async () => {
    providerCalls++;
    return { version: 1, text: 'observed model output', calls: [] };
  } } });
  assert.equal((await malformed.step()).state, 'pending');
  assert.equal((await malformed.journal.get(malformed.id)).state, 'completed');
  await db.prepare('UPDATE agent_continuations SET conversation_json=? WHERE id=?')
    .bind(JSON.stringify([{ role: 'assistant', text: 'private damaged response' }]), malformed.id).run();
  assert.equal((await malformed.step()).state, 'failed');
  const recovered = (await store.getRun(malformed.value.id)).attempts[0];
  assert.equal(recovered.failureCategory, 'internal_error');
  assert.equal(recovered.failureDiagnostic.operation, 'agent_result_recovery');
  assert.equal(recovered.failureDiagnostic.execution.cause, 'response_schema_invalid');
  assert.equal(recovered.failureDiagnostic.outcome, 'unconfirmed');
  assert.doesNotMatch(JSON.stringify(recovered.failureDiagnostic), /private damaged response/);
  assert.equal((await malformed.journal.get(malformed.id)).state, 'completed');
  assert.equal(providerCalls, 1);

  const unavailable = await nativeFixture(t, { db, vault: rotatedVault });
  unavailable.base.resolveConnection = (key, snapshot) => resolveApiKeySnapshotCredential(key, snapshot, {
    resolve: async () => rotatedVault.resolve('sec_' + 'z'.repeat(43)),
  });
  const rejected = await unavailable.step();
  assert.equal(rejected.state, 'failed');
  assert.equal(rejected.agentFailure.execution.cause, 'vault_secret_unavailable');
  const preflight = (await store.getRun(unavailable.value.id)).attempts[0];
  assert.equal(preflight.failureCategory, 'connection_unavailable');
  assert.equal(preflight.failureDiagnostic.operation, 'agent_preparation');
  assert.equal(preflight.failureDiagnostic.execution.cause, 'vault_secret_unavailable');
  assert.equal(preflight.failureDiagnostic.outcome, 'not_started');
  assert.equal(await unavailable.journal.get(unavailable.id), undefined);
  assert.equal(unavailable.models, 0);

  const approvals = new D1WorkflowApprovalStore(db);
  const approval = await approvals.require({
    runId: run.run.id, workflowGeneration: 1, nodeId: 'approve', activationId: 'a2',
    interruptId: 'interrupt', message: 'Review', reviewText: 'Proposal',
  });
  assert.equal((await approvals.active(run.run.id)).requestId, approval.requestId);
  await approvals.approve(run.run.id, approval.requestId);
  assert.equal(await approvals.consume(run.run.id, approval.requestId), true);
  assert.ok(await approvals.suspendedMs(run.run.id) >= 0);
  assert.equal(await approvals.consume(run.run.id, approval.requestId), false);

  const checkpoints = new D1LangGraphCheckpointStore(db);
  const configurable = { thread_id: run.run.id, checkpoint_ns: '' };
  const checkpoint = { id: 'checkpoint-1' };
  await checkpoints.execute(run.run.id, { threadId: run.run.id, operation: 'put', payload: { config: { configurable }, checkpoint, metadata: {} } });
  const recorded = await checkpoints.execute(run.run.id, { threadId: run.run.id, operation: 'get', payload: { config: { configurable } } });
  assert.deepEqual(recorded.checkpoint, checkpoint);

  await rename(keyPath, keyPath + '.backup');
  await assert.rejects(initializeRuntimeDatabase(pool, keyPath), /root_key_missing/);
  await rename(keyPath + '.backup', keyPath);
  await chmod(keyPath, 0o644);
  await assert.rejects(initializeRuntimeDatabase(pool, keyPath), /root_key_invalid/);
  await chmod(keyPath, 0o600);
  const wrongKeyPath = join(directory, 'different-root.json');
  await writeFile(wrongKeyPath, JSON.stringify({ version: 1, key: randomBytes(32).toString('base64') }), { mode: 0o600 });
  await assert.rejects(initializeRuntimeDatabase(pool, wrongKeyPath), /root_key_mismatch/);
  await initializeRuntimeDatabase(pool, keyPath);

  const { ADT_TEST_POSTGRES_CONTAINER: container, ADT_TEST_POSTGRES_RESTORE_URL: restoreUrl } = process.env;
  if (container && restoreUrl) {
    const dump = execFileSync('docker', ['exec', container, 'pg_dump', '-U', 'adt_bootstrap', '-d', 'adt',
      '--format=custom', '--schema=adt_runtime']);
    execFileSync('docker', ['exec', '-i', container, 'pg_restore', '-U', 'adt_runtime', '-d', 'adt_restore',
      '--exit-on-error', '--no-owner', '--no-privileges'], { input: dump });
    const restoredKeyPath = join(directory, 'restored-root.json');
    await copyFile(keyPath, restoredKeyPath);
    const restoredPool = runtimePostgresPool({ connectionString: restoreUrl });
    t.after(() => restoredPool.end());
    await assert.rejects(initializeRuntimeDatabase(restoredPool, join(directory, 'missing.json')), /root_key_missing/);
    const restored = await initializeRuntimeDatabase(restoredPool, restoredKeyPath);
    const restoredDatabase = new PostgresWorkflowDatabase(restoredPool);
    const restoredVault = new D1ProviderCredentialVault(restoredDatabase, version => restored.rootKey.vaultKey(17, version),
      2, undefined, undefined, 17);
    assert.equal(await restoredVault.resolve(secret), 'rotated-credential');
    const restoredRun = await new D1WorkflowRunStorage(restoredDatabase).getRun(fixture.value.id);
    assert.equal(restoredRun.attempts[0].outputText, result.outputText);
    assert.deepEqual(await operationalSettings(restoredPool)(current), { settings, revision: 1 });
  }
});

test('signed launches run inside PostgreSQL-backed Runtime and approvals survive replacement', {
  skip: !connectionString && 'Set ADT_TEST_POSTGRES_URL to a disposable PostgreSQL database',
  timeout: 60_000,
}, async t => {
  const { createServer } = await import('node:http');
  const { createRuntimeApplication, createWorkflowCoordinator } = await import('../../adt-runtime/dist/workflow-application.js');
  const { runtimeControl } = await import('../../lib/runtime-service-client.ts');
  const { run, agent, connection, context, workflow } = await import('../support/advisor-fixtures.mjs');
  const { compileWorkflowV2ExecutionPlan, workflowDefinitionV2Schema } = await import('../../lib/workflow-definitions.ts');
  const directory = await mkdtemp(join(tmpdir(), 'adt-coordinator-'));
  // The test script provides a fresh second database after the backup verification.
  const primary = new URL(connectionString);
  primary.pathname = '/adt_coordinator';
  const pool = runtimePostgresPool({ connectionString: primary.href });
  t.after(async () => { await pool.end(); await rm(directory, { recursive: true }); });
  const installation = await initializeRuntimeDatabase(pool, join(directory, 'root.json'));
  const authSecret = 'postgres-execution-runtime-auth'.repeat(2);
  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048, privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  let brokerRequests = 0;
  const broker = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const value = JSON.parse(body);
    assert.equal(value.purpose, 'artifacts');
    assert.deepEqual(value.context, context);
    brokerRequests++;
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ protocolVersion: 'adt-runtime-v1', ok: true, result: {
      token: 'test-installation-read-token', expiresAt: new Date(Date.now() + 60_000).toISOString(), permissions: { contents: 'read' },
    } }));
  });
  await new Promise(resolve => broker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => broker.close(resolve)));
  const stages = [];
  const env = { ADT_RUNTIME_WORKER_URL: `http://127.0.0.1:${broker.address().port}`,
    ADT_RUNTIME_AUTH_SECRET: authSecret, ADT_RUNTIME_WRAPPING_PUBLIC_KEY: keys.publicKey };
  const providerRequests = [];
  const storedOpenAI = 'stored-openai-integration-credential';
  const storedAnthropic = 'stored-anthropic-integration-credential';
  const applicationOptions = { pool, ...installation, env, onError: stage => stages.push(stage),
    providerFetcher: async (url, init) => {
      const target = new URL(url), headers = new Headers(init.headers);
      providerRequests.push(target.hostname + target.pathname);
      if (target.hostname === 'api.openai.com') {
        assert.equal(headers.get('authorization'), `Bearer ${storedOpenAI}`);
        if (target.pathname === '/v1/responses') {
          return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
            content: [{ type: 'output_text', text: storedOpenAI }] }] });
        }
        assert.equal(target.pathname, '/v1/models');
        return Response.json({ data: [{ id: 'gpt-5' }, { id: storedOpenAI }] });
      }
      assert.equal(target.hostname, 'api.anthropic.com');
      assert.equal(headers.get('authorization'), `Bearer ${storedAnthropic}`);
      if (target.pathname === '/v1/models/claude-sonnet-4-5') return Response.json({ id: 'claude-sonnet-4-5' });
      assert.equal(target.pathname, '/v1/models');
      return Response.json({ data: [{ id: 'claude-sonnet-4-5' }, { id: storedAnthropic }], has_more: false });
    },
  };
  let application = createRuntimeApplication(applicationOptions);
  let turns = 0, rejectProvider = false;
  const runtime = await createRuntimeServer({
    host: '127.0.0.1', port: 0, authSecret, privateKeyPem: keys.privateKey,
    revision: 'postgres-coordinator', control: command => application.store(command),
    recordManagementNonce: (nonce, timestamp) => recordManagementNonce(pool, nonce, timestamp), logger() {},
    providerHttp: { fetcher: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${storedOpenAI}`);
      turns++;
      if (rejectProvider) return Response.json({ error: { message: storedOpenAI } }, { status: 401 });
      const tool = turns === 1;
      if (turns === 2) assert.match(JSON.stringify(body), /"?tokens/);
      return Response.json({ id: `chat-${turns}`, object: 'chat.completion', created: 1, model: 'gpt-5',
        usage: { prompt_tokens: 12, completion_tokens: 3 }, choices: [{ index: 0, finish_reason: tool ? 'tool_calls' : 'stop',
          message: tool ? { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function',
            function: { name: 'adt_execution_metrics', arguments: '{}' } }] } :
            { role: 'assistant', content: 'Analysis completed with recorded metrics.' } }] });
    } },
  });
  await runtime.listen();
  t.after(async () => { await application.stop(); await runtime.close(); });
  env.ADT_RUNTIME_BASE_URL = `http://127.0.0.1:${runtime.server.address().port}`;
  const config = { baseUrl: env.ADT_RUNTIME_BASE_URL, authSecret };
  await assert.rejects(runtimeControl(config, { operation: 'runner.release' }), error =>
    error.code === 'configuration_missing' && error.observation.httpStatus === 503 &&
    error.observation.result === 'operation_rejected');
  const { runtimeProviderClient, runtimeProviderConnectionStore } = await import('../../lib/runtime-provider-client.ts');
  const { resolveWorkflowRunConnectionSnapshot } = await import('../../lib/workflow-run-connection-snapshots.ts');
  const { createWorkIqPrivateBundle, parseWorkIqPrivateBundle, serializeWorkIqPrivateBundle } = await import('../../lib/work-iq-auth.ts');
  const createCredential = credential => runtimeControl(config, {
    operation: 'vault', repositoryId: context.repositoryId, method: 'create', arguments: [credential],
  });
  const secret = await createCredential(storedOpenAI);
  const anthropicSecret = await createCredential(storedAnthropic);
  const workIqSecret = await createCredential(serializeWorkIqPrivateBundle({
    ...parseWorkIqPrivateBundle(createWorkIqPrivateBundle('stored-work-iq-client-secret')),
    refreshToken: 'stored-work-iq-refresh-token', authorizationContextId: `ctx_${'x'.repeat(43)}`,
  }));
  const definitions = [
    { fileSha: 'openai-sha', definition: { id: connection.key, name: 'Agents', runtime: 'openai-agents', model: 'gpt-5',
      credential: { secretRef: secret } } },
    { fileSha: 'anthropic-sha', definition: { id: 'anthropic', name: 'Anthropic', runtime: 'anthropic-messages', model: 'claude-sonnet-4-5',
      credential: { secretRef: anthropicSecret } } },
    { fileSha: 'work-iq-sha', definition: { id: 'work-iq', name: 'Work IQ', runtime: 'work-iq-rest',
      configuration: { tenantId: '11111111-1111-4111-8111-111111111111', clientId: '22222222-2222-4222-8222-222222222222' }, credential: { secretRef: workIqSecret } } },
  ];
  const client = runtimeProviderClient(context.repositoryId, async command => {
    assert.equal(command.repositoryId, context.repositoryId);
    assert.doesNotMatch(JSON.stringify(command), /stored-(openai|anthropic|work-iq)/);
    const result = await runtimeControl(config, command);
    assert.doesNotMatch(JSON.stringify(result), /stored-(openai|anthropic|work-iq)/);
    return result;
  });
  const store = runtimeProviderConnectionStore({
    listConnections: async () => definitions,
    getConnection: async key => definitions.find(item => item.definition.id === key),
  }, client);
  const [openai, anthropic, workIq] = await store.listSafeDescriptors();
  for (const item of [openai, anthropic, workIq]) assert.equal(item.enabled, true);
  assert.deepEqual(await client.listSaved(openai, openai.adapter), ['gpt-5']);
  assert.deepEqual(await client.listSaved(anthropic, anthropic.adapter), ['claude-sonnet-4-5']);
  await client.validateSaved(openai, openai.adapter, 'gpt-5');
  await client.validateSaved(anthropic, anthropic.adapter, 'claude-sonnet-4-5');
  assert.deepEqual(await store.testConnection(openai.key), { ok: true, outputText: 'Provider connection verified.' });
  assert.equal(providerRequests.filter(path => path === 'api.anthropic.com/v1/models/claude-sonnet-4-5').length, 2);
  assert.equal((await resolveWorkflowRunConnectionSnapshot(workIq, store)).authorizationContextId, workIq.authorizationContextId);
  const foreign = await runtimeControl(config, { operation: 'provider', repositoryId: context.repositoryId + 1,
    request: { action: 'describe', connections: [openai] } });
  assert.equal(foreign[0].enabled, false);
  assert.equal(foreign[0].configured, undefined);
  assert.equal(foreign[0].readinessCause, 'credential_unavailable');
  for (const method of ['resolve', 'resolveWithRevision', 'resolveMcpServerCredential', 'resolveSecurityProfileCredential']) {
    await assert.rejects(runtimeControl(config, { operation: 'vault', repositoryId: context.repositoryId,
      method, arguments: [secret] }), /invalid_request/);
  }
  const selected = { ...agent, tools: ['adt_execution_metrics'] };
  const frozen = await resolveWorkflowRunConnectionSnapshot(openai, store);
  const value = run({ agents: [selected], connections: [frozen],
    executionPlan: compileWorkflowV2ExecutionPlan(workflow, [selected]), clientIdempotencyKey: 'advisor-runtime-only',
    advisorContext: { version: 1, readOnly: true, override: null } });
  await runtimeControl(config, { operation: 'runs.launch', repositoryId: context.repositoryId, snapshot: value });
  const leases = workflowLeases(pool);
  const interrupted = await leases.claim();
  assert.equal(interrupted.id, value.id);
  assert.equal(await leases.claim(), undefined);
  await pool.query("UPDATE workflow_runs SET execution_lease_until=clock_timestamp() WHERE id=$1", [value.id]);
  const recovery = await leases.claim();
  assert.equal(recovery.id, value.id);
  assert.notEqual(recovery.fence, interrupted.fence);
  const stale = new PostgresWorkflowDatabase(pool, client => leases.guard(client, interrupted));
  await assert.rejects(stale.prepare("UPDATE workflow_runs SET status='failed' WHERE id=?").bind(value.id).run(), WorkflowLeaseLost);
  await leases.release(interrupted, 0);
  assert.equal(await leases.claim(), undefined);
  const failure = { version: 1, stage: 'runtime_scheduler', category: 'internal_error', orchestrationCode: 'execution_failed',
    schedulerCause: 'postgres_query_failed', originalSchedulerCause: 'checkpoint_failure', consecutiveFailures: 2,
    recoveryRetriesAllowed: 6, observedAt: new Date().toISOString() };
  await leases.release(recovery, 0, 2, JSON.stringify(failure));
  const duringRecovery = await runtimeControl(config, { operation: 'runs.detail', repositoryId: context.repositoryId, runId: value.id });
  assert.deepEqual(duringRecovery.run.orchestrationDiagnostics, failure);
  const retried = await leases.claim();
  assert.equal(retried.failures, 2);
  await leases.release(retried, 0);
  const afterRecovery = await runtimeControl(config, { operation: 'runs.detail', repositoryId: context.repositoryId, runId: value.id });
  assert.equal(afterRecovery.run.orchestrationDiagnostics, undefined);
  application.start();

  async function waitFor(id, statuses) {
    let detail;
    for (let attempts = 0; attempts < 100; attempts++) {
      await new Promise(resolve => setTimeout(resolve, 120));
      detail = await runtimeControl(config, { operation: 'runs.detail', repositoryId: context.repositoryId, runId: id });
      if (statuses.includes(detail.run.status) || detail.run.status === 'failed') break;
    }
    return detail;
  }
  const detail = await waitFor(value.id, ['succeeded']);
  assert.equal(detail.run.status, 'succeeded', JSON.stringify({ stages, detail, turns }));
  assert.equal(detail.run.finalOutput, 'Analysis completed with recorded metrics.');
  assert.equal(turns, 2);
  assert.equal(brokerRequests, 2);
  assert.equal(await runtimeControl(config, { operation: 'runs.detail', repositoryId: context.repositoryId + 1, runId: value.id }), null);
  const ownHistory = await runtimeControl(config, { operation: 'runs.list', repositoryId: context.repositoryId, limit: 1 });
  assert.equal(ownHistory[0].id, value.id);
  assert.deepEqual(await runtimeControl(config, { operation: 'runs.list', repositoryId: context.repositoryId + 1, limit: 1 }), []);

  const approvalWorkflow = workflowDefinitionV2Schema.parse({
    ...workflow, id: 'approval-flow',
    nodes: [workflow.nodes[0], { id: 'approve', blockType: 'approval', blockVersion: 1, config: { message: 'Continue?' } },
      { ...workflow.nodes[0], id: 'finish' }],
    edges: [{ id: 'to-approve', source: 'analyse', target: 'approve' }, { id: 'to-finish', source: 'approve', target: 'finish' }],
  });
  const approvalPlan = compileWorkflowV2ExecutionPlan(approvalWorkflow, [selected]);
  const approvalRuns = ['approve-after-restart', 'cancel-after-restart'].map(clientIdempotencyKey =>
    run({ workflow: approvalWorkflow, agents: [selected], connections: [{ ...connection, credentialSecretRef: secret }],
      executionPlan: approvalPlan, clientIdempotencyKey }));
  const command = (operation, id, fields = {}) => runtimeControl(config, {
    operation, repositoryId: context.repositoryId, runId: id, ...fields,
  });
  await Promise.all(approvalRuns.map(snapshot => runtimeControl(config, {
    operation: 'runs.launch', repositoryId: context.repositoryId, snapshot,
  })));
  const waiting = await Promise.all(approvalRuns.map(({ id }) => waitFor(id, ['waiting_approval'])));
  for (const detail of waiting) assert.equal(detail.run.status, 'waiting_approval', JSON.stringify({ stages, detail }));
  const brokerClaim = { operation: 'broker.claim', nonce: 'a-broker-nonce-for-replay-test', timestamp: Date.now() };
  assert.equal(await runtimeControl(config, brokerClaim), true);
  await application.stop();
  const inspection = await command('runs.inspection', approvalRuns[0].id, { actor: 'reviewer' });
  await command('runs.approval', approvalRuns[0].id, { approvalRequestId: inspection.approval.requestId });
  await command('runs.cancel', approvalRuns[1].id);
  application = createRuntimeApplication(applicationOptions);
  assert.equal(await runtimeControl(config, brokerClaim), false);
  application.start();
  const [approved, cancelled] = await Promise.all([
    waitFor(approvalRuns[0].id, ['succeeded']), waitFor(approvalRuns[1].id, ['cancelled']),
  ]);
  assert.equal(approved.run.status, 'succeeded', JSON.stringify({ stages, approved }));
  assert.equal(cancelled.run.status, 'cancelled', JSON.stringify({ stages, cancelled }));
  assert.equal(turns, 5);

  rejectProvider = true;
  const failed = run({ agents: [selected], connections: [frozen],
    executionPlan: compileWorkflowV2ExecutionPlan(workflow, [selected]), clientIdempotencyKey: 'provider-auth-failure' });
  await runtimeControl(config, { operation: 'runs.launch', repositoryId: context.repositoryId, snapshot: failed });
  const persisted = await waitFor(failed.id, ['failed']);
  assert.equal(persisted.run.status, 'failed');
  const failureCause = persisted.attempts[0].agentFailure;
  assert.equal(failureCause.execution.cause, 'http_rejected');
  assert.equal(failureCause.execution.upstreamStatus, 401);
  assert.match(failureCause.diagnostics.clientRequestId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const routes = loadSettingsRoutes(() => ({ access: context }), () => env);
  const response = await routes['runs.detail'](new Request('https://adt.example/api/workflow-runs/' + failed.id),
    { params: Promise.resolve({ runId: failed.id }) });
  assert.equal(response.status, 200);
  const apiDetail = await response.json();
  assert.deepEqual(apiDetail.attempts[0].agentFailure, failureCause);
  assert.doesNotMatch(JSON.stringify(apiDetail), new RegExp(storedOpenAI));
  const require = installTsxHook();
  const { WorkflowProviderDiagnostics } = require('../components/WorkflowProviderDiagnostics.tsx');
  const { createElement } = require('react');
  const { renderToStaticMarkup } = require('react-dom/server');
  const html = renderToStaticMarkup(createElement(WorkflowProviderDiagnostics, { attempt: apiDetail.attempts[0] }));
  assert.match(html, /upstream service rejected/i);
  assert.match(html, new RegExp(failureCause.diagnostics.clientRequestId));

  await t.test('Runtime scheduler retains safe checkpoint, graph-node and broker causes through recovery', async t => {
    await application.stop();
    const syntheticSecret = 'fixture-private-scheduler-exception';
    const brokerRequestId = await runtimeRequestId('fixture-secret-signed-request-nonce');
    const brokerFailure = Object.assign(new RepositoryBrokerError('github_broker_unavailable', 'github_rate_limited', brokerRequestId, 429), {
      message: syntheticSecret, headers: { 'x-adt-signature': 'fixture-secret-signature' }, token: 'fixture-secret-repository-token',
    });
    const processingFailure = new TypeError(syntheticSecret, { cause: { code: 'ENOTFOUND' } });
    let checkpointFault;
    let graphFault;
    let wrongGraphGeneration = false;
    const schedulerPool = {
      connect: pool.connect.bind(pool),
      async query(query, ...args) {
        if (checkpointFault && query.text?.startsWith('SELECT * FROM langgraph_checkpoints WHERE run_id=')) {
          if (checkpointFault === 'invalid-state') {
            return { rows: [{ checkpoint_id: 'fixture-checkpoint', checkpoint_namespace: '', config_json: syntheticSecret }], rowCount: 1 };
          }
          // Obtain the actual driver exception from PostgreSQL, then let the checkpoint adapter classify it.
          return pool.query(`DO $$ BEGIN RAISE EXCEPTION '${syntheticSecret}' USING ERRCODE = '${checkpointFault}'; END $$`);
        }
        if (wrongGraphGeneration && query.text === 'SELECT * FROM workflow_runs WHERE id = $1') {
          wrongGraphGeneration = false;
          const result = await pool.query(query, ...args);
          return { ...result, rows: result.rows.map(row => ({ ...row, workflow_generation: row.workflow_generation + 1 })) };
        }
        return pool.query(query, ...args);
      },
    };
    const progressionErrors = [];
    const coordinator = () => createWorkflowCoordinator({
      pool: schedulerPool, env,
      vaultFor: (db, repositoryId) => new D1ProviderCredentialVault(db, version => installation.rootKey.vaultKey(repositoryId, version),
        installation.activeKeyVersion, undefined, undefined, repositoryId),
      credential: () => assert.fail('Node admission must precede repository credential access'),
      managedCredential: () => assert.fail('Unexpected managed publication'),
      nativeDataFor() {
        if (graphFault !== 'authority') throw graphFault;
        wrongGraphGeneration = true;
        return { authorize: () => assert.fail('Unexpected tool authorization'), execute: () => assert.fail('Unexpected tool execution') };
      },
      onError: (stage, evidence) => progressionErrors.push({ stage, ...evidence }),
    });
    let scheduler = coordinator();
    scheduler.start();
    t.after(() => scheduler.stop());
    const diagnosticsStorage = new D1WorkflowRunStorage(new PostgresWorkflowDatabase(pool), undefined, context.repositoryId);

    const launch = async idempotencyKey => {
      const snapshot = run({ agents: [selected], connections: [frozen], executionPlan: compileWorkflowV2ExecutionPlan(workflow, [selected]),
        clientIdempotencyKey: idempotencyKey });
      await runtimeControl(config, { operation: 'runs.launch', repositoryId: context.repositoryId, snapshot });
      return snapshot.id;
    };
    async function observe(runId, count, schedulerCause, cause) {
      let detail;
      for (let polls = 0; polls < 100; polls++) {
        detail = await diagnosticsStorage.getRun(runId);
        if ((detail.run.orchestrationDiagnostics?.consecutiveFailures ?? 0) >= count) break;
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      const diagnostic = detail.run.orchestrationDiagnostics;
      assert.equal(diagnostic?.consecutiveFailures, count, JSON.stringify(progressionErrors));
      assert.equal(diagnostic.schedulerCause, schedulerCause);
      assert.equal(diagnostic.execution?.cause, cause);
      assert.equal(diagnostic.recoveryRetriesAllowed, 6);
      assert.equal(detail.run.status === 'failed', count === 7);
      assert.doesNotMatch(JSON.stringify(diagnostic), /fixture-private-scheduler-exception|fixture-secret-/);
      return diagnostic;
    }
    const wake = runId => pool.query('UPDATE workflow_runs SET execution_scheduled_at=clock_timestamp() WHERE id=$1', [runId]);

    const checkpointFailures = [
      ['08006', 'postgres_connection_failed'], ['42501', 'postgres_permission_denied'], ['42P01', 'postgres_query_failed'],
      ['40001', 'postgres_transaction_failed'], ['invalid-state', 'checkpoint_state_invalid'],
      ['42501', 'postgres_permission_denied'], ['40001', 'postgres_transaction_failed'],
    ];
    checkpointFault = checkpointFailures[0][0];
    const checkpointRun = await launch('scheduler-checkpoint-diagnostics');
    let checkpointDiagnostic;
    for (const [index, [fault, cause]] of checkpointFailures.entries()) {
      if (index) {
        checkpointFault = fault;
        await wake(checkpointRun);
      }
      checkpointDiagnostic = await observe(checkpointRun, index + 1, 'checkpoint_failure', cause);
      assert.equal(checkpointDiagnostic.execution.operation, 'workflow_checkpoint_callback');
      assert.equal(checkpointDiagnostic.execution.checkpointOperation, 'get');
      assert.equal(checkpointDiagnostic.execution.gateway.code, fault === 'invalid-state' ? 'checkpoint_state_invalid' : 'checkpoint_backend_unavailable');
      assert.equal(checkpointDiagnostic.execution.gateway.transportOutcome, undefined);
      assert.equal(checkpointDiagnostic.execution.upstreamStatus, undefined);
      if (index) assert.equal(checkpointDiagnostic.originalExecution.cause, 'postgres_connection_failed');
      if (index === 1) {
        await scheduler.stop();
        scheduler = coordinator();
        scheduler.start();
      }
    }
    checkpointFault = undefined;

    const graphFailures = [processingFailure, brokerFailure, 'authority', processingFailure, 'authority', processingFailure, 'authority'];
    graphFault = graphFailures[0];
    const graphRun = await launch('scheduler-graph-node-diagnostics');
    let graphDiagnostic;
    let repositoryId = context.repositoryId;
    const diagnosticRoutes = loadSettingsRoutes(() => ({ access: { repositoryId } }), () => env);
    const readRun = id => diagnosticRoutes['runs.detail'](new Request('https://adt.example/api/workflow-runs/' + id), { params: Promise.resolve({ runId: id }) });
    const advisor = new AdtDataTools(new PostgresWorkflowDatabase(pool), {});
    const readAdvisorErrors = (id, scope = context) => advisor.execute('adt_execution_errors_read', { runId: id }, scope);
    for (const [index, fault] of graphFailures.entries()) {
      if (index) {
        graphFault = fault;
        await wake(graphRun);
      }
      const isBroker = fault === brokerFailure;
      const cause = isBroker ? 'github_rate_limited' : fault === 'authority' ? 'graph_node_authority_invalid' : 'graph_node_processing_failed';
      graphDiagnostic = await observe(graphRun, index + 1, isBroker ? 'repository_credential_failed' : 'graph_node_failure', cause);
      if (index) assert.equal(graphDiagnostic.originalExecution.cause, 'graph_node_processing_failed');
      if (isBroker) {
        const { execution } = graphDiagnostic;
        assert.deepEqual(execution, { cause, upstreamStatus: 429, operation: 'repository_authorization', brokerRequestId });
        const response = await readRun(graphRun);
        assert.equal(response.status, 200);
        assert.deepEqual((await response.json()).run.orchestrationDiagnostics.execution, execution);
        const advisorEvidence = (await readAdvisorErrors(graphRun)).orchestration;
        assert.deepEqual(advisorEvidence.execution, { cause, upstreamStatus: 429, operation: 'repository_authorization' });
        assert.doesNotMatch(JSON.stringify(advisorEvidence), new RegExp(brokerRequestId));
      } else {
        assert.equal(graphDiagnostic.execution.operation, 'workflow_node_callback');
        assert.equal(graphDiagnostic.execution.gateway.transportOutcome, undefined);
      }
    }

    const { WorkflowOrchestrationDiagnostics } = require('../components/WorkflowOrchestrationDiagnostics.tsx');
    for (const [id, diagnostic, first, latest] of [
      [checkpointRun, checkpointDiagnostic, 'postgres_connection_failed', 'postgres_transaction_failed'],
      [graphRun, graphDiagnostic, 'graph_node_processing_failed', 'graph_node_authority_invalid'],
    ]) {
      const response = await readRun(id);
      assert.equal(response.status, 200);
      const detail = await response.json();
      assert.deepEqual(detail.run.orchestrationDiagnostics, diagnostic);
      const advisorEvidence = (await readAdvisorErrors(id)).orchestration;
      assert.equal(advisorEvidence.execution.cause, latest);
      assert.equal(advisorEvidence.originalExecution.cause, first);
      assert.deepEqual(await readAdvisorErrors(id, { ...context, repositoryId: context.repositoryId + 1 }), { available: false, reason: 'not_found' });
      const rendered = renderToStaticMarkup(createElement(WorkflowOrchestrationDiagnostics, { diagnostic, status: detail.run.status }));
      assert.match(rendered, /Latest specific cause/);
      assert.match(rendered, /First specific cause/);
      const persisted = await pool.query(`SELECT orchestration_diagnostics_json, failure_message,
        (SELECT json_agg(value_json) FROM langgraph_checkpoint_writes WHERE run_id = $1 AND channel = '__error__') AS checkpoint_errors
        FROM workflow_runs WHERE id = $1`, [id]);
      assert.doesNotMatch(JSON.stringify([persisted.rows, detail, advisorEvidence, progressionErrors]) + rendered,
        /fixture-private-scheduler-exception|fixture-secret-/);
    }
    assert.ok(progressionErrors.some(error => error.cause === 'checkpoint_failure' && error.executionCause === 'postgres_permission_denied'));
    repositoryId = context.repositoryId + 1;
    assert.equal((await readRun(graphRun)).status, 404);
  });
});
