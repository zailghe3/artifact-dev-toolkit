import { createCipheriv, createHash, createHmac, generateKeyPairSync, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../../', import.meta.url));
const require = createRequire(root + '/package.json');
const { Miniflare, convertV4MiniflareOptions, Response } = require('miniflare');
const config = JSON.parse(await readFile(resolve(root, 'wrangler.jsonc'), 'utf8'));
const runnerRelease = require(root + '/codex-runner/release.json');
const runtimeRelease = require(root + '/adt-runtime/release.json');

export async function createFixture(scriptPath, {
  runtimeGate, managementGate, revisionGate, runtimeDelay = 0, runnerFails = false, advisorState = "available", fileRuntime,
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
  const advisor = { state: advisorState, connectionKey: "research-provider", credentialAvailable: true, commissioned: true };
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
  const advisorAgent = {
    schemaVersion: 2, id: 'research', name: 'Research Agent', description: '', status: 'draft',
    executionPolicy: 'read-only', connectionKey: 'research-provider',
    prompt: { source: 'custom', text: 'Summarise findings.' }, adapterOptions: {},
  };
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
      if (hostname === 'runtime.example.test' && pathname === '/v1/management/control') {
        const command = await request.json();
        call.operation = command.operation;
        call.runnerMethod = command.operation === 'runner' ? command.method : undefined;
        call.vaultMethod = command.operation === 'vault' ? command.method : undefined;
        const wire = result => Response.json({ protocolVersion: 'adt-runtime-v1', ok: true, result });
        if (command.operation === 'runs.list') return wire([]);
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
        if (fileRuntime && pathname === "/repos/fixture-owner/fixture-repository")
          return Response.json({ id: 42, name: "fixture-repository", owner: { login: "fixture-owner" } });
        if (fileRuntime && pathname === "/repos/fixture-owner/fixture-repository/installation") return Response.json({ id: 61 });
        if (fileRuntime && pathname.endsWith("/contents/agents/research.agent.json"))
          return file({ ...advisorAgent, connectionKey: "deterministic-test", executionPolicy: undefined });
        if (pathname.endsWith('/access_tokens')) {
          const input = await request.json();
          return Response.json({ token: 'mock-installation-token', expires_at: new Date(Date.now() + 60000).toISOString(), permissions: input.permissions });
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
          return Response.json(advisor.state === 'missing' ? [] : [{ name: 'advisor.workflow.json', path: 'workflows/advisor.workflow.json' }]);
        }
        if (pathname.endsWith('/contents/workflows/advisor.workflow.json')) {
          return file(advisor.state === 'invalid' ? { invalid: true } : { ...advisorDefinition, executionPolicy: advisor.commissioned ? 'read-only' : undefined });
        }
        if (pathname.endsWith('/contents/agents')) return Response.json([{ name: 'research.agent.json', path: 'agents/research.agent.json' }]);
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
      if (fileRuntime && id === session) {
        const key = createHmac("sha256", sessionSecret).update("adt-web-session:v1:github-oauth-encryption").digest();
        const iv = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        const encrypted = Buffer.concat([cipher.update("fixture-github-user-token"), cipher.final(), cipher.getAuthTag()]);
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
