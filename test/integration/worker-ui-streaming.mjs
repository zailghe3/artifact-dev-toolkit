import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createFixture } from '../fixtures/worker-ui-fixture.mjs';

const runtime = Promise.withResolvers();
const revision = Promise.withResolvers();
const management = Promise.withResolvers();
const scriptPath = process.argv[2];
const fixture = await createFixture(scriptPath, { runtimeGate: runtime.promise, managementGate: management.promise, revisionGate: revision.promise, runnerFails: true });
const request = (path, session, extraHeaders = {}) => fetch(fixture.origin + path, {
  headers: { ...(session ? { cookie: `__Host-adt_session=${session}` } : {}), 'accept-encoding': 'gzip, br', ...extraHeaders },
  redirect: 'manual',
  signal: AbortSignal.timeout(20_000),
});

try {
  for (const [session, destination] of [[undefined, '/sign-in'], [fixture.deniedSession, '/access-denied']]) {
    const response = await request('/diagnostics', session);
    const body = await response.text();
    assert.ok(response.headers.get('location')?.startsWith(destination) || body.includes(destination), 'Protected route must redirect');
    assert.doesNotMatch(body, /Runner operational readiness|Artifact repository revision|fixture-user/);
    const settings = await request('/settings', session);
    const settingsBody = await settings.text();
    assert.ok(settings.headers.get('location')?.startsWith(destination) || settingsBody.includes(destination));
    assert.doesNotMatch(settingsBody, /Repository Advisor|Research Agent/);
  }
  assert.equal(fixture.calls.length, 0, 'Authorization must precede observations');
  await (await request('/diagnostics', fixture.session, { rsc: '1', 'next-router-prefetch': '1' })).text();
  assert.equal(fixture.calls.length, 0, 'Prefetch must not start diagnostics');

  const start = performance.now();
  const response = await request('/diagnostics', fixture.session);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('cache-control'), /no-store/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let html = '';
  const readThrough = async marker => {
    while (!html.includes(marker)) {
      const { value, done } = await reader.read().catch(error => {
        throw new Error(`Worker stream stalled while waiting for ${marker} after ${html.length} characters`, { cause: error });
      });
      assert.equal(done, false, `Stream ended before ${marker}`);
      html += decoder.decode(value, { stream: true });
    }
    return Math.round(performance.now() - start);
  };

  const shellMs = await readThrough('Diagnostics &amp; maintenance');
  await readThrough('Overall health');
  assert.match(html, /Waiting for required observations/);
  const runnerMs = await readThrough('Runner operational readiness');
  assert.match(html, /Needs attention/);
  assert.doesNotMatch(html, />Infrastructure readiness</);
  const authMs = await readThrough('>Repository access<');
  // The authorization observation can reach the browser while branch revision is waiting.
  assert.doesNotMatch(html, />Catalogue health</);
  revision.resolve();
  const catalogueMs = await readThrough('Catalogue health');
  assert.ok(fixture.calls.some(call => call.pathname === '/v1/readiness'), 'Runtime started while the repository and Runner checks were in progress');
  await delay(600);
  runtime.resolve();
  const runtimeMs = await readThrough('Infrastructure readiness');
  await readThrough('Checking Runtime execution path');
  assert.ok(fixture.calls.some(call => call.operation === 'runs.diagnose'));
  management.resolve();
  await readThrough('Management API readiness');
  await readThrough('Workflow storage readiness');
  while (!(await reader.read()).done) { /* Drain the response before inspecting observations. */ }

  assert.equal(fixture.calls.filter(call => call.pathname.endsWith('/access_tokens')).length, 2);
  assert.equal(fixture.calls.filter(call => call.pathname === '/v1/readiness').length, 1);
  assert.equal(fixture.calls.filter(call => call.runnerMethod === 'capabilities').length, 1);
  assert.equal(fixture.calls.filter(call => call.operation === 'runs.diagnose').length, 1);
  assert.equal(fixture.calls.filter(call => call.operation === 'runs.list').length, 1);
  assert.equal(fixture.calls.filter(call => call.pathname.includes('/git/trees/')).length, 1);
  const revisionRequests = fixture.calls.filter(call => call.pathname.endsWith('/git/ref/heads/main')).length;
  assert.ok(revisionRequests >= 1 && revisionRequests <= 3, 'Branch observation stays within the bounded GitHub read attempts');
  assert.match(html, /Catalogue refreshed automatically/);
  assert.match(html, /Workflow storage readiness/);
  assert.ok(fixture.calls.every(call => call.method === 'GET' || call.pathname.endsWith('/access_tokens') ||
    call.pathname === '/v1/readiness' || ['runs.diagnose', 'runs.list', 'runner'].includes(call.operation)));
  assert.ok(fixture.calls.filter(call => call.operation === 'runner').every(call =>
    ['capabilities', 'authStatus', 'controlStatus', 'environments'].includes(call.runnerMethod)));
  assert.doesNotMatch(html, /mock-installation-token|mock-client-credential|BEGIN PRIVATE KEY/);

  async function observe(session = fixture.session) {
    const start = fixture.calls.length;
    const response = await request('/diagnostics', session);
    assert.equal(response.status, 200);
    return { html: await response.text(), calls: fixture.calls.slice(start) };
  }
  fixture.runner.fail = false;
  const fresh = await observe();
  assert.equal(fresh.calls.filter(call => call.pathname.includes('/git/trees/')).length, 0, 'Fresh catalogue needs no tree fetch');
  assert.doesNotMatch(fresh.html, /Catalogue refreshed automatically/);
  assert.deepEqual(fresh.calls.filter(call => call.operation === 'runner').map(call => call.runnerMethod).sort(),
    ['authStatus', 'capabilities', 'controlStatus', 'environments']);
  assert.match(fresh.html, /Fixture environment/);
  fixture.catalogue.revision = 'e'.repeat(40);
  fixture.catalogue.fail = true;
  const stale = await observe();
  assert.equal(stale.calls.filter(call => call.pathname.includes('/git/trees/')).length, 3, 'Refresh uses bounded GitHub retries');
  assert.match(stale.html, /Automatic catalogue refresh failed/);
  assert.match(stale.html, /Last successful refresh/);
  assert.match(stale.html, /cccccccccccc/);
  const repeated = await observe();
  assert.ok(repeated.calls.every(call => !call.pathname.includes('/git/trees/')), 'Repeated open should respect refresh cooldown');

  fixture.catalogue.revision = 'f'.repeat(40);
  fixture.catalogue.fail = false;
  fixture.catalogue.files = Array.from({ length: 9 }, (_, index) => ({
    path: `prompts/entry-${index}.md`, type: 'blob', sha: 'a'.repeat(40),
  }));
  const oversized = await observe();
  assert.match(oversized.html, /exceeds the automatic refresh budget/);
  assert.ok(oversized.calls.every(call => !call.pathname.includes('/git/blobs/')), 'An oversized catalogue does not fetch blobs automatically');

  const staleAuthority = await observe(fixture.staleSession);
  assert.match(staleAuthority.html, /Repository authorization required/);
  assert.ok(staleAuthority.calls.every(call => !['runs.diagnose', 'runs.list'].includes(call.operation)),
    'A Diagnostics session with stale repository authority must not start execution-path checks');
  const legacy = await request('/advisor/settings', fixture.session);
  assert.ok(legacy.headers.get('location')?.includes('/settings#advisor') || (await legacy.text()).includes('/settings#advisor'));
  const configured = await (await request('/settings', fixture.session)).text();
  assert.match(configured, /Repository Advisor/);
  assert.match(configured, /Research Agent/);
  assert.match(configured, /href="\/workflows\/definitions\/advisor\/edit"/);
  const targets = await (await request('/api/conversations/targets?view=advisor', fixture.session)).json();
  assert.deepEqual(targets.targets, [{ kind: 'workflow', id: 'advisor', name: 'Repository Advisor' }]);
  for (const [state, label] of [['missing', 'Configuration missing'], ['invalid', 'Invalid configuration'], ['unavailable', 'Repository data unavailable']]) {
    fixture.advisor.state = state;
    assert.match(await (await request('/settings', fixture.session)).text(), new RegExp(label));
  }

  const callsBeforeRejections = fixture.calls.length;
  const runnerOperations = '/api/workflow-connections/codex-runner';
  const post = (path, session, origin, body) => fetch(fixture.origin + path, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json', ...(session ? { cookie: `__Host-adt_session=${session}` } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal((await request(`${runnerOperations}/control`)).status, 401);
  assert.equal((await request(`${runnerOperations}/control`, fixture.deniedSession)).status, 403);
  assert.equal((await post(`${runnerOperations}/control`, undefined, fixture.origin, { action: 'resume' })).status, 401);
  assert.equal((await post(`${runnerOperations}/control`, fixture.deniedSession, fixture.origin, { action: 'resume' })).status, 403);
  const crossOrigin = await post(`${runnerOperations}/control`, fixture.session, 'https://other.example.test', { action: 'emergency-stop' });
  assert.equal(crossOrigin.status, 403);
  assert.equal((await crossOrigin.json()).code, 'invalid_origin');
  assert.equal((await post(`${runnerOperations}/control`, fixture.session, fixture.origin, { action: 'stop' })).status, 400);
  assert.equal((await post(`${runnerOperations}/test`, fixture.session, 'https://other.example.test', {})).status, 403);
  assert.equal((await post('/api/workflow-connections/adt-runtime/execution-path', undefined, fixture.origin, {})).status, 401);
  assert.equal((await request('/api/diagnostics/repository/validation', fixture.deniedSession)).status, 403);
  assert.ok(fixture.calls.slice(callsBeforeRejections).every(call => call.hostname !== 'runtime.example.test'), 'Rejected operations must not reach Runtime or Runner');

  const signOut = await fetch(fixture.origin + '/sign-out', {
    method: 'POST', headers: { origin: fixture.origin, cookie: `__Host-adt_session=${fixture.session}` }, redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(signOut.status, 303);
  assert.match(signOut.headers.get('set-cookie') ?? '', /__Host-adt_session=;.*Secure/i);
  assert.equal(new URL(signOut.headers.get('location'), fixture.origin).pathname, '/');
  const revoked = await request('/diagnostics', fixture.session);
  const revokedBody = await revoked.text();
  assert.ok(revoked.headers.get('location')?.startsWith('/sign-in') || revokedBody.includes('/sign-in'));
  assert.doesNotMatch(revokedBody, /Runner operational readiness|fixture-user/);
  console.log(`Worker UI stream passed. Shell ${shellMs} ms, Runner ${runnerMs} ms, authorization ${authMs} ms, catalogue ${catalogueMs} ms, Runtime ${runtimeMs} ms.`);
} finally {
  runtime.resolve();
  revision.resolve();
  management.resolve();
  await fixture.worker.dispose();
}
