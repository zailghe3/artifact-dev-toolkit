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
import { PostgresWorkflowDatabase } from '../../adt-runtime/dist/workflow-database.js';
import { builtinSearchTool, initializeAgentJournal, progressDurableAgent } from '../../lib/agent-execution.ts';
import { AgentJournal, agentDigest } from '../../lib/agent-journal.ts';
import { admitOllamaRelay, browserOllamaModel, cancelOllamaRelay, commandOllamaRelay } from '../../lib/ollama-browser-runtime.ts';
import { runtimeControl } from '../../lib/runtime-service-client.ts';
import { agentDefinitionSchema, compileWorkflowV2ExecutionPlan } from '../../lib/workflow-definitions.ts';
import { D1WorkflowRunStorage } from '../../lib/workflow-d1-storage.ts';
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

  await application.stop();
  const binding = relay.binding;
  async function prepareContinuation() {
    const db = new PostgresWorkflowDatabase(pool);
    const storage = new D1WorkflowRunStorage(db);
    const runId = crypto.randomUUID(), generation = 1, nodeId = 'analyse', activationId = 'activation';
    const id = agentDigest([runId, generation, nodeId, activationId, 1, 1]);
    const journal = new AgentJournal(db);
    const input = { id, runId, generation, nodeId, activationId, iteration: 1, attempt: 1, agent, journal,
      provider: 'ollama-browser', model, input: 'Search for evidence', timeoutMs: 20_000, initialize: true };
    await storage.createRun({ ...snapshot, id: runId });
    await storage.ensureGraphActivation(runId, nodeId, activationId);
    assert.ok((await storage.claimGraphNode(runId, nodeId, input.input, activationId)).attempt);
    await admitOllamaRelay(env, { binding, runId }, [model]);
    const scope = { binding, runId, continuationId: id, generation, stillActive: async () => {
      const { rows } = await pool.query(`SELECT 1 FROM workflow_runs WHERE id=$1 AND workflow_generation=$2
        AND cancel_requested_at IS NULL AND status IN ('queued','running','waiting_approval')`, [runId, generation]);
      return rows.length === 1;
    } };
    const initial = await initializeAgentJournal(input);
    assert.equal(await journal.claimModel(initial, 12, 20_000), true);
    return { input, scope, journal, original: await journal.get(id) };
  }

  await t.test('uncommitted responses survive recovery and committed tools execute once after a lost acknowledgement', async () => {
    const { input, scope, journal: firstJournal, original } = await prepareContinuation();
    const { id, runId, generation } = input;
    const progressInput = { ...input,
      tools: [builtinSearchTool], authorize: async () => [], security: async () => ({ outcome: 'not_configured' }),
      execute: async (tool, call) => {
        toolExecutions++;
        assert.equal(tool.key, 'artifact_search');
        assert.equal(call.provider_call_id, 'ollama-1-0');
        return { matches: ['local evidence'] };
      },
    };
    const dispatches = [];
    let toolExecutions = 0;
    async function respond(chatBody) {
      for (const expected of ['show', 'chat']) {
        const { id, generation, request } = await next();
        assert.equal(request.operation, expected);
        dispatches.push(request);
        socket.send(JSON.stringify({ type: 'accept', id, generation }));
        assert.deepEqual(await next(), { type: 'execute', id, generation });
        const body = expected === 'show' ? { capabilities: ['completion', 'tools'] } : chatBody;
        socket.send(JSON.stringify({ type: 'result', id, generation, result: { status: 200, body } }));
      }
    }
    const operation = turn => ({ binding, runId, id: agentDigest([runId, id, turn, 'chat']) });
    const read = (turn = 1) => commandOllamaRelay(env, { action: 'read-result', ...operation(turn) });
    const eventCounts = async () => (await pool.query(`SELECT kind, count(*)::int AS count FROM agent_execution_events
      WHERE continuation_id=$1 AND kind IN ('model_response','proposed_call','execution_admitted') GROUP BY kind ORDER BY kind`, [id])).rows;

    const firstModel = browserOllamaModel(env, scope, firstJournal);
    const [readBeforeCrash] = await Promise.all([firstModel.progress({ version: 1, provider: 'ollama-browser', model,
      instructions: 'Use the search tool', conversation: JSON.parse(original.conversation_json), turn: 1,
      tools: [{ name: builtinSearchTool.alias, description: builtinSearchTool.description, schema: builtinSearchTool.schema }],
      options: {}, timeoutMs: 20_000 }), respond({ done: true, message: { role: 'assistant', content: '',
        tool_calls: [{ function: { name: 'artifact_search', arguments: { query: 'evidence' } } }] } })]);
    const retained = await read();
    assert.equal(retained.state, 'result');
    assert.equal(retained.receipt, readBeforeCrash.receipt);
    assert.equal((await firstJournal.get(id)).state, 'model_running');
    assert.deepEqual(await eventCounts(), []);

    const replacement = () => {
      const journal = new AgentJournal(new PostgresWorkflowDatabase(pool));
      const browserModel = browserOllamaModel(env, scope, journal);
      return { ...progressInput, journal, browserModel };
    };
    await pool.query(`CREATE FUNCTION reject_ollama_test_result() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture disk full' USING ERRCODE = '53100'; END $$`);
    await pool.query(`CREATE TRIGGER reject_ollama_test_result BEFORE UPDATE OF browser_result_receipt ON agent_continuations
      FOR EACH ROW WHEN (NEW.browser_result_receipt IS NOT NULL) EXECUTE FUNCTION reject_ollama_test_result()`);
    try {
      assert.equal((await progressDurableAgent(replacement())).state, 'pending');
      assert.equal((await firstJournal.get(id)).state, 'model_running');
      assert.deepEqual(await eventCounts(), []);
      assert.deepEqual(await read(), retained);
    } finally {
      await pool.query('DROP TRIGGER reject_ollama_test_result ON agent_continuations');
      await pool.query('DROP FUNCTION reject_ollama_test_result()');
    }

    // Both replacements read the same receipt. Dropping acknowledgement leaves
    // the committed journal row as the only Runtime recovery evidence.
    const withLostAck = input => ({ ...input, browserModel: { ...input.browserModel, acknowledge: async () => {} } });
    let readers = 0, releaseReaders;
    const bothRead = new Promise(resolve => { releaseReaders = resolve; });
    const racingRecovery = () => {
      const input = withLostAck(replacement());
      const recover = input.browserModel.recover;
      input.browserModel.recover = async turn => {
        const result = await recover(turn);
        assert.equal(result.receipt, retained.receipt);
        if (++readers === 2) releaseReaders();
        await bothRead;
        return result;
      };
      return progressDurableAgent(input);
    };
    await Promise.all([racingRecovery(), racingRecovery()]);
    assert.equal((await firstJournal.get(id)).state, 'tools');
    assert.equal((await firstJournal.calls(id)).length, 1);
    assert.deepEqual(await eventCounts(), [{ kind: 'model_response', count: 1 }, { kind: 'proposed_call', count: 1 }]);
    assert.deepEqual(await firstJournal.pendingBrowserResult(id, generation), { turn: 1, receipt: retained.receipt });
    assert.deepEqual(await read(), retained);
    await browserOllamaModel(env, { ...scope, generation: generation + 1 }, firstJournal).acknowledge();
    assert.deepEqual(await read(), retained);

    assert.equal((await progressDurableAgent(replacement())).state, 'pending');
    assert.equal(await firstJournal.pendingBrowserResult(id, generation), undefined);
    assert.deepEqual(await read(), { state: 'acknowledged' });
    assert.equal(toolExecutions, 1);
    assert.equal((await firstJournal.calls(id))[0].state, 'completed');
    assert.equal((await progressDurableAgent(replacement())).state, 'pending');
    assert.equal((await firstJournal.get(id)).state, 'ready');

    await Promise.all([progressDurableAgent(withLostAck(replacement())), respond({ done: true,
      message: { role: 'assistant', content: 'Done with local evidence' } })]);
    assert.equal((await read(2)).state, 'result');
    assert.deepEqual(await progressDurableAgent(replacement()), { state: 'completed', outputText: 'Done with local evidence' });
    assert.deepEqual(await read(2), { state: 'acknowledged' });
    assert.equal(toolExecutions, 1);
    assert.deepEqual(await eventCounts(), [{ kind: 'execution_admitted', count: 1 },
      { kind: 'model_response', count: 2 }, { kind: 'proposed_call', count: 1 }]);
    assert.deepEqual(dispatches.map(request => request.operation), ['show', 'chat', 'show', 'chat']);
    assert.equal(dispatches[3].body.messages.at(-1).role, 'tool');
    assert.match(dispatches[3].body.messages.at(-1).content, /local evidence/);
  });

  await t.test('a result already read cannot cross PostgreSQL cancellation or Workflow generation fences', async () => {
    for (const fence of ['cancellation', 'generation']) {
      const { input, scope, journal, original } = await prepareContinuation();
      const operation = { binding, runId: input.runId, id: agentDigest([input.runId, input.id, 1, 'chat']) };
      assert.equal((await commandOllamaRelay(env, { ...operation, action: 'submit', startedAt: Date.now(),
        deadline: Date.now() + 20_000, request: { operation: 'chat', body: { model, stream: false,
          messages: [{ role: 'user', content: 'local question' }], options: { num_predict: 32 } } } })).state, 'sent');
      const { id, generation } = await next();
      socket.send(JSON.stringify({ type: 'accept', id, generation }));
      assert.deepEqual(await next(), { type: 'execute', id, generation });
      socket.send(JSON.stringify({ type: 'result', id, generation, result: { status: 200,
        body: { done: true, message: { role: 'assistant', content: 'fenced result' } } } }));
      const result = await browserOllamaModel(env, scope, journal).recover(1);
      assert.equal(result.response.text, 'fenced result');
      if (fence === 'cancellation')
        await pool.query('UPDATE workflow_runs SET cancel_requested_at=$1 WHERE id=$2', [new Date(), input.runId]);
      else
        await pool.query('UPDATE workflow_runs SET workflow_generation=workflow_generation+1 WHERE id=$1', [input.runId]);
      assert.equal(await journal.persistResponse(original, result.response.text, [], 12, 0, false, undefined, undefined,
        result.receipt), false);
      const replacement = browserOllamaModel(env, scope, new AgentJournal(new PostgresWorkflowDatabase(pool)));
      assert.equal(await replacement.recover(1), undefined);
      await replacement.acknowledge();
      assert.equal((await commandOllamaRelay(env, { ...operation, action: 'read-result' })).state, 'result');
      await cancelOllamaRelay(env, { binding, runId: input.runId });
      assert.deepEqual(await next(), { type: 'cancel', id, generation });
      assert.equal((await commandOllamaRelay(env, { ...operation, action: 'read-result' })).state, 'cancelled');
    }
  });
});
