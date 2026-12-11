import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { dirname, resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { hashSessionId, insertSession, revokeSessionId } from '../../lib/auth-session-store.ts';
import { signedHeaders } from '../../lib/adt-runtime-client.ts';
import { OLLAMA_HANDOFF_VERSION, OLLAMA_RELAY_PROTOCOL, OLLAMA_RELAY_RUNTIME, OLLAMA_RELAY_SOCKET } from '../../adt-runtime/src/ollama-browser-contract.ts';

const sessionSecret = "test-session-hash-key-".repeat(3);
const hash = value => createHash('sha256').update(value).digest('hex');
export async function ollamaRelayFixture(t, secret = 'fixture-ollama-relay-signing-secret-'.repeat(2), restored = {}) {
  const packaged = process.env.ADT_OLLAMA_WORKER_BUNDLE;
  const bundled = packaged ? undefined : await build({
    ...(restored.retentionMs ? { stdin: { resolveDir: process.cwd(), contents: `
      import worker, { OllamaBrowserRelay as Relay } from './cloudflare-worker.ts';
      export default worker;
      export class OllamaBrowserRelay extends Relay {
        get resultRetentionMs() { return ${restored.retentionMs}; }
        async fetch(request) {
          if (new URL(request.url).pathname !== '/test-expire') return super.fetch(request);
          const { id } = await request.json();
          await this.alarm();
          return Response.json(await this.ctx.storage.get('operation:' + id));
        }
      }
    ` } } : { entryPoints: ['cloudflare-worker.ts'] }),
    bundle: true, write: false, format: 'esm',
    platform: 'node', external: ['cloudflare:workers'],
    plugins: [{
      name: 'generated-next-fixture',
      setup(plugin) {
        plugin.onResolve({ filter: /\.open-next\/worker\.js$/ }, () => ({ path: 'generated', namespace: 'test-next' }));
        plugin.onLoad({ filter: /.*/, namespace: 'test-next' },
          () => ({ contents: 'export default {fetch(){return new Response("Next")}}' }));
      },
    }],
  });
  const production = JSON.parse(await readFile(new URL('../../wrangler.jsonc', import.meta.url), 'utf8'));
  const relay = production.durable_objects.bindings.find(binding => binding.name === 'OLLAMA_BROWSER_RELAY');
  assert.deepEqual(production.exports[relay.class_name], { type: 'durable-object', storage: 'sqlite' });
  const options = convertV4MiniflareOptions({
    modules: true, ...(packaged ? { scriptPath: resolve(packaged), modulesRoot: dirname(resolve(packaged)),
      assets: { directory: resolve(production.assets.directory), binding: production.assets.binding },
      kvNamespaces: ['ARTIFACT_CATALOGUE_CACHE'],
    } : { script: bundled.outputFiles[0].text }),
    compatibilityDate: production.compatibility_date, compatibilityFlags: production.compatibility_flags,
    bindings: { ADT_RUNTIME_AUTH_SECRET: secret, SESSION_SECRET: sessionSecret, ...(packaged ? { NODE_ENV: 'production' } : {}) },
    d1Databases: ["AUTH_SESSIONS_DB"],
    durableObjects: { [relay.name]: { className: relay.class_name, useSQLite: true } },
    resourcePersistencePath: restored.storage,
  });
  if (packaged) options.workers[0].config.assets.hasUserWorker = true;
  const miniflare = new Miniflare(options);
  let closed = false;
  const dispose = async () => { if (!closed) { closed = true; await miniflare.dispose(); } };
  t.after(dispose);
  const url = (await miniflare.ready).origin;
  const namespace = await miniflare.getDurableObjectNamespace('OLLAMA_BROWSER_RELAY');
  const binding = restored.binding ?? { version: 1, id: crypto.randomUUID(), actorId: 41, repositoryId: 101 };
  const owner = restored.owner ?? { actorId: binding.actorId, repositoryId: binding.repositoryId, session: randomBytes(48).toString('hex'), secret: randomBytes(32).toString('hex') };
  const database = await miniflare.getD1Database("AUTH_SESSIONS_DB");
  const schema = await readFile(new URL('../../migrations/0002_rebuild_auth_sessions.sql', import.meta.url), 'utf8');
  await database.batch(schema.split(';').map(statement => statement.trim()).filter(Boolean).map(statement => database.prepare(statement)));
  await insertSession(database, sessionSecret, { id: owner.session, githubId: owner.actorId, login: "fixture", expiresAt: Date.now() + 300_000,
    repositoryAuthorization: { state: "authorized", owner: "fixture", repo: "fixture", repositoryId: owner.repositoryId,
      installationId: 1, login: "fixture", githubId: owner.actorId, checkedAt: Date.now() } });
  const stub = namespace.get(namespace.idFromName(binding.id));
  const internal = (path, body) => stub.fetch('https://relay.internal/' + path, { method: 'POST', body: JSON.stringify(body) });
  async function register(reconnect = false, context = owner) {
    const ticket = randomBytes(32).toString('hex');
    const response = await internal('register', { ...context, session: await hashSessionId(context.session, sessionSecret), secret: hash(context.secret), ticket: hash(ticket), reconnect });
    return { ticket, ...(await response.json()) };
  }
  async function connect(ticket, cookie = owner.session, origin = url) {
    return miniflare.dispatchFetch(url + OLLAMA_RELAY_SOCKET, {
      headers: { upgrade: 'websocket', origin, cookie: '__Host-adt_session=' + cookie,
        'sec-websocket-protocol': OLLAMA_RELAY_PROTOCOL + ', ' + binding.id + '.' + ticket },
    });
  }
  async function request(command, nonce = crypto.randomUUID(), extra = {}) {
    const body = JSON.stringify({ binding, handoffVersion: OLLAMA_HANDOFF_VERSION, ...command });
    const headers = await signedHeaders(secret, 'POST', OLLAMA_RELAY_RUNTIME, body, nonce);
    return miniflare.dispatchFetch(url + OLLAMA_RELAY_RUNTIME, { method: 'POST', headers: { ...headers, ...extra }, body });
  }
  const disconnect = async () => internal('disconnect', { ...owner,
    session: await hashSessionId(owner.session, sessionSecret), secret: hash(owner.secret) });
  return { url, secret, binding, owner, internal, register, connect, request, disconnect, dispose,
    revoke: () => revokeSessionId(database, sessionSecret, owner.session) };
}

export function relayMessages(socket) {
  const messages = [];
  socket.accept();
  socket.addEventListener('message', event => messages.push(JSON.parse(event.data)));
  return async () => {
    for (let poll = 0; poll < 300; poll++) {
      if (messages.length) return messages.shift();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('No WebSocket message arrived.');
  };
}
