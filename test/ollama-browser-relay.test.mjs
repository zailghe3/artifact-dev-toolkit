import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ollamaRelayFixture, relayMessages } from './support/ollama-relay-fixture.mjs';

const model = 'local:latest';
const chat = { operation: 'chat', body: { model, messages: [{ role: 'user', content: 'hello' }],
  stream: false, options: { num_predict: 32 } } };
const wire = async response => (await response.json()).state;
const send = (socket, message) => socket.send(JSON.stringify(message));
const submit = (runId, id, startedAt = Date.now()) => ({
  action: 'submit', runId, id, startedAt, deadline: startedAt + 180_000, request: chat,
});
const createSocket = async (fixture, reconnect) => {
  const registration = await fixture.register(reconnect);
  assert.equal(registration.state, 'admitted');
  const response = await fixture.connect(registration.ticket);
  assert.equal(response.status, 101);
  assert.equal(response.headers.get('sec-websocket-protocol'), 'adt-ollama-v1');
  const socket = response.webSocket, next = relayMessages(socket);
  send(socket, { type: 'ready', models: [model] });
  assert.deepEqual(await next(), { type: 'ready' });
  return { socket, next };
};

test('Worker authenticates upgrades and Runtime authority, and the SQLite relay fences operations and result handoff', async t => {
  const fixture = await ollamaRelayFixture(t);
  const registration = await fixture.register();
  assert.equal(registration.state, 'admitted');
  assert.equal((await fixture.connect(registration.ticket, undefined, 'https://unrelated.example')).status, 403);
  assert.equal((await fixture.connect(registration.ticket, '00'.repeat(48))).status, 403);
  const first = await fixture.connect(registration.ticket);
  assert.equal(first.status, 101);
  assert.equal((await fixture.connect(registration.ticket)).status, 403);
  const socket = first.webSocket, next = relayMessages(socket);
  const runId = crypto.randomUUID(), otherRun = crypto.randomUUID();
  const admit = { action: 'admit', runId, models: [model] };
  assert.equal(await wire(await fixture.request(admit)), 'unavailable');
  send(socket, { type: 'ready', models: [model] });
  assert.deepEqual(await next(), { type: 'ready' });
  assert.equal((await fixture.request(admit, crypto.randomUUID(), { origin: fixture.url })).status, 401);
  assert.equal((await fixture.request(admit, crypto.randomUUID(), { 'x-adt-signature': 'invalid' })).status, 401);
  for (const binding of [
    { ...fixture.binding, actorId: 42 }, { ...fixture.binding, repositoryId: 102 }, { ...fixture.binding, id: crypto.randomUUID() },
  ]) assert.notEqual(await wire(await fixture.request({ ...admit, binding })), 'admitted');
  assert.equal(await wire(await fixture.request({ ...admit, models: ['missing'] })), 'model_unavailable');
  const nonce = crypto.randomUUID();
  assert.equal(await wire(await fixture.request(admit, nonce)), 'admitted');
  assert.equal(await wire(await fixture.request(admit, nonce)), 'denied');
  assert.equal(await wire(await fixture.request({ ...admit, runId: otherRun })), 'admitted');
  const firstSubmit = submit(runId, 'a'.repeat(64)), secondSubmit = submit(otherRun, 'b'.repeat(64));
  assert.equal(await wire(await fixture.request(firstSubmit)), 'sent');
  assert.equal(await wire(await fixture.request(firstSubmit)), 'sent');
  assert.equal(await wire(await fixture.request({ ...firstSubmit, runId: otherRun })), 'denied');
  assert.equal(await wire(await fixture.request(secondSubmit)), 'sent');
  const a = await next(), b = await next();
  assert.equal(a.type, 'dispatch');
  assert.deepEqual(a.request, chat);
  assert.equal(b.id, secondSubmit.id);
  const outcome = { status: 200, body: { done: true, message: { role: 'assistant', content: 'answer' }, eval_count: 1 } };
  send(socket, { type: 'result', id: a.id, generation: a.generation, result: outcome });
  assert.equal(await wire(await fixture.request({ action: 'collect', runId, id: a.id })), 'sent');
  send(socket, { type: 'accept', id: a.id, generation: a.generation });
  assert.deepEqual(await next(), { type: 'execute', id: a.id, generation: a.generation });
  send(socket, { type: 'result', id: a.id, generation: a.generation, result: outcome });
  const collect = { action: 'collect', runId, id: a.id };
  assert.deepEqual(await (await fixture.request(collect)).json(), { state: 'collected', result: outcome });
  assert.equal(await wire(await fixture.request(collect)), 'uncertain');
  assert.equal(await wire(await fixture.request(firstSubmit)), 'uncertain');
  assert.equal(await wire(await fixture.request({ action: 'cancel', runId: otherRun })), 'cancelled');
  assert.deepEqual(await next(), { type: 'cancel', id: b.id, generation: b.generation });
  send(socket, { type: 'accept', id: b.id, generation: b.generation });
  assert.equal(await wire(await fixture.request({ action: 'collect', runId: otherRun, id: b.id })), 'cancelled');
  socket.close(1000);
});

test('Same bridge reconnects with a new generation and never reruns an accepted local request', async t => {
  const fixture = await ollamaRelayFixture(t);
  const first = await createSocket(fixture);
  const runId = crypto.randomUUID(), admitted = { action: 'admit', runId, models: [model] };
  assert.equal(await wire(await fixture.request(admitted)), 'admitted');
  const accepted = submit(runId, 'a'.repeat(64));
  const unaccepted = submit(runId, 'b'.repeat(64));
  assert.equal(await wire(await fixture.request(accepted)), 'sent');
  const a = await first.next();
  send(first.socket, { type: 'accept', id: a.id, generation: a.generation });
  assert.equal((await first.next()).type, 'execute');
  assert.equal(await wire(await fixture.request(unaccepted)), 'sent');
  await first.next();
  assert.equal((await fixture.register(true, { ...fixture.owner, secret: '23'.repeat(32) })).state, 'denied');
  assert.equal((await fixture.register(true, { ...fixture.owner, actorId: 42 })).state, 'denied');
  assert.equal((await fixture.register(true, { ...fixture.owner, repositoryId: 102 })).state, 'denied');
  first.socket.close(1000);
  const second = await createSocket(fixture, true);
  assert.equal(await wire(await fixture.request(accepted)), 'uncertain');
  assert.equal(await wire(await fixture.request(unaccepted)), 'sent');
  const retry = await second.next();
  assert.equal(retry.id, unaccepted.id);
  assert.notEqual(retry.generation, a.generation);
  const fresh = submit(runId, 'c'.repeat(64));
  assert.equal(await wire(await fixture.request(fresh)), 'sent');
  const c = await second.next();
  assert.notEqual(c.generation, a.generation);
  send(second.socket, { type: 'accept', id: c.id, generation: a.generation });
  assert.equal(await wire(await fixture.request({ action: 'status', runId, id: c.id })), 'sent');
  await fixture.disconnect();
  assert.equal((await fixture.register(true)).state, 'denied');
  const waiting = submit(runId, 'd'.repeat(64));
  assert.equal(await wire(await fixture.request(waiting)), 'waiting');
  const expired = submit(runId, 'e'.repeat(64), Date.now() - 61_000);
  assert.equal(await wire(await fixture.request(expired)), 'not_dispatched');
});


test('Relay restart retains a result for one handoff and fences an accepted operation without a socket', async t => {
  const storage = await mkdtemp(join(tmpdir(), 'adt-ollama-relay-test-'));
  const fixture = await ollamaRelayFixture(t, undefined, { storage });
  const { socket, next } = await createSocket(fixture);
  const runId = crypto.randomUUID();
  assert.equal(await wire(await fixture.request({ action: 'admit', runId, models: [model] })), 'admitted');
  const finished = submit(runId, 'a'.repeat(64));
  const pending = submit(runId, 'b'.repeat(64));
  for (const request of [finished, pending]) {
    assert.equal(await wire(await fixture.request(request)), 'sent');
    const { id, generation } = await next();
    send(socket, { type: 'accept', id, generation });
    assert.equal((await next()).type, 'execute');
    if (id === finished.id) send(socket, { type: 'result', id, generation,
      result: { status: 200, body: { done: true, message: { role: 'assistant', content: 'complete' } } } });
  }
  assert.equal(await wire(await fixture.request({ action: 'status', runId, id: finished.id })), 'complete');
  await fixture.dispose();
  const replacement = await ollamaRelayFixture(t, fixture.secret, { storage, owner: fixture.owner, binding: fixture.binding });
  const collect = { action: 'collect', runId, id: finished.id };
  assert.equal(await wire(await replacement.request(collect)), 'collected');
  assert.equal(await wire(await replacement.request(collect)), 'uncertain');
  assert.equal(await wire(await replacement.request(pending)), 'uncertain');
  await replacement.dispose();
  await rm(storage, { recursive: true, force: true });
});


test('Relay rejects unsupported operations, oversized messages and revoked browser permission', async t => {
  const fixture = await ollamaRelayFixture(t);
  const { socket } = await createSocket(fixture);
  const runId = crypto.randomUUID();
  assert.equal(await wire(await fixture.request({ action: 'admit', runId, models: [model] })), 'admitted');
  const command = submit(runId, 'a'.repeat(64));
  assert.equal((await fixture.request({ ...command, request: { ...chat, url: 'https://example.invalid' } })).status, 400);
  assert.equal((await fixture.request({ ...command, request: { ...chat, body: { ...chat.body, stream: true } } })).status, 400);
  const closed = new Promise(resolve => socket.addEventListener('close', resolve, { once: true }));
  socket.send('x'.repeat(1_200_001));
  assert.equal((await closed).code, 1009);
  const active = await createSocket(fixture, true);
  const ticket = (await fixture.register(true)).ticket;
  await fixture.revoke();
  assert.equal((await fixture.connect(ticket)).status, 403);
  assert.equal(await wire(await fixture.request(command)), 'not_dispatched');
  active.socket.close(1000);
});
