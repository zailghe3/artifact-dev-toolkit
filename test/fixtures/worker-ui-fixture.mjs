import { createCipheriv, createHash, createHmac, generateKeyPairSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  OPERATIONAL_SETTINGS_BYTES, OPERATIONAL_SETTINGS_PATH, operationalSettingsCommandSchema, operationalSettingsFailures,
} from '../../adt-runtime/src/operational-settings-contract.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(root + '/package.json');
const { Miniflare, convertV4MiniflareOptions, Response } = require('miniflare');
const config = JSON.parse(await readFile(resolve(root, 'wrangler.jsonc'), 'utf8'));
const runnerRelease = require(root + '/codex-runner/release.json');
const runtimeRelease = require(root + '/adt-runtime/release.json');

export async function createFixture(scriptPath, {
  runtimeGate, managementGate, revisionGate, runtimeDelay = 0, runnerFails = false, advisorState = "available", fileRuntime, workflowEditor, oauth,
} = {}) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sessionSecret = randomBytes(32).toString('base64url');
  const runtimeSecret = fileRuntime?.authSecret ?? randomBytes(32).toString("base64url");
  const session = randomBytes(48).toString('hex');
  const deniedSession = randomBytes(48).toString('hex');
  const staleSession = randomBytes(48).toString('hex');
  const keyId = createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' })).digest('base64url');
  const calls = [];
  const catalogue = { revision: 'c'.repeat(40), fail: false, files: [], blobs: new Map(), treeGate: undefined };
  const runner = { fail: runnerFails };
  const advisor = { state: advisorState, connectionKey: "research-provider", credentialAvailable: true, commissioned: true,
    record: { settings: { workflowId: null, override: null }, revision: 0 }, settingsAvailable: true, settingsGate: undefined };
  const settingsNonces = new Set();
  const userToken = 'fixture-github-user-token';
  const deniedToken = 'fixture-github-denied-token';
  const installationToken = 'mock-installation-token';
  const connection = {
    schemaVersion: 1, id: 'research-provider', name: 'Research provider', runtime: 'openai-agents',
    provider: 'openai', model: 'gpt-5', credential: { source: 'adt-vault', secretRef: `sec_${'a'.repeat(43)}` },
  };
  const advisorDefinition = {
    schemaVersion: 2, id: 'advisor', name: 'Repository Advisor', description: 'Investigate and summarise project evidence.',
    status: 'draft', executionPolicy: 'read-only',
    nodes: [
      { id: 'investigate', blockType: 'agent', blockVersion: 1, config: { agentId: 'research' } },
      { id: 'present', blockType: 'display-output', blockVersion: 2, config: { label: 'Findings', presentation: { mode: 'markdown' } } },
    ],
    edges: [{ id: 'investigate-to-present', source: 'investigate', target: 'present' }],
    limits: { maxStepExecutions: 8 },
  };
  const alternativeDefinition = { ...advisorDefinition, id: 'evidence-review', name: 'Evidence Review' };
  const advisorAgent = {
    schemaVersion: 2, id: 'research', name: 'Research Agent', description: '', status: 'draft',
    executionPolicy: 'read-only', connectionKey: 'research-provider',
    prompt: { source: 'custom', text: 'Summarise findings.' }, adapterOptions: {},
  };
  let editableAgent;
  const specialist = {...advisorAgent,id:"data-specialist",name:"Data Specialist",description:"Checks workbook totals."};
  let editableWorkflow = {
    schemaVersion:2,id:"condition-editor",name:"Condition editor fixture",description:"",status:"draft",
    nodes:[
      {id:"agent",blockType:"agent",blockVersion:1,config:{agentId:"research"}},
      {id:"decision",blockType:"condition",blockVersion:1,config:{operator:"contains",value:"approved",caseSensitive:false}},
      {id:"result",blockType:"display-output",blockVersion:1,config:{label:"Result"}},
    ],
    edges:[
      {id:"agent-decision",source:"agent",target:"decision"},
      {id:"decision-true-result",source:"decision",sourcePort:"true",target:"result"},
      {id:"decision-false-result",source:"decision",sourcePort:"false",target:"result"},
    ],
    limits:{maxStepExecutions:8},
  };
  let editableLayout;
  const file = value => Response.json({
    content: Buffer.from(JSON.stringify(value)).toString('base64'), sha: 'd'.repeat(40),
  });
  const options = convertV4MiniflareOptions({
    name: 'adt-local-fixture',
    scriptPath,
    modulesRoot: dirname(scriptPath),
    modules: true,
    host: '127.0.0.1',
    port: 0,
    compatibilityDate: config.compatibility_date,
    compatibilityFlags: config.compatibility_flags,
    assets: { directory: resolve(root, config.assets.directory), binding: config.assets.binding },
    d1Databases: { AUTH_SESSIONS_DB: 'adt-local-fixture-db' },
    kvNamespaces: { ARTIFACT_CATALOGUE_CACHE: 'adt-local-fixture-cache' },
    bindings: {
      GITHUB_APP_ID: '1',
      GITHUB_APP_CLIENT_ID: 'mock-client',
      GITHUB_APP_CLIENT_SECRET: 'mock-client-credential',
      GITHUB_APP_PRIVATE_KEY: privateKey.export({ format: 'pem', type: 'pkcs8' }),
      GITHUB_ARTIFACT_REPOSITORY_OWNER: 'fixture-owner',
      GITHUB_ARTIFACT_REPOSITORY_NAME: 'fixture-repository',
      ARTIFACT_REPOSITORY: 'github',
      SESSION_SECRET: sessionSecret,
      ADT_RUNTIME_BASE_URL: 'https://runtime.example.test',
      ADT_RUNTIME_AUTH_SECRET: runtimeSecret,
      ...(fileRuntime ? { WORKFLOW_ENABLE_DETERMINISTIC_TEST_CONNECTION: "true" } : {}),
      ADT_RUNTIME_WRAPPING_PUBLIC_KEY: publicKey.export({ format: 'pem', type: 'spki' }),
      NODE_ENV: 'production',
    },
    async outboundService(request) {
      const { hostname, pathname } = new URL(request.url);
      const call = { hostname, pathname, method: request.method, at: performance.now() };
      calls.push(call);
      if (fileRuntime && hostname === "runtime.example.test" &&
        (pathname === "/v1/files" || pathname.startsWith("/v1/file-content/") || pathname === "/v1/management/control")) {
        const result = await fetch(fileRuntime.baseUrl + pathname, { method: request.method,
          headers: Object.fromEntries(request.headers), ...(request.body ? { body: request.body, duplex: "half" } : {}) });
        return new Response(result.body, { status: result.status, headers: Object.fromEntries(result.headers) });
      }
      if (hostname === 'runtime.example.test' && pathname === '/v1/readiness') {
        if (runtimeGate) await runtimeGate;
        else if (runtimeDelay) await delay(runtimeDelay);
        return Response.json({
          protocolVersion: 'adt-runtime-v1',
          capabilities: ['openai-agents', 'langgraph:graph'],
          credentialWrappingKeyId: keyId,
          credentialWrappingPublicKey: publicKey.export({ format: 'pem', type: 'spki' }),
          runtimeRevision: 'a'.repeat(40),
          runtimeReleaseRevision: runtimeRelease.releaseRevision,
        });
      }
      if (hostname === 'runtime.example.test' && pathname === OPERATIONAL_SETTINGS_PATH) {
        if (!advisor.settingsAvailable) return Response.json({}, { status: 404 });
        const raw = Buffer.from(await request.arrayBuffer());
        const nonce = request.headers.get('x-adt-nonce') ?? '';
        const timestamp = request.headers.get('x-adt-timestamp') ?? '';
        const protocolVersion = request.headers.get('x-adt-protocol') ?? '';
        const digest = createHash('sha256').update(raw).digest('base64url');
        const requestId = createHash('sha256').update(nonce).digest('base64url').slice(0, 32);
        const fail = code => Response.json({ protocolVersion: 'adt-runtime-v1', ok: false, code, requestId },
          { status: operationalSettingsFailures[code].status });
        if (raw.length > OPERATIONAL_SETTINGS_BYTES) return fail('runtime_settings_body_too_large');
        const canonical = [protocolVersion, request.method, pathname, timestamp, nonce, digest].join('\n');
        const expected = Buffer.from(createHmac('sha256', runtimeSecret).update(canonical).digest('base64url'));
        const provided = Buffer.from(request.headers.get('x-adt-signature') ?? '');
        if (!/^adt-runtime-v\d{1,3}$/.test(protocolVersion) || !/^\d{13}$/.test(timestamp) ||
          !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) || Math.abs(Date.now() - Number(timestamp)) > 300_000 ||
          request.headers.get('x-adt-content-sha256') !== digest ||
          provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
          return fail('runtime_settings_authentication_failed');
        }
        if (protocolVersion !== 'adt-runtime-v1') return fail('runtime_settings_protocol_incompatible');
        if (request.method !== 'POST') return fail('runtime_settings_request_rejected');
        let command;
        try { command = operationalSettingsCommandSchema.parse(JSON.parse(raw.toString('utf8'))); }
        catch { return fail('runtime_settings_request_rejected'); }
        if (command.repositoryId !== 42 || !['advisor.get', 'advisor.save'].includes(command.operation))
          return fail('runtime_settings_request_rejected');
        if (settingsNonces.has(nonce)) return fail('runtime_settings_replay_rejected');
        settingsNonces.add(nonce);
        Object.assign(call, { operation: command.operation, repositoryId: command.repositoryId, requestId });
        if (command.operation === 'advisor.save') {
          if (command.revision !== advisor.record.revision) return fail('advisor_settings_conflict');
          advisor.record = { settings: command.settings, revision: command.revision + 1 };
        } else if (advisor.settingsGate) {
          await advisor.settingsGate;
        }
        return Response.json({ protocolVersion, ok: true, result: advisor.record, requestId });
      }
      if (oauth && hostname === 'github.com' && pathname === '/login/oauth/access_token' && request.method === 'POST') {
        const input = await request.json();
        const challenge = createHash('sha256').update(input.code_verifier ?? '').digest('base64url');
        if (input.code !== oauth.code || challenge !== oauth.challenge ||
            input.client_id !== 'mock-client' || input.client_secret !== 'mock-client-credential') {
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        }
        return Response.json({ access_token: userToken, expires_in: 3600 });
      }
      if (hostname === 'runtime.example.test' && pathname === '/v1/management/control') {
        const command = await request.json();
        call.operation = command.operation;
        call.runnerMethod = command.operation === 'runner' ? command.method : undefined;
        call.vaultMethod = command.operation === 'vault' ? command.method : undefined;
        const wire = result => Response.json({ protocolVersion: 'adt-runtime-v1', ok: true, result });
        if (command.operation === 'permissions.check') {
          call.permission = { repositoryId: command.repositoryId, actorId: command.actorId, role: command.role };
          return wire(command.repositoryId === 42 && command.actorId === 123 && command.role === 'operator');
        }
        if (command.operation === 'runs.list') return wire([]);
        if (workflowEditor && command.operation === 'provider' && command.request?.action === 'describe') {
          return wire(command.request.connections.map(() => ({ configured: true, enabled: true })));
        }
        if (command.operation === 'vault' && command.method === 'hasCredential') {
          return wire(advisor.credentialAvailable);
        }
        if (command.operation === 'runs.diagnose') {
          if (managementGate) await managementGate;
          const requestId = createHash('sha256').update(request.headers.get('x-adt-nonce')).digest('base64url').slice(0, 32);
          const available = { status: 'available', elapsedMs: 1 };
          return Response.json({
            protocolVersion: 'adt-runtime-v1', ok: true,
            result: { postgres: available, checkpoints: available, workflow: available, broker: available },
            management: {
              requestId, stage: 'complete', result: 'ok', authenticated: true, protocolCompatible: true,
              noncePersisted: true, accepted: true, dispatched: true,
            },
          });
        }
        if (command.operation === 'conversations.list') return wire({ items: [] });
        if (command.operation === 'notifications') return wire({ items: [], unread: 0 });
        if (command.operation === 'runner' && command.repositoryId === 42) {
          if (runner.fail) return wire({ ok: false, failure: { category: 'runner_unavailable', transport: 'fetch_error', details: {} } });
          const responses = {
            capabilities: { ...runnerRelease, runnerVersion: 'b'.repeat(40), codexAvailable: true, deviceAuth: true, jobExecution: true, releaseMetadata: 'current' },
            authStatus: { connected: true },
            controlStatus: { emergencyStopped: false, updatedAt: new Date().toISOString(), hardRestart: { attempted: false, succeeded: false }, role: 'integrated', executor: null },
            environments: [{ key: 'fixture', name: 'Fixture environment', enabled: true, ready: true, sandbox: 'read-only' }],
          };
          if (Object.hasOwn(responses, command.method)) return wire({ ok: true, result: responses[command.method] });
        }
      }
      if (hostname === 'api.github.com') {
        if (oauth && pathname === '/user' && request.headers.get('authorization') === `Bearer ${userToken}`) {
          return Response.json({ id: 123, login: 'fixture-user' });
        }
        if (pathname === "/repos/fixture-owner/fixture-repository") {
          const credential = request.headers.get('authorization');
          if (credential !== `Bearer ${userToken}` && !(fileRuntime && credential === `Bearer ${installationToken}`))
            return Response.json({}, { status: 404 });
          return Response.json({ id: 42, name: "fixture-repository", owner: { login: "fixture-owner" } });
        }
        if (pathname === "/repos/fixture-owner/fixture-repository/installation") return Response.json({ id: 61 });
        if (fileRuntime && pathname.endsWith("/contents/agents/research.agent.json"))
          return file({ ...advisorAgent, connectionKey: "deterministic-test", executionPolicy: undefined });
        if (pathname.endsWith('/access_tokens')) {
          const input = await request.json();
          return Response.json({ token: installationToken, expires_at: new Date(Date.now() + 60000).toISOString(), permissions: input.permissions });
        }
        if (pathname.endsWith('/git/ref/heads/main')) {
          if (revisionGate) await revisionGate;
          return Response.json({ object: { sha: catalogue.revision } });
        }
        if (pathname.includes('/git/trees/')) {
          const response = catalogue.fail ? Response.json({}, { status: 429 })
            : Response.json({ tree: catalogue.files, truncated: false });
          await catalogue.treeGate?.();
          return response;
        }
        if (pathname.includes('/git/blobs/')) {
          const content = catalogue.blobs.get(pathname.split('/').at(-1));
          return content ? Response.json({ encoding: 'base64', content: Buffer.from(content).toString('base64') })
            : Response.json({}, { status: 404 });
        }
        if (pathname.endsWith('/contents/workflows')) {
          if (advisor.state === 'unavailable') return Response.json({}, { status: 503 });
          const ids = advisor.state === 'missing' ? [alternativeDefinition.id] : [advisorDefinition.id, alternativeDefinition.id];
          if (workflowEditor) ids.push(editableWorkflow.id);
          return Response.json(ids.map(id => ({ name: `${id}.workflow.json`, path: `workflows/${id}.workflow.json` })));
        }
        if (workflowEditor && pathname.endsWith("/contents/workflows/condition-editor.workflow.json")) {
          if (request.method === "PUT") {
            const input = await request.json();
            editableWorkflow = JSON.parse(Buffer.from(input.content,"base64").toString());
            return Response.json({content:{sha:"d".repeat(40)}});
          }
          return file(editableWorkflow);
        }
        if (workflowEditor && pathname.endsWith("/condition-editor.layout.json")) {
          if (request.method === "PUT") {
            const input = await request.json();
            editableLayout = JSON.parse(Buffer.from(input.content,"base64").toString());
            return Response.json({content:{sha:"d".repeat(40)}});
          }
          return editableLayout ? file(editableLayout) : Response.json({},{status:404});
        }
        if (pathname.endsWith('/contents/workflows/advisor.workflow.json')) {
          return file(advisor.state === 'invalid' ? { invalid: true } : { ...advisorDefinition, executionPolicy: advisor.commissioned ? 'read-only' : undefined });
        }
        if (pathname.endsWith('/contents/workflows/evidence-review.workflow.json')) return file(alternativeDefinition);
        if (pathname.endsWith('/contents/agents')) return Response.json([
          { name: 'research.agent.json', path: 'agents/research.agent.json' },
          ...(workflowEditor?[{name:'data-specialist.agent.json',path:'agents/data-specialist.agent.json'}]:[]),
        ]);
        if(workflowEditor&&pathname.endsWith("/contents/agents/data-specialist.agent.json"))return file(specialist);
        if(workflowEditor&&pathname.endsWith("/contents/agents/research.agent.json")){
          if(request.method==="PUT"){
            const input=await request.json();
            editableAgent=JSON.parse(Buffer.from(input.content,"base64").toString());
            return Response.json({content:{sha:"d".repeat(40)}});
          }
          if(editableAgent)return file(editableAgent);
        }
        if (pathname.endsWith('/contents/agents/research.agent.json')) return file({
          ...advisorAgent, connectionKey: advisor.connectionKey, executionPolicy: advisor.commissioned ? 'read-only' : undefined,
        });
        if (pathname.endsWith('/contents/connections')) return Response.json([{ type: 'file', name: 'research-provider.connection.json', path: 'connections/research-provider.connection.json' }]);
        if (pathname.endsWith('/contents/connections/research-provider.connection.json')) return file(connection);
        if (pathname.endsWith('.layout.json')) return Response.json({}, { status: 404 });
        if (pathname.includes('/contents/') || pathname.endsWith('/contents')) return Response.json([]);
      }
      return Response.json({}, { status: 404 });
    },
  });
  options.workers[0].config.assets.hasUserWorker = true;
  const worker = new Miniflare({ ...options, cf: false, logRequests: false });
  try {
    const database = await worker.getD1Database('AUTH_SESSIONS_DB');
    await database.batch((await readFile(resolve(root, 'migrations/0002_rebuild_auth_sessions.sql'), 'utf8'))
      .replace(/^--.*$/gm, '').split(';').map(statement => statement.trim()).filter(Boolean).map(statement => database.prepare(statement)));
    const now = Date.now();
    for (const [id, state] of [[session, 'authorized'], [deniedSession, 'denied'], [staleSession, 'authorized']]) {
      const signingKey = createHmac('sha256', sessionSecret).update('adt-web-session:v1:session-signature').digest('base64');
      const hash = createHmac('sha256', signingKey).update(id).digest('hex');
      await database.prepare(`INSERT INTO auth_sessions (id, github_id, login, expires_at, created_at, authorization_state,
        repository_owner, repository_name, repository_id, installation_id, authorization_checked_at)
        VALUES (?, 123, 'fixture-user', ?, ?, ?, 'fixture-owner', 'fixture-repository', 42, 61, ?)`)
        .bind(hash, now + 3_600_000, now, state, id === staleSession ? now - 3_600_000 : now).run();
      if (id === session || id === deniedSession) {
        const key = createHmac("sha256", sessionSecret).update("adt-web-session:v1:github-oauth-encryption").digest();
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const encrypted = Buffer.concat([cipher.update(id === session ? userToken : deniedToken), cipher.final(), cipher.getAuthTag()]);
        await database.prepare(`UPDATE auth_sessions SET encrypted_user_access_token=?,token_iv=?,user_access_token_expires_at=? WHERE id=?`)
          .bind(encrypted.toString("base64"), iv.toString("base64"), now + 3_600_000, hash).run();
      }
    }
    // OpenNext opts out of Miniflare's buffering HTTP compression on localhost.
    const origin = new URL(await worker.ready);
    origin.hostname = 'localhost';
    return { worker, session, deniedSession, staleSession, calls, catalogue, advisor, runner, origin: origin.origin };
  } catch (error) {
    await worker.dispose();
    throw error;
  }
}
