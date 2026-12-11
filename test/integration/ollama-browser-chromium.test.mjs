import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { build } from 'esbuild';

const executablePath = process.env.ADT_TEST_CHROMIUM_EXECUTABLE ?? chromium.executablePath();
test('Chromium permits local Ollama from HTTPS only when the Ollama origin policy allows it', {
  skip: !existsSync(executablePath) && 'Install Playwright Chromium or set ADT_TEST_CHROMIUM_EXECUTABLE.',
  timeout: 45_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'adt-ollama-chromium-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem');
  await promisify(execFile)('openssl', ['req','-x509','-newkey','rsa:2048','-nodes','-days','1',
    '-keyout',key,'-out',cert,'-subj','/CN=127.0.0.1']);
  const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
    import {fetchLocalOllama, loadLocalOllamaModels} from './lib/ollama-browser-client.ts';
    Object.assign(window,{fetchLocalOllama,loadLocalOllamaModels});
  ` }, bundle: true, write: false, platform: 'browser' });
  const app = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
    if (req.url === '/bridge.js') res.writeHead(200, { 'content-type': 'application/javascript' }).end(bundle.outputFiles[0].text);
    else res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><script src="/bridge.js"></script>');
  }).listen(0, '127.0.0.1');
  await once(app, 'listening');
  t.after(() => { app.closeAllConnections(); app.close(); });
  const origin = `https://127.0.0.1:${app.address().port}`;
  let cors = false;
  const requests = [];
  const ollama = createServer(async (req, res) => {
    requests.push({ method: req.method, path: req.url, origin: req.headers.origin, cookie: req.headers.cookie });
    if (cors && req.headers.origin === origin) {
      res.setHeader('access-control-allow-origin', origin);
      res.setHeader('access-control-allow-headers', 'content-type');
      res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    }
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    for await (const _ of req) { /* consume the fixture request */ }
    const value = req.url === '/api/tags' ? { models: [{ model: 'test:latest' }] }
      : req.url === '/api/show' ? { capabilities: ['completion','tools'] }
        : { done: true, message: { role: 'assistant', content: 'Local response' } };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  }).listen(0, '127.0.0.1');
  await once(ollama, 'listening');
  t.after(() => { ollama.closeAllConnections(); ollama.close(); });
  const port = ollama.address().port;
  const browser = await chromium.launch({ executablePath, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  await context.grantPermissions(['local-network-access'], { origin });
  const page = await context.newPage();
  const problems = [];
  page.on("requestfailed", request => problems.push(request.failure()?.errorText));
  page.on("console", message => { if(message.type()==="error")problems.push(message.text()); });
  await page.goto(origin);
  assert.equal(await page.evaluate(() => isSecureContext), true);
  const call = operation => page.evaluate(async ({ operation, port }) =>
    window.fetchLocalOllama(operation, port, AbortSignal.timeout(4_000)), { operation, port });
  const rejected = await call({ operation: 'tags' });
  assert.ok('error' in rejected, JSON.stringify({ rejected, problems, requests }));
  cors = true;
  assert.deepEqual(await page.evaluate(port => window.loadLocalOllamaModels(port).catch(error=>({ error: error.message })), port), ['test:latest'], JSON.stringify({ problems, requests }));
  assert.deepEqual(await call({ operation: 'show', body: { model: 'test:latest' } }),
    { status: 200, body: { capabilities: ['completion','tools'] } });
  assert.deepEqual(await call({ operation: 'chat', body: { model: 'test:latest',
    messages: [{ role: 'user', content: 'Test prompt' }], options: { num_predict: 16 }, stream: false } }),
    { status: 200, body: { done: true, message: { role: 'assistant', content: 'Local response' } } });
  assert.ok(requests.some(request => request.method === 'OPTIONS' && request.path === '/api/show'));
  assert.ok(requests.filter(request => request.origin).every(request => request.origin === origin && !request.cookie));
});
