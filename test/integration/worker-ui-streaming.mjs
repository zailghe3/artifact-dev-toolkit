import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createFixture } from '../fixtures/worker-ui-fixture.mjs';

const runtime = Promise.withResolvers();
const revision = Promise.withResolvers();
const management = Promise.withResolvers();
const advisorSettings = Promise.withResolvers();
const incrementalTree = Promise.withResolvers();
const failingTree = Promise.withResolvers();
const scriptPath = process.argv[2];
const oauth = { code: 'fixture-oauth-code' };
const fixture = await createFixture(scriptPath, { runtimeGate: runtime.promise, managementGate: management.promise, revisionGate: revision.promise, runnerFails: true, oauth });
const request = (path, session, extraHeaders = {}) => fetch(fixture.origin + path, {
  headers: { ...(session ? { cookie: `__Host-adt_session=${session}` } : {}), 'accept-encoding': 'gzip, br', ...extraHeaders },
  redirect: 'manual',
  signal: AbortSignal.timeout(20_000),
});

const mutate = (method, path, session, origin, body) => fetch(fixture.origin + path, {
  method,
  headers: { origin, 'content-type': 'application/json', ...(session ? { cookie: `__Host-adt_session=${session}` } : {}) },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(5000),
});
const post = (...args) => mutate('POST', ...args);
const saveAdvisor = (workflowId, revision, session = fixture.session, origin = fixture.origin) =>
  mutate('PUT', '/api/advisor/settings', session, origin, { workflowId, revision });
const advisorTargetsPath = '/api/conversations/targets?view=advisor';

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
  await readThrough('System overview');
  await readThrough('Core operational health');
  await readThrough('Waiting for required observations');
  const runnerMs = await readThrough('Runner operational readiness');
  assert.match(html, /Unavailable/);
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
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    html += decoder.decode(value, { stream: true });
  }
  html += decoder.decode();

  assert.equal(fixture.calls.filter(call => call.pathname.endsWith('/access_tokens')).length, 2);
  assert.equal(fixture.calls.filter(call => call.pathname === '/v1/readiness').length, 1);
  assert.equal(fixture.calls.filter(call => call.runnerMethod === 'capabilities').length, 1);
  assert.equal(fixture.calls.filter(call => call.operation === 'runs.diagnose').length, 1);
  assert.equal(fixture.calls.filter(call => call.operation === 'runs.list').length, 1);
  assert.deepEqual(fixture.calls.filter(call => call.operation === 'permissions.check').map(call => call.permission),
    [{ repositoryId: 42, actorId: 123, role: 'operator' }]);
  assert.match(html, /Validate write, read and delete/);
  assert.equal(fixture.calls.filter(call => call.pathname.includes('/git/trees/')).length, 1);
  const revisionRequests = fixture.calls.filter(call => call.pathname.endsWith('/git/ref/heads/main')).length;
  assert.ok(revisionRequests >= 1 && revisionRequests <= 3, 'Branch observation stays within the bounded GitHub read attempts');
  assert.match(html, /Catalogue refreshed automatically/);
  assert.match(html, /Workflow storage readiness/);
  assert.ok(fixture.calls.every(call => call.method === 'GET' || call.pathname.endsWith('/access_tokens') ||
    call.pathname === '/v1/readiness' || ['runs.diagnose', 'runs.list', 'runner', 'permissions.check'].includes(call.operation)));
  assert.ok(fixture.calls.filter(call => call.operation === 'runner').every(call =>
    ['capabilities', 'authStatus', 'controlStatus', 'environments'].includes(call.runnerMethod)));
  assert.doesNotMatch(html, /mock-installation-token|mock-client-credential|BEGIN PRIVATE KEY/);

  async function observe(session = fixture.session) {
    const start = fixture.calls.length;
    const response = await request('/diagnostics', session);
    assert.equal(response.status, 200);
    return { html: await response.text(), calls: fixture.calls.slice(start) };
  }
  async function observeCatalogue() {
    const start = fixture.calls.length;
    const response = await request('/api/diagnostics/repository', fixture.session);
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.ok(fixture.calls.slice(start).every(call => !call.pathname.includes('/git/trees/') && !call.pathname.includes('/git/blobs/')));
    return result;
  }
  fixture.runner.fail = false;
  const fresh = await observe();
  assert.equal(fresh.calls.filter(call => call.pathname.includes('/git/trees/')).length, 0, 'Fresh catalogue needs no tree fetch');
  assert.doesNotMatch(fresh.html, /Catalogue refreshed automatically/);
  assert.deepEqual(fresh.calls.filter(call => call.operation === 'runner').map(call => call.runnerMethod).sort(),
    ['authStatus', 'capabilities', 'controlStatus', 'environments']);
  assert.match(fresh.html, /Fixture environment/);
  const catalogueFile = (index, version) => {
    const content = `---\nid: entry-${index}\ntitle: Entry ${index}\ntype: prompt\n---\n${version} content\n`;
    const sha = createHash('sha1').update(content).digest('hex');
    fixture.catalogue.blobs.set(sha, content);
    return { path: `prompts/entry-${index}.md`, type: 'blob', sha };
  };
  fixture.catalogue.revision = 'd'.repeat(40);
  fixture.catalogue.files = Array.from({ length: 12 }, (_, index) => catalogueFile(index, 'old'));
  const seed = await post('/api/artifacts/refresh', fixture.session, fixture.origin, { full: false });
  assert.equal(seed.status, 200);
  assert.equal((await seed.json()).cacheState, 'refreshed');
  fixture.catalogue.revision = 'b'.repeat(40);
  const changed = catalogueFile(7, 'new');
  fixture.catalogue.files[7] = changed;
  const treeStarted = Promise.withResolvers();
  fixture.catalogue.treeGate = () => { treeStarted.resolve(); return incrementalTree.promise; };
  const refreshing = observe();
  await Promise.race([treeStarted.promise, refreshing.then(() => {
    throw new Error('Diagnostics completed without starting the automatic tree read');
  })]);
  try {
    const concurrent = await observe();
    assert.match(concurrent.html, /Another Diagnostics request was refreshing the catalogue/);
    assert.match(concurrent.html, /Last observed catalogue/);
    assert.match(concurrent.html, />Check refresh status</);
    assert.ok((concurrent.html.match(/>Refresh result pending</g) ?? []).length >= 2, 'Both Artifact Library and overall status are pending');
    assert.ok(concurrent.calls.every(call => !call.pathname.includes('/git/trees/')));
    const pending = await observeCatalogue();
    assert.equal(pending.overall, 'pending');
    assert.equal(pending.cache.state, 'stale');
    assert.equal(pending.cache.revision, 'd'.repeat(40));
    assert.equal(pending.cache.refresh, 'in_progress');
    const browsing = await request('/', fixture.session);
    assert.match(await browsing.text(), /Entry 7/);
  } finally {
    incrementalTree.resolve();
    fixture.catalogue.treeGate = undefined;
  }
  const incremental = await refreshing;
  assert.match(incremental.html, /Catalogue refreshed automatically/);
  assert.match(incremental.html, /Cached artifacts<\/dt><dd>12<\/dd>/);
  assert.deepEqual(incremental.calls.filter(call => call.pathname.includes('/git/blobs/')).map(call => call.pathname.split('/').at(-1)), [changed.sha]);
  const completed = await observeCatalogue();
  assert.equal(completed.cache.refresh, 'completed');
  assert.equal(completed.cache.state, 'fresh');
  assert.equal(completed.cache.revision, 'b'.repeat(40));
  assert.notEqual(completed.overall, 'pending');
  assert.equal((await observe()).calls.filter(call => call.pathname.includes('/git/trees/')).length, 0);
  fixture.catalogue.revision = 'a'.repeat(40);
  for (let index = 0; index < 8; index++) fixture.catalogue.files[index] = catalogueFile(index, 'budgeted');
  const budgeted = await observe();
  assert.match(budgeted.html, /Catalogue refreshed automatically/);
  assert.equal(budgeted.calls.filter(call => call.pathname.includes('/git/blobs/')).length, 8);
  assert.equal(budgeted.calls.length, fresh.calls.length + 11,
    'Eight changed blobs, one tree and two HEAD checks are the only additional upstream requests');
  fixture.catalogue.revision = 'e'.repeat(40);
  fixture.catalogue.fail = true;
  const failureStarted = Promise.withResolvers();
  fixture.catalogue.treeGate = () => { failureStarted.resolve(); return failingTree.promise; };
  const failure = observe();
  await Promise.race([failureStarted.promise, failure.then(() => {
    throw new Error('Diagnostics completed without attempting the failing tree read');
  })]);
  try {
    assert.equal((await observeCatalogue()).cache.refresh, 'in_progress');
  } finally {
    failingTree.resolve();
    fixture.catalogue.treeGate = undefined;
  }
  const stale = await failure;
  assert.equal(stale.calls.filter(call => call.pathname.includes('/git/trees/')).length, 1, 'The automatic read stays single-attempt');
  assert.match(stale.html, /Automatic catalogue refresh failed/);
  assert.match(stale.html, /Last successful refresh/);
  assert.match(stale.html, /aaaaaaaaaaaa/);
  const failed = await observeCatalogue();
  assert.equal(failed.cache.refresh, 'failed');
  assert.equal(failed.cache.refreshReason, 'rate_limited');
  assert.equal(failed.cache.state, 'stale');
  assert.notEqual(failed.overall, 'pending');
  const repeated = await observe();
  assert.ok(repeated.calls.every(call => !call.pathname.includes('/git/trees/')), 'Repeated open should respect refresh cooldown');

  fixture.catalogue.revision = 'f'.repeat(40);
  fixture.catalogue.fail = false;
  fixture.catalogue.files = Array.from({ length: 9 }, (_, index) => ({
    path: `prompts/entry-${index}.md`, type: 'blob', sha: 'a'.repeat(40),
  }));
  const oversized = await observe();
  assert.match(oversized.html, /exceeds the automatic refresh budget/);
  assert.doesNotMatch(oversized.html, /Automatic catalogue refresh failed/);
  assert.ok(oversized.calls.every(call => !call.pathname.includes('/git/blobs/')), 'An oversized catalogue does not fetch blobs automatically');
  const deferred = await observeCatalogue();
  assert.equal(deferred.cache.refresh, 'deferred');
  assert.equal(deferred.cache.integrity, 'verified');

  fixture.catalogue.revision = '1'.repeat(40);
  fixture.catalogue.files = Array.from({ length: 3 }, (_, index) => catalogueFile(index, 'x'.repeat(800_000)));
  const largeRefresh = await post('/api/artifacts/refresh', fixture.session, fixture.origin, { full: true });
  assert.equal(largeRefresh.status, 200);
  assert.equal((await largeRefresh.json()).cacheState, 'refreshed');
  const largeCurrent = await observe();
  assert.match(largeCurrent.html, /Full snapshot inspection exceeded the automatic inspection limit/);
  assert.doesNotMatch(largeCurrent.html, /exceeds the automatic refresh budget|Automatic catalogue refresh failed/);
  const largeCurrentReport = await observeCatalogue();
  assert.equal(largeCurrentReport.cache.state, 'fresh');
  assert.equal(largeCurrentReport.cache.currentRevisionMatches, true);
  assert.equal(largeCurrentReport.cache.integrity, 'inspection_limited');
  assert.equal(largeCurrentReport.cache.artifactCount, undefined);
  assert.equal(largeCurrentReport.cache.refresh, undefined);
  fixture.catalogue.revision = '2'.repeat(40);
  const largeStale = await observe();
  assert.match(largeStale.html, /Full snapshot inspection exceeded the automatic inspection limit/);
  assert.match(largeStale.html, /exceeds the automatic refresh budget/);
  assert.ok(largeStale.calls.every(call => !call.pathname.includes('/git/trees/') && !call.pathname.includes('/git/blobs/')));
  const largeDeferred = await observeCatalogue();
  assert.equal(largeDeferred.cache.state, 'stale');
  assert.equal(largeDeferred.cache.reason, 'revision_mismatch');
  assert.equal(largeDeferred.cache.refresh, 'deferred');
  assert.equal(largeDeferred.cache.refreshReason, 'automatic_refresh_budget');
  const largeRebuilt = await post('/api/artifacts/refresh', fixture.session, fixture.origin, { full: false });
  assert.equal(largeRebuilt.status, 200);
  assert.equal((await largeRebuilt.json()).cacheState, 'refreshed');
  const recheckedLarge = await observeCatalogue();
  assert.equal(recheckedLarge.cache.state, 'fresh');
  assert.equal(recheckedLarge.cache.revision, '2'.repeat(40));
  assert.equal(recheckedLarge.cache.refresh, undefined);

  const staleAuthority = await observe(fixture.staleSession);
  assert.match(staleAuthority.html, /Repository authorization required/);
  assert.ok(staleAuthority.calls.every(call => !['runs.diagnose', 'runs.list', 'permissions.check'].includes(call.operation)),
    'A Diagnostics session with stale repository authority must not start execution-path checks');
  const legacy = await request('/advisor/settings', fixture.session);
  assert.ok(legacy.headers.get('location')?.includes('/settings#advisor') || (await legacy.text()).includes('/settings#advisor'));
  const settingsStart = fixture.calls.length;
  fixture.advisor.settingsGate = advisorSettings.promise;
  const settingsResponse = await request('/settings', fixture.session);
  assert.equal(settingsResponse.status, 200);
  const settingsReader = settingsResponse.body.getReader();
  const settingsDecoder = new TextDecoder();
  let configured = '';
  while (!configured.includes('Loading Advisor configuration')) {
    const { value, done } = await settingsReader.read();
    assert.equal(done, false, 'Settings must stream a loading shell while Runtime settings are pending');
    configured += settingsDecoder.decode(value, { stream: true });
  }
  assert.match(configured, /Advisor configuration/);
  assert.doesNotMatch(configured, /Repository Advisor|Configured and structurally valid/);
  assert.ok(!fixture.calls.slice(settingsStart).some(call => call.vaultMethod === 'hasCredential'));
  advisorSettings.resolve();
  while (true) {
    const { value, done } = await settingsReader.read();
    if (done) break;
    configured += settingsDecoder.decode(value, { stream: true });
  }
  configured += settingsDecoder.decode();
  assert.match(configured, /Repository Advisor/);
  assert.match(configured, /<code>advisor<\/code>/);
  assert.deepEqual(fixture.advisor.record, { settings: { workflowId: null, override: null }, revision: 0 });
  assert.match(configured, /Research Agent/);
  assert.match(configured, /Configured and structurally valid/);
  const settingsCalls = fixture.calls.slice(settingsStart).filter(call => call.hostname === 'runtime.example.test');
  assert.deepEqual(settingsCalls.map(call => [call.operation, call.vaultMethod]), [['advisor.get', undefined], ['vault', 'hasCredential']]);
  assert.equal(settingsCalls[0].method, 'POST');
  assert.equal(settingsCalls[0].pathname, '/v1/management/settings');
  assert.equal(settingsCalls[0].repositoryId, 42);
  assert.match(settingsCalls[0].requestId, /^[A-Za-z0-9_-]{32}$/);
  fixture.advisor.connectionKey = 'codex-cloud-primary';
  const disabled = await (await request('/settings', fixture.session)).text();
  assert.match(disabled, /Configured dependency unavailable/);
  assert.match(disabled, /codex-cloud-primary/);
  fixture.advisor.connectionKey = 'research-provider';
  fixture.advisor.credentialAvailable = false;
  assert.match(await (await request('/settings', fixture.session)).text(), /Configure the missing credential/);
  fixture.advisor.credentialAvailable = true;
  fixture.advisor.commissioned = false;
  assert.match(await (await request('/settings', fixture.session)).text(), /Set an explicit execution policy/);
  fixture.advisor.commissioned = true;
  assert.match(configured, /href="\/workflows\/definitions\/advisor\/edit"/);
  const targets = await (await request(advisorTargetsPath, fixture.session)).json();
  assert.deepEqual(targets.targets, [{ kind: 'workflow', id: 'advisor', name: 'Repository Advisor' }]);
  for (const [state, label] of [['missing', 'Configuration missing'], ['invalid', 'Invalid configuration'], ['unavailable', 'Configuration evidence unavailable']]) {
    fixture.advisor.state = state;
    assert.match(await (await request('/settings', fixture.session)).text(), new RegExp(label));
  }

  fixture.advisor.state = 'available';
  const saveStart = fixture.calls.length;
  const saved = await saveAdvisor('evidence-review', 0);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { workflowId: 'evidence-review', revision: 1 });
  assert.deepEqual(fixture.calls.slice(saveStart).filter(call => call.pathname === '/v1/management/settings')
    .map(call => [call.operation, call.repositoryId]), [['advisor.get', 42], ['advisor.save', 42]]);
  const staleSave = await saveAdvisor('advisor', 0);
  assert.equal(staleSave.status, 409);
  assert.equal((await staleSave.json()).code, 'advisor_settings_conflict');
  const changedAdvisor = await (await request('/settings', fixture.session)).text();
  assert.match(changedAdvisor, /<code>evidence-review<\/code>/);
  assert.match(changedAdvisor, /Configured and structurally valid/);
  assert.match(changedAdvisor, /href="\/workflows\/definitions\/evidence-review\/edit"/);
  const updatedTargets = await (await request(advisorTargetsPath, fixture.session)).json();
  assert.deepEqual(updatedTargets.targets, [{ kind: 'workflow', id: 'evidence-review', name: 'Evidence Review' }]);

  fixture.advisor.settingsAvailable = false;
  const unavailableSettingsStart = fixture.calls.length;
  const unavailableSettings = await (await request('/settings', fixture.session)).text();
  assert.match(unavailableSettings, /Advisor settings could not be loaded/);
  assert.doesNotMatch(unavailableSettings, /Repository Advisor|Evidence Review|Configured and structurally valid/);
  assert.deepEqual(fixture.calls.slice(unavailableSettingsStart).filter(call => call.hostname === 'runtime.example.test')
    .map(call => call.pathname), ['/v1/management/settings']);
  const unavailableTargets = await request(advisorTargetsPath, fixture.session);
  assert.equal(unavailableTargets.status, 502);
  assert.equal((await unavailableTargets.json()).code, 'runtime_settings_endpoint_unavailable');
  fixture.advisor.settingsAvailable = true;

  const callsBeforeRejections = fixture.calls.length;
  const runnerOperations = '/api/workflow-connections/codex-runner';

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
  for (const route of ['/api/settings/permissions', '/api/settings/knowledge']) {
    assert.equal((await request(route)).status, 401);
    assert.equal((await request(route, fixture.deniedSession)).status, 403);
  }
  assert.equal((await request(advisorTargetsPath)).status, 401);
  assert.equal((await request(advisorTargetsPath, fixture.deniedSession)).status, 403);
  assert.equal((await mutate('PUT', '/api/advisor/settings', undefined, fixture.origin, { workflowId: 'advisor', revision: 1 })).status, 401);
  assert.equal((await saveAdvisor('advisor', 1, fixture.deniedSession)).status, 403);
  assert.equal((await saveAdvisor('advisor', 1, fixture.session, 'https://other.example.test')).status, 403);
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

  // Run configured OAuth through the packaged Worker, including Next.js cookie writes and D1 session creation.
  const signIn = await request('/sign-in');
  assert.equal(signIn.status, 200);
  assert.match(await signIn.text(), /Sign in required/);
  const login = await request('/auth/github/start?returnTo=%2Fapi%2Fconversations%2Ftargets');
  assert.equal(login.status, 307);
  const authorization = new URL(login.headers.get('location'));
  assert.equal(authorization.origin + authorization.pathname, 'https://github.com/login/oauth/authorize');
  assert.equal(authorization.searchParams.get('client_id'), 'mock-client');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  const state = authorization.searchParams.get('state');
  assert.match(state, /^[0-9a-f]{64}$/);
  oauth.challenge = authorization.searchParams.get('code_challenge');
  assert.match(oauth.challenge, /^[A-Za-z0-9_-]{43}$/);
  const oauthCookies = login.headers.getSetCookie();
  assert.equal(oauthCookies.length, 3);
  for (const cookie of oauthCookies) {
    assert.match(cookie, /^__Host-adt_/);
    for (const attribute of [/;\s*Secure/i, /;\s*HttpOnly/i, /;\s*SameSite=Lax/i, /;\s*Path=\//i]) assert.match(cookie, attribute);
  }
  const callback = (callbackState, cookies) => request(
    '/auth/github/callback?' + new URLSearchParams({ state: callbackState, code: oauth.code }),
    undefined, { cookie: cookies.map(value => value.split(';')[0]).join('; ') },
  );
  const exchanges = () => fixture.calls.filter(call => call.pathname === '/login/oauth/access_token').length;
  const rejected = await callback(state.replace(/^./, char => char === '0' ? '1' : '0'), oauthCookies);
  assert.equal(new URL(rejected.headers.get('location')).searchParams.get('error'), 'invalid_state');
  assert.equal(exchanges(), 0);
  const authorised = await callback(state, oauthCookies);
  assert.equal(authorised.status, 307);
  assert.equal(new URL(authorised.headers.get('location')).pathname, '/api/conversations/targets');
  assert.equal(exchanges(), 1);
  const callbackCookies = authorised.headers.getSetCookie();
  assert.equal(callbackCookies.filter(cookie => /Max-Age=0(?:;|$)/i.test(cookie)).length, 3);
  const newSession = callbackCookies.join(';').match(/__Host-adt_session=([0-9a-f]{96})(?:;|$)/)?.[1];
  assert.ok(newSession, 'OAuth callback must create a session cookie');
  const admitted = await request(advisorTargetsPath, newSession);
  assert.equal(admitted.status, 200);
  await admitted.body?.cancel();
  console.log(`Worker UI stream passed. Shell ${shellMs} ms, Runner ${runnerMs} ms, authorization ${authMs} ms, catalogue ${catalogueMs} ms, Runtime ${runtimeMs} ms.`);
  console.log(`Diagnostics made ${fresh.calls.length} outbound calls with a fresh catalogue and ${budgeted.calls.length} at the automatic changed-blob limit.`);
} finally {
  runtime.resolve();
  revision.resolve();
  management.resolve();
  advisorSettings.resolve();
  incrementalTree.resolve();
  failingTree.resolve();
  await fixture.worker.dispose();
}
