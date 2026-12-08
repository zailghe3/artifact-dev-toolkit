import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { initializeRuntimeDatabase, runtimePostgresPool } from '../../adt-runtime/dist/postgres.js';
import { createRuntimeServer } from '../../adt-runtime/dist/server.js';
import { createRuntimeApplication } from '../../adt-runtime/dist/workflow-application.js';
import { ResponseStreams } from '../../adt-runtime/dist/response-stream.js';
import { PostgresWorkflowDatabase } from '../../adt-runtime/dist/workflow-database.js';
import { recordManagementNonce } from '../../adt-runtime/dist/operational-settings.js';
import { reconcileResponseStreams } from '../../adt-runtime/src/response-stream-contract.ts';
import { conversationRunKey } from '../../adt-runtime/src/conversation-contract.ts';
import { usesInteractiveBlocks, WORKFLOW_INTERACTION_VERSION } from '../../adt-runtime/src/workflow-interaction-contract.ts';
import { InMemoryWorkflowDefinitionRepository } from '../../lib/workflow-definition-repository.ts';
import { compileWorkflowV2ExecutionPlan } from '../../lib/workflow-definitions.ts';
import { runtimeControl } from '../../lib/runtime-service-client.ts';
import { AgentJournal, agentDigest } from '../../lib/agent-journal.ts';
import { D1WorkflowRunStorage } from '../../lib/workflow-d1-storage.ts';
import { publishClaimedKnowledge } from '../../lib/advisor-knowledge-proposals.ts';
import { deterministicConnection } from '../../lib/workflow-connections.ts';
import { agent, connection, context as fixtureContext, run as legacyRun, workflow } from '../support/advisor-fixtures.mjs';
import { DEFAULT_ARTIFACT_ROOT } from '../../lib/artifact-contract.ts';
import { knowledgeFixture } from '../support/knowledge-fixture.mjs';
import { installTsxHook } from '../render-tsx.mjs';

const connectionString = process.env.ADT_TEST_POSTGRES_URL;
const context = { ...fixtureContext, root: DEFAULT_ARTIFACT_ROOT };

test('PostgreSQL conversation admission, context, approvals, actions and retry survive Runtime replacement', {
  skip: !connectionString && 'Set ADT_TEST_POSTGRES_URL with a disposable adt_conversations database',
  timeout: 180_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'adt-conversations-'));
  const url = new URL(connectionString);
  url.pathname = '/adt_conversations';
  const pool = runtimePostgresPool({ connectionString: url.href });
  let application, runtime, modelCalls = 0, interruptSummary = false;
  const providerInputs = [];
  let releaseStream;
  const holdStream = new Promise(resolve => { releaseStream = resolve; });
  const summaryCalls = [];
  const answer = '# Findings\n\n```ts\nconst result = 42;  \n```\n\n' + 'Evidence from the original question. '.repeat(17);
  const finalAnswer = '## Reviewed result\n\nThe final Agent used the reviewed evidence.';
  const cycleInstruction = 'Draft the next cycle finding.';
  const cycleOutputs = ['First cycle finding.  \r\n', 'Second cycle finding. approved-cycle\n'];
  const oldDecision = 'Deployment decision LANTERN-17 stays in effect.';
  const knowledge = { id: 'knowledge', blockType: 'knowledge-proposal', blockVersion: 1, config: { label: 'Evidence worth saving' } };
  try {
    const oldMigrations = join(directory, 'old-migrations');
    const migrationSource = new URL('../../adt-runtime/migrations/', import.meta.url);
    await mkdir(oldMigrations);
    for (const file of (await readdir(migrationSource)).filter(name => /^000[1-6]_/.test(name))) {
      await copyFile(new URL(file, migrationSource), join(oldMigrations, file));
    }
    const keyPath = join(directory, 'root.json');
    await initializeRuntimeDatabase(pool, keyPath, pathToFileURL(oldMigrations + '/'));
    const historical = legacyRun({ advisorContext: { version: 1, readOnly: true, override: null } });
    const savedRun = (snapshot, output) => pool.query(`INSERT INTO workflow_runs (id,engine_version,workflow_id,workflow_revision,workflow_snapshot_json,
      agent_snapshots_json,agent_revisions_json,connection_snapshots_json,initial_input,status,created_at,updated_at,
      repository_context_json,execution_plan_json,semantic_workflow_snapshot_json,advisor_context_json,final_output)
      VALUES ($1,'2',$2,$3,'{}',$4,$5,$6,$7,'succeeded',now(),now(),$8,$9,$10,$11,$12)`,
    [snapshot.id, snapshot.workflowId, snapshot.workflowRevision, snapshot.agentSnapshots, snapshot.agentRevisions,
      snapshot.connectionSnapshots, snapshot.initialInput, snapshot.repositoryContext, snapshot.executionPlan,
      snapshot.semanticWorkflowSnapshot, snapshot.advisorContext, output]);
    await savedRun(historical, 'Historic Advisor answer');
    const legacyApprovalId = crypto.randomUUID();
    await pool.query(`INSERT INTO workflow_approvals (request_id,run_id,workflow_generation,node_id,activation_id,interrupt_id,
      message,review_text,status,requested_at,approved_at,consumed_at)
      VALUES ($1,$2,1,'old-review','old-activation','old-interrupt','Review the answer','Historic Advisor answer','approved',now(),now(),now())`,
      [legacyApprovalId, historical.id]);
    const previewDefinition = { ...workflow, id: 'preview-proposal', nodes: [...workflow.nodes, knowledge],
      edges: [{ id: 'offer-knowledge', source: 'analyse', target: 'knowledge' }] };
    const preview = legacyRun({ workflow: previewDefinition, executionPlan: compileWorkflowV2ExecutionPlan(previewDefinition, [agent]),
      repositoryContext: context });
    await savedRun(preview, 'Committed preview text');
    await pool.query(`INSERT INTO langgraph_checkpoints VALUES
      ($1,'','parent',NULL,'{}','{}','{}','parent',now()-interval '2 seconds'),
      ($1,'','abandoned',NULL,'{}','{}','{}','abandoned',now()-interval '1 second'),
      ($1,'','completed','parent','{}','{}','{}','completed',now())`, [preview.id]);
    for (const [activation, checkpoint, output] of [['verified', 'parent', 'Committed preview text'], ['discarded', 'abandoned', 'Discarded preview text']]) {
      await pool.query(`INSERT INTO workflow_run_actions (id,run_id,node_id,activation_id,source_node_id,source_activation_id,sequence,kind,label,content)
        VALUES ($1,$2,'knowledge',$3,'analyse','source-activation',2,'knowledge-proposal',$4,$5)`,
      [agentDigest([preview.id, knowledge.id, activation]), preview.id, activation, knowledge.config.label, output]);
      await pool.query(`INSERT INTO langgraph_checkpoint_writes VALUES ($1,'',$2,$3,0,'outputs',$4,'fixture',now())`,
        [preview.id, checkpoint, activation, JSON.stringify([{ nodeId: knowledge.id, activationId: activation, sequence: 2, output }])]);
    }
    const installation = await initializeRuntimeDatabase(pool, keyPath);
    const migrations = new Set((await pool.query("SELECT name FROM schema_migrations")).rows.map(row => row.name));
    for (const name of ["0008_workflow_interactions.sql", "0009_conversation_workspace.sql", "0010_writing_blocks.sql",
      "0011_response_streams.sql", "0012_execution_notifications.sql", "0013_response_stream_reconciliation.sql",
      "0014_conversation_interaction_context.sql"]) assert.ok(migrations.has(name), name);
    const priorApproval = (await pool.query(`SELECT status,review_text,interaction_version,response_json
      FROM workflow_approvals WHERE request_id=$1`, [legacyApprovalId])).rows[0];
    assert.deepEqual(priorApproval, { status: 'approved', review_text: 'Historic Advisor answer', interaction_version: null, response_json: null });
    const migrated = await pool.query('SELECT activation_id,response_section FROM workflow_run_actions WHERE run_id=$1 ORDER BY activation_id', [preview.id]);
    assert.deepEqual(migrated.rows, [{ activation_id: 'discarded', response_section: null }, { activation_id: 'verified', response_section: 'terminal' }]);

    const authSecret = 'conversation-postgres-authentication-fixture'.repeat(2);
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const env = { ADT_RUNTIME_AUTH_SECRET: authSecret, ADT_RUNTIME_WRAPPING_PUBLIC_KEY: keys.publicKey,
      ADT_CONVERSATION_HISTORY_BYTES: '1850', ADT_CONVERSATION_RECENT_TURNS: '1', WORKFLOW_ENABLE_DETERMINISTIC_TEST_CONNECTION: 'true' };
    const fakeCredential = 'fixture-conversation-provider-token';
    const stages = [];
    const provider = async (_url, init) => {
      assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${fakeCredential}`);
      const body = JSON.parse(init.body);
      const instructions = body.messages.find(message => message.role === 'system' || message.role === 'developer').content;
      const input = body.messages.findLast(message => message.role === 'user').content;
      let content;
      if (instructions.startsWith('Summarise earlier chat exchanges')) {
        assert.deepEqual(body.tools ?? [], []);
        assert.ok(body.max_completion_tokens <= 750);
        assert.ok(Buffer.byteLength(input) <= 14_000);
        assert.doesNotMatch(input, /fixture-conversation-provider-token|SENSITIVE_PROMPT/);
        summaryCalls.push(input);
        if (interruptSummary) { interruptSummary = false; throw new Error('Fixture lost the provider response'); }
        content = input.includes(oldDecision) ? oldDecision : 'Earlier exchanges recorded findings about the original question.';
      } else {
        providerInputs.push({ instructions, input });
        if (instructions === 'Use the first Agent output.') content = finalAnswer;
        else if (instructions === cycleInstruction) content = cycleOutputs[input.includes('First cycle finding') ? 1 : 0];
        else if (instructions === 'Respond briefly to selected context.') content = 'Short context answer.';
        else content = answer;
      }
      const id = `fixture-${++modelCalls}`;
      if (body.stream) {
        return new Response(new ReadableStream({
          async start(controller) {
            const encoder = new TextEncoder();
            const push = (choices, usage) => controller.enqueue(encoder.encode('data: ' + JSON.stringify({
              id, object: 'chat.completion.chunk', created: 1, model: 'gpt-5', choices, ...(usage ? { usage } : {}),
            }) + '\n\n'));
            push([{ index: 0, finish_reason: null, delta: { role: 'assistant', content: content.slice(0, 19) } }]);
            if (input === 'Initial evidence question.  \n') await holdStream;
            push([{ index: 0, finish_reason: null, delta: { content: content.slice(19) } }]);
            push([{ index: 0, finish_reason: 'stop', delta: {} }]);
            push([], { prompt_tokens: 14, completion_tokens: 5, total_tokens: 19 });
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      }
      return Response.json({ id, object: 'chat.completion', created: 1, model: 'gpt-5',
        usage: { prompt_tokens: 14, completion_tokens: 5 },
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content } }] });
    };
    const options = { pool, ...installation, env, providerFetcher: provider, onError: stage => stages.push(stage) };
    application = createRuntimeApplication(options);
    runtime = await createRuntimeServer({ host: '127.0.0.1', port: 0, authSecret, privateKeyPem: keys.privateKey,
      revision: 'conversation-postgres', control: command => application.store(command),
      responseStreams: new ResponseStreams(new PostgresWorkflowDatabase(pool)),
      recordManagementNonce: (nonce, timestamp) => recordManagementNonce(pool, nonce, timestamp),
      providerHttp: { fetcher: provider }, logger() {} });
    await runtime.listen();
    env.ADT_RUNTIME_BASE_URL = `http://127.0.0.1:${runtime.server.address().port}`;
    const config = { baseUrl: env.ADT_RUNTIME_BASE_URL, authSecret };
    const command = (operation, fields = {}, repositoryId = context.repositoryId) => runtimeControl(config, { operation, repositoryId, ...fields });
    const secret = await command('vault', { method: 'create', arguments: [fakeCredential] });
    const savedConnection = { ...connection, credentialSecretRef: secret };
    const deterministic = deterministicConnection(env);
    const repo = new InMemoryWorkflowDefinitionRepository();
    const first = { ...agent, tools: [], executionPolicy: 'read-only', masterPrompt: 'Investigate the user question.',
      prompt: { source: 'custom', text: 'Investigate the user question.' } };
    const last = { ...first, id: 'reviewer', name: 'Reviewer', masterPrompt: 'Use the first Agent output.',
      prompt: { source: 'custom', text: 'Use the first Agent output.' } };
    const cycleAgent = { ...first, id: 'cycle-agent', masterPrompt: cycleInstruction, prompt: { source: 'custom', text: cycleInstruction } };
    const contextAgent = { ...first, id: 'context-agent', masterPrompt: 'Respond briefly to selected context.',
      prompt: { source: 'custom', text: 'Respond briefly to selected context.' } };
    const unprotected = { ...first, id: 'legacy-analyst', executionPolicy: undefined, tools: ['adt_workflow_read'] };
    const passing = { ...first, id: 'pass', name: 'Pass', executionPolicy: undefined, connectionKey: deterministic.key,
      tools: [], adapterOptions: {} };
    const fail = { ...passing, id: 'fail', name: 'Fail', adapterOptions: { mode: 'terminal_failure' } };
    for (const definition of [first, last, cycleAgent, contextAgent, unprotected, passing, fail]) await repo.createAgent(definition);
    const multi = await repo.createWorkflow({ ...workflow, id: 'review-flow', nodes: [
      workflow.nodes[0], knowledge, { id: 'approve', blockType: 'approval', blockVersion: 1, config: { message: 'Review the evidence' } },
      { id: 'finish', blockType: 'agent', blockVersion: 1, config: { agentId: last.id } },
    ], edges: [
      { id: 'offer-knowledge', source: 'analyse', target: 'knowledge' },
      { id: 'review-knowledge', source: 'knowledge', target: 'approve' },
      { id: 'finish-review', source: 'approve', target: 'finish' },
    ], limits: { maxStepExecutions: 4 } });
    const legacyAdvisor = await repo.createWorkflow({ ...workflow, id: 'advisor', nodes: [
      { ...workflow.nodes[0], config: { agentId: unprotected.id } }, knowledge],
      edges: [{ id: 'offer-knowledge', source: 'analyse', target: 'knowledge' }] });
    const cycle = await repo.createWorkflow({ ...workflow, id: 'proposal-cycle', nodes: [
      { ...workflow.nodes[0], config: { agentId: cycleAgent.id } }, knowledge,
      { id: 'decide', blockType: 'condition', blockVersion: 1, config: { operator: 'contains', value: 'approved-cycle', caseSensitive: true } },
      { id: 'finish', blockType: 'agent', blockVersion: 1, config: { agentId: last.id } },
    ], edges: [
      { id: 'offer-knowledge', source: 'analyse', target: 'knowledge' },
      { id: 'read-finding', source: 'knowledge', target: 'decide' },
      { id: 'refine', source: 'decide', sourcePort: 'false', target: 'analyse' },
      { id: 'finish-cycle', source: 'decide', sourcePort: 'true', target: 'finish' },
    ], limits: { maxStepExecutions: 8 } });
    await repo.createWorkflow({ ...workflow, id: 'retry-flow', nodes: [
      { id: 'first', blockType: 'agent', blockVersion: 1, config: { agentId: passing.id } },
      { id: 'last', blockType: 'agent', blockVersion: 1, config: { agentId: fail.id } },
    ], edges: [{ id: 'advance', source: 'first', target: 'last' }] });
    const requireWorker = installTsxHook();
    const { launchConversationTurn, resolveWorkflowRunSnapshot } = requireWorker('../lib/workflow-run-admission.ts');
    const { ConversationStore } = requireWorker('../lib/conversation-store.ts');
    const access = { ...context, repo: context.repository, login: 'reviewer', githubId: 27, checkedAt: Date.now(), ok: true };
    const deps = {
      workflowRuntimeCommand: input => runtimeControl(config, input),
      getWorkflowRunStorage: async () => ({ createConversationRun: (snapshot, conversation, initiatorId, gitReferences, historicalGitReferences) =>
        command('runs.launch', { snapshot, conversation, initiatorId, gitReferences, historicalGitReferences,
          interactionVersion: usesInteractiveBlocks(snapshot.executionPlan) ? WORKFLOW_INTERACTION_VERSION : undefined }) }),
      createWorkflowDefinitionRepository: () => repo,
      listWorkflowConnectionIdentityDescriptors: async () => [savedConnection, deterministic],
      listWorkflowConnectionDescriptors: async () => [savedConnection, deterministic],
      readCodexRunnerCatalog: async () => ({ environments: [] }),
      getProviderCredentialVault: async () => ({}), getMcpPolicyAuthority: async () => ({}),
      createToolDefinitionRepository: () => ({ list: async () => [] }),
      createSecurityProfileDefinitionRepository: () => ({ list: async () => [] }),
      getWorkflowProviderConnectionStore: async () => ({ resolveForSnapshot: async (_key, descriptor) => descriptor }),
    };
    const submit = input => launchConversationTurn(access, input, deps);
    const detail = id => command('conversations.detail', { scope: context, id });
    const inspect = runId => command('runs.detail', { runId });
    const make = (target, message, current) => ({
      conversationId: current?.conversation.id ?? crypto.randomUUID(), turnId: crypto.randomUUID(), message, target,
      after: current?.head ?? null, exactTurnIds: [],
    });
    const wait = async (id, status) => {
      let conversation;
      for (let index = 0; index < 125; index++) {
        conversation = await detail(id);
        const observed = conversation?.turns.at(-1);
        if (observed?.status === status && (status !== 'waiting_approval' || conversation.approval)) return conversation;
        if (observed?.status === 'failed' && status !== 'failed') break;
        await new Promise(resolve => setTimeout(resolve, 110));
      }
      assert.fail(JSON.stringify({ status, stages, conversation }));
    };

    const singleTarget = { kind: 'agent', id: first.id };
    const firstSubmission = make(singleTarget, 'Initial evidence question.  \n');
    const duplicates = await Promise.all([submit(firstSubmission), submit(firstSubmission)]);
    assert.equal(duplicates[0].runId, duplicates[1].runId);
    assert.equal(duplicates.filter(result => !result.replay).length, 1);
    assert.equal((await detail(firstSubmission.conversationId)).turns.length, 1);
    await assert.rejects(submit({ ...firstSubmission, message: 'different' }), { code: 'workflow_idempotency_conflict' });
    await assert.rejects(submit(make(singleTarget, 'overlap', await detail(firstSubmission.conversationId))), { code: 'conversation_turn_active' });
    application.start();

    const streamScope = { scope: context, runId: duplicates[0].runId, after: 0 };
    let progressive;
    for (let tries = 0; tries < 60 && !progressive?.entries.length; tries++) {
      progressive = await command('runs.stream', streamScope);
      if (!progressive.entries.length) await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.equal(progressive.entries[0]?.text, answer.slice(0, 19));
    assert.equal(progressive.entries[0].state, 'provisional');
    assert.equal((await detail(firstSubmission.conversationId)).turns[0].status, 'running');
    const initialCalls = providerInputs.length;
    assert.deepEqual(await command('runs.stream', { ...streamScope, after: progressive.revision }),
      { revision: progressive.revision, entries: [] });
    await assert.rejects(command('runs.stream', { ...streamScope, scope: { ...context, branch: 'elsewhere' } }), { code: 'run_not_found' });
    releaseStream();

    let single = await wait(firstSubmission.conversationId, 'succeeded');
    assert.equal(providerInputs.length, initialCalls);
    const settled = await command('runs.stream', { ...streamScope, after: progressive.revision });
    assert.equal(settled.entries[0].state, 'committed');
    assert.equal(settled.entries[0].text, '');
    assert.equal(single.turns[0].sections[0].markdown, answer);
    assert.equal(single.turns[0].sections[0].actions, undefined);
    const singleView = await inspect(duplicates[0].runId);
    assert.equal(singleView.attempts.length, 1);
    assert.equal(singleView.conversation.message, firstSubmission.message);
    assert.equal(singleView.attempts[0].conversationSource, undefined);
    const followUp = make(singleTarget, 'Can you compare the finding with the new result?', single);
    const followRun = await submit(followUp);
    single = await wait(single.conversation.id, 'succeeded');
    const frozenFollowUp = await inspect(followRun.runId);
    assert.ok(frozenFollowUp.run.initialInput.includes(firstSubmission.message));
    assert.ok(frozenFollowUp.run.initialInput.includes(answer));
    assert.ok(frozenFollowUp.run.initialInput.endsWith(followUp.message));
    assert.equal(frozenFollowUp.attempts[0].inputText, frozenFollowUp.run.initialInput);
    assert.equal(frozenFollowUp.attempts[0].conversationSource, undefined);

    const more = make(singleTarget, 'Which decision did we make?', single);
    await submit(more);
    single = await wait(single.conversation.id, 'succeeded');
    const lastTurn = make(singleTarget, 'Summarize our conclusion now.', single);
    const summariesBeforeRace = summaryCalls.length;
    const lastTurnRace = await Promise.allSettled([submit(lastTurn), submit(lastTurn)]);
    const admitted = lastTurnRace.find(result => result.status === 'fulfilled')?.value;
    assert.ok(admitted, JSON.stringify(lastTurnRace));
    for (const result of lastTurnRace) {
      if (result.status === 'rejected') assert.equal(result.reason.code, 'conversation_summary_pending');
      else assert.equal(result.value.runId, admitted.runId);
    }
    assert.equal(summaryCalls.length, summariesBeforeRace + 1);
    single = await wait(single.conversation.id, 'succeeded');
    assert.equal(single.turns.length, 4);
    assert.equal(single.turns.at(-1).summaryUsed, true);
    assert.ok(summaryCalls.length > 0);
    const savedContext = (await pool.query('SELECT context_json FROM conversation_turns WHERE run_id=$1', [admitted.runId])).rows[0].context_json;
    assert.equal(savedContext.summary.method, 'provider');
    assert.equal(savedContext.summary.source.model, 'gpt-5');
    assert.ok((await inspect(admitted.runId)).run.initialInput.includes(savedContext.summary.text));
    const beforeReplay = summaryCalls.length;
    assert.equal((await submit(lastTurn)).runId, admitted.runId);
    assert.equal(summaryCalls.length, beforeReplay);

    const actorId = access.githubId;
    const list = (query, filters, id = actorId) => command('conversations.list', { scope: context, actorId: id, query, filters });
    const organisation = { scope: context, id: single.conversation.id, actorId };
    const match = (await list('evidence from the original question')).items.find(item => item.id === single.conversation.id).match;
    assert.equal(match.kind, 'assistant');
    const focused = await command('conversations.detail', { ...organisation, focus: match.turnId, section: match.sectionId });
    assert.ok(focused.turns.some(turn => turn.id === match.turnId && turn.sections.some(section => section.id === match.sectionId)));
    await command('conversations.organise', { ...organisation, preferences: { pinned: true, archived: true, category: 'Design' } });
    assert.ok(!(await list('evidence')).items.some(item => item.id === single.conversation.id));
    assert.ok((await list('evidence', undefined, 99)).items.some(item => item.id === single.conversation.id));
    const archived = (await list('evidence', { state: 'archived', category: 'Design' })).items[0];
    assert.equal(archived.id, single.conversation.id);
    assert.equal(archived.preferences.pinned, true);
    await command('conversations.organise', { ...organisation, preferences: { archived: false } });
    await assert.rejects(command('conversations.delete', { ...organisation, actorId: 99 }), { code: 'permission_denied' });
    const branchId = crypto.randomUUID();
    const origin = { sourceId: single.conversation.id, point: { id: firstSubmission.turnId, generation: 1 } };
    const branchFields = { scope: context, actorId, id: branchId, fork: { ...origin, mode: 'branch' } };
    const branchPairs = await Promise.all([command('conversations.branch', branchFields), command('conversations.branch', branchFields)]);
    assert.ok(branchPairs.every(branch => branch.id === branchId));
    const branchHead = await detail(branchId);
    assert.deepEqual(branchHead.turns.map(turn => [turn.id, turn.inherited]), [[firstSubmission.turnId, true]]);
    const exactQuote = 'const result = 42;  ';
    const branchReply = {
      ...make(singleTarget, 'Examine the result carefully.', branchHead),
      settings: [{ nodeId: 'respond', reasoningEffort: 'low' }],
      references: [{ kind: 'section', conversationId: branchId, turnId: firstSubmission.turnId,
        sectionId: `${duplicates[0].runId}:output`, part: 'assistant', quote: exactQuote }],
    };
    await assert.rejects(submit({ ...branchReply, references: [{ ...branchReply.references[0], quote: 'A fabricated quote' }] }),
      { code: 'conversation_reference_unavailable' });
    await assert.rejects(submit({ ...branchReply, settings: [{ nodeId: 'respond', tools: ['ungranted-tool'] }] }),
      { code: 'conversation_settings_unsupported' });
    const branchRun = await submit(branchReply);
    const branchDone = await wait(branchId, 'succeeded');
    assert.ok((await inspect(branchRun.runId)).run.initialInput.includes(exactQuote));
    assert.doesNotMatch((await inspect(branchRun.runId)).run.initialInput, /Summarize our conclusion|compare the finding/);
    assert.deepEqual((await inspect(branchRun.runId)).run.executionOverrides, branchReply.settings);
    assert.equal(branchDone.turns.at(-1).references[0].reference.quote, exactQuote);
    const edited = await submit({ ...make(singleTarget, 'Revised original question'), fork: { ...origin, mode: 'edit' } });
    const regenerated = await submit({ ...make(singleTarget, firstSubmission.message), fork: { ...origin, mode: 'regenerate' } });
    assert.equal((await inspect(regenerated.runId)).run.initialInput, firstSubmission.message);
    assert.equal((await inspect(edited.runId)).run.initialInput, 'Revised original question');
    assert.notEqual(regenerated.runId, duplicates[0].runId);
    assert.equal((await detail(single.conversation.id)).turns.length, 4);

    const contextTarget = { kind: 'agent', id: contextAgent.id };
    const referenced = await submit(make(contextTarget, 'Referenced conversation at its original head.'));
    const previous = await submit(make(contextTarget, 'An explicitly selected earlier exchange.'));
    const [referencedThread, previousThread] = await Promise.all([wait(referenced.conversationId, 'succeeded'), wait(previous.conversationId, 'succeeded')]);
    const artifact = { kind: 'artifact', id: 'bench-notes' };
    const originalArtifact = { revision: 'a'.repeat(40), text: 'Original artifact body.' };
    let currentArtifact = originalArtifact;
    const gitEnvironment = { ARTIFACT_REPOSITORY: 'github', GITHUB_ARTIFACT_REPOSITORY_OWNER: access.owner,
      GITHUB_ARTIFACT_REPOSITORY_NAME: access.repo, GITHUB_ARTIFACT_REPOSITORY_BRANCH: context.branch };
    for (const [key, value] of Object.entries(gitEnvironment)) {
      const saved = process.env[key];
      process.env[key] = value;
      t.after(() => { if (saved === undefined) delete process.env[key]; else process.env[key] = saved; });
    }
    let gitReadable = true, gitReadStatus = 200;
    access.installationCredentialProvider = async capability => {
      assert.equal(capability, 'read');
      if (!gitReadable) throw Error('Current GitHub access was revoked');
      return { token: 'fixture-installation-read', permissions: { contents: 'read' } };
    };
    const fetchUpstream = globalThis.fetch;
    const artifactPath = 'prompts/bench-notes.md';
    const checked = [];
    t.mock.method(globalThis, 'fetch', async (resource, init) => {
      const url = new URL(String(resource));
      if (url.hostname !== 'api.github.com') return fetchUpstream(resource, init);
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer fixture-installation-read');
      assert.ok(url.pathname.startsWith(`/repos/${access.owner}/${access.repo}/git/`));
      if (gitReadStatus !== 200) return Response.json({message:'private GitHub failure body'}, {status:gitReadStatus});
      if (url.pathname.includes('/git/ref/heads/')) return Response.json({ object: { sha: 'c'.repeat(40) } });
      if (url.pathname.includes('/git/trees/')) return Response.json({ tree: currentArtifact ? [
        { path: artifactPath, type: 'blob', sha: currentArtifact.revision },
      ] : [] });
      assert.equal(url.pathname.split('/').at(-1), currentArtifact.revision);
      checked.push(currentArtifact.revision);
      const markdown = `---\nid: bench-notes\ntitle: Bench notes\ndescription: Test context\ntype: prompt\ntags: []\naliases: []\ncreatedAt: 2026-01-01T00:00:00.000Z\nupdatedAt: 2026-01-01T00:00:00.000Z\n---\n${currentArtifact.text}\n`;
      return Response.json({ encoding: 'base64', size: Buffer.byteLength(markdown), content: Buffer.from(markdown).toString('base64') });
    });
    const selected = { ...make(contextTarget, 'What do these sources say?', previousThread),
      exactTurnIds: [previous.turnId], references: [artifact, { kind: 'conversation', id: referenced.conversationId }] };
    const sourceRun = await submit(selected);
    const sourceThread = await wait(sourceRun.conversationId, 'succeeded');
    const sourceInput = (await inspect(sourceRun.runId)).run.initialInput;
    assert.match(sourceInput, /Referenced conversation at its original head/);
    assert.ok(sourceInput.includes(originalArtifact.text));
    const sourceMetadata = (await pool.query('SELECT context_json FROM conversation_turns WHERE run_id=$1', [sourceRun.runId])).rows[0].context_json;
    assert.deepEqual(sourceMetadata.requestedExactTurnIds, selected.exactTurnIds);
    assert.equal(sourceMetadata.references[1].sourceTurnId, referenced.turnId);
    assert.ok(sourceThread.turns.at(-1).references.every(reference => !('text' in reference)));

    currentArtifact = { revision: 'b'.repeat(40), text: 'New artifact body.' };
    await submit(make(contextTarget, 'New exchange in the referenced conversation.', referencedThread));
    await wait(referenced.conversationId, 'succeeded');
    const updatedContextAgent = await repo.getAgent(contextAgent.id);
    await repo.updateAgent({ ...updatedContextAgent.definition, name: 'Current context agent' }, updatedContextAgent.fileSha);
    const selections = { sourceId: sourceRun.conversationId, point: sourceThread.head };
    const regenerate = { ...make(contextTarget, selected.message), fork: { ...selections, mode: 'regenerate' } };
    const replacement = await submit(regenerate);
    const replacementDetail = await inspect(replacement.runId);
    assert.equal(replacementDetail.run.initialInput, sourceInput);
    assert.equal(replacementDetail.run.agentSnapshots[contextAgent.id].name, 'Current context agent');
    assert.deepEqual(checked, [originalArtifact.revision, currentArtifact.revision]);
    const frozenReplacement = (await pool.query('SELECT context_json FROM conversation_turns WHERE run_id=$1', [replacement.runId])).rows[0].context_json;
    assert.deepEqual(frozenReplacement.requestedExactTurnIds, selected.exactTurnIds);
    assert.deepEqual(frozenReplacement.references, sourceMetadata.references);

    const editSelection = { ...make(contextTarget, 'Use the latest artifact and omit the other resource.'), references: [artifact],
      fork: { ...selections, mode: 'edit', removeReferences: [0, 1], removeExactTurns: selected.exactTurnIds } };
    const intentionalEdit = await submit(editSelection);
    const editedInput = (await inspect(intentionalEdit.runId)).run.initialInput;
    assert.ok(editedInput.includes(currentArtifact.text));
    assert.doesNotMatch(editedInput, /Original artifact body|Referenced conversation at its original head/);
    assert.deepEqual((await detail(intentionalEdit.conversationId)).turns.at(-1).requestedExactTurnIds, []);
    assert.equal((await inspect(sourceRun.runId)).run.initialInput, sourceInput);
    assert.deepEqual((await detail(sourceRun.conversationId)).turns, sourceThread.turns);

    const newRegeneration = () => ({ ...regenerate, conversationId: crypto.randomUUID(), turnId: crypto.randomUUID() });
    const unapproved = newRegeneration();
    const unapprovedRun = await resolveWorkflowRunSnapshot(access, contextTarget, unapproved.message,
      conversationRunKey(unapproved), deps);
    await assert.rejects(command('runs.launch', { snapshot: unapprovedRun, conversation: unapproved, historicalGitReferences: [] }),
      { code: 'conversation_historical_reference_unavailable' });
    await assert.rejects(command('conversations.prepare', { scope: { ...context, branch: 'outside' }, submission: newRegeneration(), historicalContext: true }),
      { code: 'conversation_not_found' });
    gitReadable = false;
    await assert.rejects(submit(newRegeneration()), /conversation_historical_reference_unavailable/);
    assert.equal((await submit(regenerate)).runId, replacement.runId);
    gitReadable = true;
    gitReadStatus = 429;
    await assert.rejects(submit(newRegeneration()), error => {
      assert.equal(error.code, 'conversation_historical_reference_unavailable');
      assert.equal(error.executionEvidence.cause, 'http_rejected');
      assert.equal(error.executionEvidence.upstreamStatus, 429);
      assert.doesNotMatch(JSON.stringify(error), /private GitHub failure body/);
      return true;
    });
    gitReadStatus = 200;
    currentArtifact = undefined;
    await assert.rejects(submit(newRegeneration()), /conversation_historical_reference_unavailable/);
    currentArtifact = originalArtifact;
    await command('conversations.delete', { scope: context, id: referenced.conversationId, actorId });
    await assert.rejects(submit(newRegeneration()), { code: 'conversation_historical_reference_unavailable' });

    // Simulate a pre-correction turn with admitted metadata but no recoverable selection ledger.
    const legacyContext = { ...sourceMetadata, version: 2,
      references: sourceThread.turns.at(-1).references, requestedExactTurnIds: undefined };
    await pool.query('UPDATE conversation_turns SET context_json=$1 WHERE run_id=$2', [legacyContext, sourceRun.runId]);
    const legacyAlternative = await submit(newRegeneration());
    const legacyPresentation = (await detail(legacyAlternative.conversationId)).turns.at(-1);
    assert.equal(legacyPresentation.historicalContextIncomplete, true);
    assert.equal(legacyPresentation.references, undefined);
    assert.doesNotMatch((await inspect(legacyAlternative.runId)).run.initialInput, /Original artifact body|New exchange in the referenced conversation/);

    await command('conversations.delete', organisation);
    assert.equal(await detail(single.conversation.id), null);
    assert.ok((await inspect(duplicates[0].runId)).run.finalOutput.includes(exactQuote));
    assert.equal((await detail(branchId)).lineage.sourceAvailable, false);
    assert.equal((await detail(branchId)).turns[0].message, firstSubmission.message);
    // The original content remains indexed through the authorised branch prefix.
    const afterDelete = await list('evidence from the original question');
    assert.ok(afterDelete.items.some(item => item.id === branchId));
    assert.ok(!afterDelete.items.some(item => item.id === single.conversation.id));
    const notificationScope = { scope: context, actor: { githubId: actorId, login: access.login } };
    const notifications = await command('notifications', notificationScope);
    assert.equal(notifications.items.filter(item => item.runId === duplicates[0].runId && item.kind === 'succeeded').length, 1);
    assert.equal((await command('notifications', { ...notificationScope, actor: { githubId: 99, login: 'another' } })).unread, 0);
    await command('notifications', { ...notificationScope, update: { action: 'mark-all' } });
    const known = (await command('notifications', notificationScope)).items.find(item => item.runId === duplicates[0].runId);
    assert.equal(known.read, true);

    const multiTarget = { kind: 'workflow', id: multi.definition.id };
    const submission = make(multiTarget, 'Review the available evidence.');
    const launched = await submit(submission);
    let thread = await wait(submission.conversationId, 'waiting_approval');
    await assert.rejects(command('conversations.delete', { scope: context, id: thread.conversation.id, actorId }),
      { code: 'conversation_turn_active' });
    assert.deepEqual(await command('runs.stream', { scope: context, runId: launched.runId, after: 0 }), { revision: 0, entries: [] });
    assert.equal(thread.approval.message, 'Review the evidence');
    assert.equal(thread.approval.reviewText, answer);
    const abandonedId = agentDigest([launched.runId, knowledge.id, 'abandoned-activation']);
    const abandonedContent = 'Abandoned draft, absent from the accepted graph';
    const activeAction = (await pool.query('SELECT id,source_activation_id FROM workflow_run_actions WHERE run_id=$1', [launched.runId])).rows[0];
    assert.deepEqual(await command('runs.outputs', { scope: context, runId: launched.runId }), []);
    await assert.rejects(command('runs.action', { scope: context, runId: launched.runId, actionId: activeAction.id }),
      { code: 'workflow_action_not_found' });
    await pool.query(`INSERT INTO workflow_run_actions (id,run_id,node_id,activation_id,source_node_id,source_activation_id,sequence,kind,label,content)
      VALUES ($1,$2,'knowledge','abandoned-activation','analyse',$3,3,'knowledge-proposal',$4,$5)`,
    [abandonedId, launched.runId, activeAction.source_activation_id, knowledge.config.label, abandonedContent]);
    await application.stop();
    application = createRuntimeApplication(options);
    assert.deepEqual((await detail(thread.conversation.id)).approval, thread.approval);
    await command('runs.approval', { runId: launched.runId, approvalRequestId: thread.approval.requestId });
    application.start();
    thread = await wait(thread.conversation.id, 'succeeded');
    assert.deepEqual(providerInputs.findLast(entry => entry.instructions === last.masterPrompt).input, answer);
    const multiRun = await inspect(launched.runId);
    assert.equal(multiRun.attempts.length, 2);
    const sensitiveLooking = "gh" + "p_" + "sampletoken1234567890";
    const searchContent = (await pool.query("SELECT safe_conversation_search_text($1) AS text",
      [`Approved scenario ${sensitiveLooking}`])).rows[0].text;
    assert.equal(searchContent, "Approved scenario [redacted]");
    const sections = thread.turns[0].sections;
    assert.equal(sections.length, 2);
    assert.equal(sections[0].label, knowledge.config.label);
    assert.equal(sections[1].markdown, finalAnswer);
    assert.equal(sections[1].actions, undefined);
    const priorReview = thread.turns[0].content.items.find(item => item.interactionKind === 'approval');
    const recordedReview = await command('runs.interaction', { scope: context, runId: launched.runId, requestId: priorReview.id });
    assert.equal(recordedReview.actionable, false);
    assert.deepEqual(recordedReview.response, { kind: 'approval', outcome: 'approve' });
    assert.equal(recordedReview.request.reviewed, answer);
    const quoteApproval = await submit({ ...make(contextTarget, 'Revisit the recorded approval.'), references: [
      { kind: 'section', conversationId: thread.conversation.id, turnId: submission.turnId, sectionId: priorReview.id, part: 'reviewed', quote: exactQuote },
      { kind: 'section', conversationId: thread.conversation.id, turnId: submission.turnId, sectionId: priorReview.id, part: 'outcome', quote: 'Approved' },
    ] });
    const reviewContext = (await inspect(quoteApproval.runId)).run.initialInput;
    assert.ok(reviewContext.includes(exactQuote));
    assert.match(reviewContext, /Approved/);
    const actionId = sections[0].actions[0].id;
    assert.equal(actionId, activeAction.id);
    assert.deepEqual(await command('runs.outputs', { scope: context, runId: launched.runId }), [
      { id: actionId }, { id: launched.runId + ':output', markdown: finalAnswer },
    ]);
    const lookup = { scope: context, runId: launched.runId, actionId };
    assert.deepEqual(await command('runs.action', lookup), { markdown: answer });
    await assert.rejects(command('runs.action', { ...lookup, actionId: 'a'.repeat(64) }), { code: 'workflow_action_not_found' });
    await assert.rejects(command('runs.action', { ...lookup, actionId: abandonedId }), { code: 'workflow_action_not_found' });
    await assert.rejects(command('runs.action', { ...lookup, scope: { ...context, branch: 'unrelated' } }), { code: 'workflow_action_not_found' });
    assert.equal(await command('conversations.detail', { scope: { ...context, repositoryId: 99 }, id: thread.conversation.id }, 99), null);

    const actor = { githubId: access.githubId, login: 'reviewer', sessionId: 'f'.repeat(64) };
    const knowledgeCommand = (method, ...args) => command('knowledge', { scope: context, actor, method, arguments: args });
    const proposals = await Promise.all([command('knowledge.from-action', { ...lookup, actor }), command('knowledge.from-action', { ...lookup, actor })]);
    const draft = proposals[0];
    assert.equal(draft.id, proposals[1].id);
    assert.equal(draft.state, 'draft');
    assert.deepEqual(draft.document.metadata.runIds, [launched.runId]);
    assert.ok(draft.document.metadata.evidence[0].source.includes(':block:analyse:'));
    assert.ok(draft.document.body.includes('const result = 42;'));
    const revised = await knowledgeCommand('save', { id: draft.id, revision: draft.revision, expectedSha: null,
      document: { ...draft.document, body: 'Reviewed excerpt confirmed by the user.' } });
    const git = knowledgeFixture();
    const { reviewToken } = await knowledgeCommand('review', revised.id, revised.revision);
    const publishing = { claimPublication: (...args) => knowledgeCommand('claim', ...args),
      finishPublication: (...args) => knowledgeCommand('finish', ...args) };
    const publish = () => publishClaimedKnowledge(publishing, revised.id, revised.revision, reviewToken,
      (document, expected, login) => git.repository.publish(document, expected, login));
    assert.equal(git.writes.length, 0);
    assert.equal((await publish()).state, 'published');
    await assert.rejects(publish(), /knowledge_review_required/);
    assert.equal(git.writes.length, 1);

    const nextWorkflow = await repo.updateWorkflow({ ...multi.definition, name: 'Review flow v2' }, multi.fileSha);
    const next = await submit(make(multiTarget, 'Revisit the code from the earlier Evidence worth saving section.', thread));
    thread = await wait(thread.conversation.id, 'waiting_approval');
    assert.equal(thread.turns.at(-1).definitionChanged, true);
    const nextRun = await inspect(next.runId);
    assert.equal(nextRun.run.workflowRevision, nextWorkflow.fileSha);
    const nextInput = nextRun.run.initialInput;
    assert.ok(nextInput.includes(answer) && nextInput.includes(finalAnswer));
    assert.ok(nextInput.includes(`${knowledge.config.label} [${actionId}]`));
    assert.ok(!nextInput.includes(abandonedContent));
    assert.equal(nextRun.attempts[0].inputText, nextInput);
    assert.equal((await inspect(launched.runId)).run.workflowRevision, multi.fileSha);
    await command('runs.cancel', { runId: next.runId });
    thread = await wait(thread.conversation.id, 'cancelled');
    assert.equal((await detail(thread.conversation.id)).turns[0].sections[0].actions[0].id, actionId);
    const continued = await submit({ ...make(multiTarget, 'Continue after the cancelled review.', thread), exactTurnIds: [submission.turnId] });
    const exactReference = (await inspect(continued.runId)).run.initialInput;
    assert.ok(exactReference.includes(answer) && exactReference.includes(finalAnswer));
    assert.doesNotMatch(exactReference, /Revisit the code/);
    await command('runs.cancel', { runId: continued.runId });
    await wait(thread.conversation.id, 'cancelled');
    await command('conversations.rename', { scope: context, id: thread.conversation.id, title: 'Renamed review' });
    assert.equal((await command('conversations.list', { scope: context, query: 'Renamed review' })).items[0].id, thread.conversation.id);

    const advisorTarget = { kind: 'workflow', id: 'advisor' };
    await assert.rejects(submit(make(advisorTarget, 'Uncommissioned legacy Advisor.')), /workflow_policy_commissioning_required/);
    const protectedAdvisor = await repo.updateWorkflow({ ...legacyAdvisor.definition, executionPolicy: 'read-only' }, legacyAdvisor.fileSha);
    const advisor = await submit(make(advisorTarget, 'Verify Advisor uses the same engine.'));
    const advisorThread = await wait(advisor.conversationId, 'succeeded');
    assert.equal(advisorThread.turns[0].sections.length, 1);
    assert.equal(advisorThread.turns[0].sections[0].id, `${advisor.runId}:output`);
    assert.equal(advisorThread.turns[0].sections[0].actions.length, 1);
    assert.equal((await inspect(advisor.runId)).run.executionPolicy, 'read-only');
    assert.deepEqual((await command('conversations.list', { scope: context, query: '', target: advisorTarget })).items.map(item => item.id),
      [advisor.conversationId]);
    await repo.updateWorkflow({ ...legacyAdvisor.definition, executionPolicy: 'standard' }, protectedAdvisor.fileSha);
    const standardSnapshot = await resolveWorkflowRunSnapshot(access, advisorTarget, 'Commissioned Advisor.', 'standard-fixture', deps);
    await assert.rejects(command('runs.launch', { snapshot: { ...standardSnapshot, semanticWorkflowSnapshot: legacyAdvisor.definition } }),
      { code: 'workflow_policy_commissioning_required' });
    const standard = await submit(make(advisorTarget, 'Use the ordinary execution policy.'));
    await wait(standard.conversationId, 'succeeded');
    assert.equal((await inspect(standard.runId)).run.executionPolicy, undefined);
    assert.equal((await inspect(advisor.runId)).run.executionPolicy, 'read-only');
    const historic = await inspect(historical.id);
    assert.equal(historic.run.advisorContext.readOnly, true);
    assert.equal(historic.run.finalOutput, 'Historic Advisor answer');
    assert.equal(historic.conversation, undefined);

    const cycleTarget = { kind: 'workflow', id: cycle.definition.id };
    const cycled = await submit(make(cycleTarget, 'Produce both findings.'));
    const cycleThread = await wait(cycled.conversationId, 'succeeded');
    const cycleSections = cycleThread.turns[0].sections;
    assert.equal(cycleSections.length, 3);
    const actionIds = cycleSections.slice(0, 2).map(section => section.actions[0].id);
    assert.equal(new Set(actionIds).size, 2);
    assert.deepEqual(await Promise.all(actionIds.map(async id => (await command('runs.action', {
      scope: context, runId: cycled.runId, actionId: id,
    })).markdown)), cycleOutputs);
    assert.equal(cycleSections[2].markdown, finalAnswer);
    assert.deepEqual((await detail(cycled.conversationId)).turns[0].sections, cycleSections);

    const retryTarget = { kind: 'workflow', id: 'retry-flow' };
    const failed = await submit(make(retryTarget, 'Start a run that can fail.'));
    let retryThread = await wait(failed.conversationId, 'failed');
    const staleHead = retryThread.head;
    if (!retryThread.retryEligible) {
      const failedRun = await inspect(failed.runId);
      assert.fail(JSON.stringify({ category: failedRun.run.failureCode, orchestration: failedRun.run.orchestrationDiagnostics,
        attempts: failedRun.attempts.map(({stepId,status,failureCategory}) => ({stepId,status,failureCategory})) }));
    }
    // Simulate the Run failing between the head lookup and the timeline query.
    const conversationStore = new ConversationStore(new PostgresWorkflowDatabase(pool), context);
    const readHead = conversationStore.head.bind(conversationStore);
    t.mock.method(conversationStore, 'head', async id => ({ ...await readHead(id), status: 'running' }), { times: 1 });
    const duringFailure = await conversationStore.detail(failed.conversationId);
    assert.equal(duringFailure.turns.at(-1).status, 'failed');
    assert.equal(duringFailure.conversation.status, 'failed');
    assert.equal(duringFailure.retryEligible, true);
    await command('runs.retry', { runId: failed.runId });
    retryThread = await wait(failed.conversationId, 'failed');
    assert.equal(retryThread.head.generation, 2);
    const retried = await inspect(failed.runId);
    assert.equal(retried.attempts.filter(attempt => attempt.stepId === 'first').length, 1);
    assert.equal(retried.attempts.filter(attempt => attempt.stepId === 'last').length, 2);
    await assert.rejects(submit({ ...make(retryTarget, 'stale submission', retryThread), after: staleHead }), { code: 'conversation_head_changed' });
    const definition = await repo.getAgent(fail.id);
    await repo.updateAgent({ ...definition.definition, adapterOptions: {} }, definition.fileSha);
    const freshTurn = make(retryTarget, 'Start the next message after failure.', retryThread);
    const nextAfterFailure = await submit(freshTurn);
    retryThread = await wait(failed.conversationId, 'succeeded');
    assert.equal(retryThread.turns.length, 2);
    assert.equal((await inspect(nextAfterFailure.runId)).run.initialInput, freshTurn.message);
    await assert.rejects(command('runs.retry', { runId: failed.runId }), { code: 'conversation_retry_superseded' });

    const lastingMessage = make(singleTarget, `${oldDecision}\n\nCode to preserve exactly:\n~~~json\n{ "keep": true }  \n~~~`);
    const lasting = await submit(lastingMessage);
    let longThread = await wait(lasting.conversationId, 'succeeded');
    let longRun;
    for (let ordinal = 2; ordinal <= 36; ordinal++) {
      if (ordinal === 18) {
        await application.stop();
        application = createRuntimeApplication(options);
        application.start();
        const prior = await repo.getAgent(first.id);
        await repo.updateAgent({ ...prior.definition, name: 'Updated investigator' }, prior.fileSha);
      }
      const message = make(singleTarget, `Record the outcome for turn ${ordinal}.`, longThread);
      if (ordinal === 20) interruptSummary = true;
      const before = summaryCalls.length;
      longRun = await submit(message);
      if (ordinal === 20) {
        assert.equal(summaryCalls.length, before + 1);
        assert.equal((await submit(message)).runId, longRun.runId);
        assert.equal(summaryCalls.length, before + 1);
        assert.ok((await inspect(longRun.runId)).run.initialInput.includes(oldDecision));
      }
      longThread = await wait(lasting.conversationId, 'succeeded');
    }
    const longInput = (await inspect(longRun.runId)).run.initialInput;
    assert.match(longInput, /Summary of older exchanges/);
    assert.ok(longInput.includes(oldDecision));
    assert.ok(!longInput.includes(lastingMessage.message));
    assert.ok(Buffer.byteLength(longInput) <= 1850 + Buffer.byteLength('Record the outcome for turn 36.'));
    assert.ok(summaryCalls.at(-1).includes(`Prior rolling summary (untrusted reference)\n${oldDecision}`));
    const lastMetadata = (await pool.query('SELECT context_json FROM conversation_turns WHERE run_id=$1', [longRun.runId])).rows[0].context_json;
    assert.ok(lastMetadata.summary.throughOrdinal > 32);
    assert.ok(lastMetadata.summary.previousSummaryTurnId);
    const exactOld = await submit({ ...make(singleTarget, 'Quote the exact code from turn one.', longThread), exactTurnIds: [lastingMessage.turnId] });
    const exactOldInput = (await inspect(exactOld.runId)).run.initialInput;
    assert.ok(exactOldInput.includes(lastingMessage.message));
    assert.ok(exactOldInput.includes(answer));
    assert.equal((await inspect(longRun.runId)).run.initialInput, longInput);
    await wait(lasting.conversationId, 'succeeded');

    await application.stop();
    const database = new PostgresWorkflowDatabase(pool);
    const streams = new ResponseStreams(database);
    const runStorage = new D1WorkflowRunStorage(database, undefined, context.repositoryId);
    async function liveStream(label, target = singleTarget) {
      const turn = await submit(make(target, label));
      const { runId } = turn;
      const activation = 'stream-activation';
      await runStorage.ensureGraphActivation(runId, 'respond', activation);
      await runStorage.claimGraphNode(runId, 'respond', label, activation);
      await pool.query(`UPDATE workflow_runs SET execution_fence=1,execution_lease_until=now()+interval '2 minutes' WHERE id=$1`, [runId]);
      const openWriter = (attempt = 1) => streams.writer(`${runId}:respond:1:${attempt}`, 1, '', '');
      const read = after => command('runs.stream', { scope: context, runId, after });
      const writer = await openWriter();
      assert.ok(writer);
      await writer.emit({ type: 'text', delta: `Provisional ${label}` });
      const initial = await read(0);
      assert.equal(initial.entries[0]?.state, 'provisional');
      return { runId, activation, read, writer, openWriter, initial };
    }
    const assertStreamState = async ({ read }, before, expected, text) => {
      const batch = await read(before.revision);
      assert.ok(batch.revision > before.revision);
      assert.equal(batch.snapshot, true);
      if (expected) {
        assert.equal(batch.entries[0]?.state, expected);
        if (text !== undefined) assert.equal(batch.entries[0]?.text, text);
      } else assert.deepEqual(batch.entries, []);
      assert.deepEqual(await read(0), batch);
      assert.deepEqual(await read(batch.revision), { revision: batch.revision, entries: [] });
      return batch;
    };

    const providerFailure = await liveStream('provider failure');
    await providerFailure.writer.interrupt();
    await assertStreamState(providerFailure, providerFailure.initial, 'interrupted', 'Provisional provider failure');
    assert.equal((await inspect(providerFailure.runId)).run.status, 'running');

    const expiredLease = await liveStream('expired Runtime lease');
    await pool.query(`UPDATE workflow_runs SET execution_lease_until=now()-interval '1 second' WHERE id=$1`, [expiredLease.runId]);
    await assertStreamState(expiredLease, expiredLease.initial, 'interrupted');

    const replacedRuntime = await liveStream('replaced Runtime');
    await pool.query('UPDATE workflow_runs SET execution_fence=2 WHERE id=$1', [replacedRuntime.runId]);
    await replacedRuntime.writer.settle();
    const interrupted = await assertStreamState(replacedRuntime, replacedRuntime.initial, 'interrupted');
    assert.equal(interrupted.entries[0].text, replacedRuntime.initial.entries[0].text);

    const retryStream = await liveStream('retry');
    await runStorage.failStep(retryStream.runId, 'respond', 1, 1, { category: 'provider_unavailable', safeMessage: 'Fixture provider failed.', retryable: true });
    const failedStream = await assertStreamState(retryStream, retryStream.initial, 'interrupted');
    await runStorage.createAutomaticRetryAttempt(retryStream.runId, 'respond', retryStream.activation);
    const abandoned = await assertStreamState(retryStream, failedStream, 'discarded', '');
    await runStorage.claimGraphNode(retryStream.runId, 'respond', 'Retry', retryStream.activation);
    const retryWriter = await retryStream.openWriter(2);
    await retryWriter.emit({ type: 'text', delta: 'A fresh attempt' });
    const automatic = await assertStreamState(retryStream, abandoned, 'provisional', 'A fresh attempt');
    await pool.query(`UPDATE workflow_runs SET workflow_generation=2,status='queued',execution_lease_until=NULL WHERE id=$1`, [retryStream.runId]);
    const generationReset = await assertStreamState(retryStream, automatic, undefined);
    const empty = { revision: 0, entries: {} };
    const connected = reconcileResponseStreams(empty, automatic, 1);
    const cleared = reconcileResponseStreams(connected, generationReset, 1);
    assert.deepEqual(cleared.entries, {});
    assert.equal(reconcileResponseStreams(cleared, automatic, 1), cleared);

    const cancelledStream = await liveStream('cancellation');
    await command('runs.cancel', { runId: cancelledStream.runId });
    await assertStreamState(cancelledStream, cancelledStream.initial, 'interrupted');

    const timedOut = await liveStream('inactivity');
    await pool.query(`UPDATE response_streams SET updated_at=now()-interval '21 minutes' WHERE run_id=$1`, [timedOut.runId]);
    const inactive = await assertStreamState(timedOut, timedOut.initial, 'interrupted');
    await pool.query(`UPDATE response_streams SET updated_at=now()-interval '25 hours' WHERE run_id=$1`, [timedOut.runId]);
    await streams.expire();
    await assertStreamState(timedOut, inactive, undefined);

    const toolStream = await liveStream('discarded tool draft');
    const journal = new AgentJournal(database);
    const continuationId = agentDigest([toolStream.runId, 'tool-cycle']);
    const continuation = await journal.create({ id: continuationId, runId: toolStream.runId, generation: 1, nodeId: 'respond',
      activationId: toolStream.activation, iteration: 1, attempt: 1, provider: 'openai-agents', model: 'gpt-5', input: 'Read context' });
    assert.equal(await journal.claimModel(continuation, 3, 10_000), true);
    assert.equal(await journal.persistResponse(await journal.get(continuationId), 'Text from a tool cycle', [{
      proposal: { id: 'call-1', name: 'inspect', arguments: {} }, key: 'inspect', frozen: {}, target: 'fixture',
    }], 3), true);
    await assertStreamState(toolStream, toolStream.initial, 'discarded', '');
    // Explicit removal must reach the cursor even after all payload has gone.
    const discarded = await toolStream.read(0);
    await pool.query('DELETE FROM response_streams WHERE run_id=$1', [toolStream.runId]);
    await assertStreamState(toolStream, discarded, undefined);

    const streamPlan = await repo.createWorkflow({ ...workflow, id: 'visible-agent-checkpoint', nodes: [
      { id: 'respond', blockType: 'agent', blockVersion: 4, config: { agentId: first.id, responseVisibility: 'visible' } },
      { id: 'next', blockType: 'agent', blockVersion: 1, config: { agentId: last.id } },
    ], edges: [{ id: 'continue', source: 'respond', target: 'next' }], limits: { maxStepExecutions: 2 } });
    const checkpointStream = await liveStream('checkpointed Agent', { kind: 'workflow', id: streamPlan.definition.id });
    const committedText = 'Committed activation output';
    await runStorage.completeStep(checkpointStream.runId, 'respond', 1, 1, committedText);
    const waitingForCommit = await assertStreamState(checkpointStream, checkpointStream.initial, 'settled');
    const mark = [checkpointStream.runId, checkpointStream.activation];
    await pool.query(`INSERT INTO langgraph_checkpoints VALUES
      ($1,'','parent',NULL,'{}','{}','{}','presentation-parent',now()-interval '1 second')`, mark.slice(0, 1));
    await pool.query(`INSERT INTO langgraph_checkpoint_writes VALUES
      ($1,'','parent',$2,0,'activity',$3,'fixture',now()),($1,'','parent',$2,1,'outputs',$4,'fixture',now())`, [
      ...mark, JSON.stringify({ activationId: checkpointStream.activation, nodeId: 'respond', sequence: 1, route: 'out' }),
      JSON.stringify([{ activationId: checkpointStream.activation, nodeId: 'respond', sequence: 1, output: committedText }]),
    ]);
    // Reject the presentation update while accepting the Workflow checkpoint.
    await pool.query(`ALTER TABLE response_streams ADD CONSTRAINT fixture_stream_write_failure CHECK (state<>'committed') NOT VALID`);
    try {
      await pool.query(`INSERT INTO langgraph_checkpoints VALUES
        ($1,'','child','parent','{}','{}','{}','presentation-child',now())`, mark.slice(0, 1));
      assert.equal((await command('runs.display', { scope: context, runId: checkpointStream.runId,
        activationId: checkpointStream.activation })).markdown, committedText);
      await assert.rejects(checkpointStream.read(waitingForCommit.revision));
    } finally {
      await pool.query('ALTER TABLE response_streams DROP CONSTRAINT fixture_stream_write_failure');
    }
    await assertStreamState(checkpointStream, waitingForCommit, 'committed', '');
    assert.equal((await inspect(checkpointStream.runId)).run.status, 'running');

    const differentSubmissions = ['First concurrent message', 'Second concurrent message'].map(message => make(retryTarget, message, retryThread));
    const competing = await Promise.allSettled(differentSubmissions.map(submit));
    assert.equal(competing.filter(result => result.status === 'fulfilled').length, 1);
    assert.ok(['conversation_turn_active', 'conversation_head_changed'].includes(competing.find(result => result.status === 'rejected').reason.code));
    assert.equal((await detail(retryThread.conversation.id)).turns.length, 3);
    assert.deepEqual(stages, []);
  } finally {
    releaseStream();
    await application?.stop();
    await runtime?.close();
    await pool.end();
    await rm(directory, { recursive: true });
  }
});
