import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { initializeRuntimeDatabase, runtimePostgresPool } from '../../adt-runtime/dist/postgres.js';
import { createRuntimeApplication } from '../../adt-runtime/dist/workflow-application.js';
import { createRuntimeServer } from '../../adt-runtime/dist/server.js';
import { recordManagementNonce } from '../../adt-runtime/dist/operational-settings.js';
import { runtimeControl } from '../../lib/runtime-service-client.ts';
import { agentDefinitionSchema, compileWorkflowV2ExecutionPlan } from '../../lib/workflow-definitions.ts';
import { context, run, workflow } from '../support/advisor-fixtures.mjs';
import { ollamaRelayFixture, relayMessages } from '../support/ollama-relay-fixture.mjs';

const connectionString = process.env.ADT_TEST_POSTGRES_URL;
test('PostgreSQL Workflow runs use their frozen Ollama tab through the Worker relay', {
  skip: !connectionString && 'Set ADT_TEST_POSTGRES_URL with a disposable adt_ollama_browser database.',
  timeout: 60_000,
}, async t => {
  const relay = await ollamaRelayFixture(t);
  const registration = await relay.register();
  const upgrade = await relay.connect(registration.ticket);
  assert.equal(upgrade.status, 101);
  const socket = upgrade.webSocket, next = relayMessages(socket);
  const model = 'local:latest';
  socket.send(JSON.stringify({ type: 'ready', models: [model] }));
  assert.deepEqual(await next(), { type: 'ready' });
  const url = new URL(connectionString);
  url.pathname = '/adt_ollama_browser';
  const pool = runtimePostgresPool({ connectionString: url.href });
  const directory = await mkdtemp(join(tmpdir(), 'adt-ollama-postgres-'));
  let runtime, application;
  t.after(async () => {
    socket.close(1000);
    await application?.stop();
    await runtime?.close();
    await pool.end();
    await rm(directory, { recursive: true, force: true });
  });
  const installation = await initializeRuntimeDatabase(pool, join(directory, 'root.json'));
  const keys = generateKeyPairSync('rsa', { modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const env = { ADT_RUNTIME_AUTH_SECRET: relay.secret, ADT_RUNTIME_WORKER_URL: relay.url,
    ADT_RUNTIME_WRAPPING_PUBLIC_KEY: keys.publicKey };
  const providerFetcher = () => assert.fail('Browser Ollama must not enter a separately configured provider.');
  const errors = [];
  application = createRuntimeApplication({ pool, ...installation, env, providerFetcher, onError: error => errors.push(error) });
  runtime = await createRuntimeServer({ host: '127.0.0.1', port: 0, authSecret: relay.secret, privateKeyPem: keys.privateKey,
    revision: 'ollama-browser-postgres', providerHttp: { fetcher: providerFetcher }, control: command => application.store(command),
    recordManagementNonce: (nonce, timestamp) => recordManagementNonce(pool, nonce, timestamp), logger() {} });
  await runtime.listen();
  env.ADT_RUNTIME_BASE_URL = `http://127.0.0.1:${runtime.server.address().port}`;
  const config = { baseUrl: env.ADT_RUNTIME_BASE_URL, authSecret: relay.secret };
  const command = (operation, fields) => runtimeControl(config, { operation, repositoryId: relay.binding.repositoryId, ...fields });
  const connection = { key: 'local', name: 'Local', adapter: 'ollama-browser', model, defaultModel: model, enabled: true,
    management: 'git', repositoryRevision: 'local-fixture-sha',
    capabilities: { asynchronous: false, cancellation: false, agentTools: true, runtimeSecurity: true } };
  const agent = agentDefinitionSchema.parse({ schemaVersion: 2, id: 'local-agent', name: 'Local Agent', status: 'draft',
    description: '', connectionKey: connection.key, prompt: { source: 'custom', text: 'Respond locally.' },
    adapterOptions: { executionTimeoutSeconds: 20 } });
  const definition = { ...workflow, nodes: [{ id: 'analyse', blockType: 'agent', blockVersion: 1, config: { agentId: agent.id } },
    { id: 'review', blockType: 'agent', blockVersion: 1, config: { agentId: agent.id } }],
    edges: [{ id: 'next', source: 'analyse', target: 'review' }] };
  const snapshot = run({ workflow: definition, agents: [agent], connections: [connection],
    executionPlan: compileWorkflowV2ExecutionPlan(definition, [agent]),
    repositoryContext: { ...context, repositoryId: relay.binding.repositoryId }, initialInput: 'local question' });
  const launch = (snapshot, initiatorId = relay.binding.actorId) => command('runs.launch', { snapshot, initiatorId, browserOllamaVersion: 1 });
  await assert.rejects(launch(snapshot), error => error.code === 'ollama_browser_required');
  snapshot.browserOllama = relay.binding;
  await assert.rejects(launch(snapshot, relay.binding.actorId + 1), error => error.code === 'ollama_browser_required');
  const accepted = await launch(snapshot);
  assert.deepEqual(accepted.run.browserOllama, relay.binding);
  application.start();
  const requests = [];
  for (let index = 0; index < 4; index++) {
    const dispatch = await next();
    const { id, generation, request } = dispatch;
    requests.push(request);
    socket.send(JSON.stringify({ type: 'accept', id, generation }));
    assert.deepEqual(await next(), { type: 'execute', id, generation });
    const body = request.operation === 'show' ? { capabilities: ['completion','tools'] }
      : { done: true, message: { role: 'assistant', content: index === 1 ? 'first local result' : 'final local result' },
        prompt_eval_count: 7, eval_count: 4 };
    socket.send(JSON.stringify({ type: 'result', id, generation, result: { status: 200, body } }));
  }
  let detail;
  for (let retries = 0; retries < 100; retries++) {
    detail = await command('runs.detail', { runId: snapshot.id });
    if (detail?.run.status === 'succeeded' || detail?.run.status === 'failed') break;
    await pause(100);
  }
  assert.equal(detail.run.status, 'succeeded', detail.run.failureMessage ?? errors.join(', '));
  assert.deepEqual(detail.run.browserOllama, relay.binding);
  assert.equal(detail.run.finalOutput, 'final local result');
  assert.deepEqual(requests.map(item => item.operation), ['show','chat','show','chat']);
  assert.equal(requests[1].body.messages.at(-1).content, 'local question');
  assert.equal(requests[3].body.messages.at(-1).content, 'first local result');
  assert.ok(requests.every(item => item.body.model === model));
});
