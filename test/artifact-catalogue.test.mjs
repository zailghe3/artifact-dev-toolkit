import { createHash } from "node:crypto";
import { AutomaticCatalogueBudgetExceeded, diagnosticCatalogueSource } from "../lib/diagnostic-catalogue-source.ts";
import assert from 'node:assert/strict';
import test from 'node:test';
import { ArtifactCatalogueService, MemoryCatalogueCache, catalogueFreshnessSeconds } from '../lib/artifact-catalogue.ts';
import { GitHubArtifactRepository, ArtifactRepositoryAccessError, ArtifactRepositoryConfigurationError, ArtifactRepositoryContentError, ArtifactRepositoryUnavailableError } from '../lib/artifact-repository.ts';

const identity = { repositoryId: 42, owner: 'acme', repository: 'private-artifacts', branch: 'main', root: 'artifacts' };
const artifact = (id = 'one') => ({ id, title: `Title ${id}`, type: 'prompt', tags: [], aliases: [], body: `private body ${id}`, excerpt: `private body ${id}`, path: `prompts/${id}.md` });
function repository(revision = 'aaaaaaaa', artifacts = [artifact()]) {
  const calls = { revisions: 0, catalogues: 0 };
  return { calls,
    async getBaseRevision() { calls.revisions++; return revision; },
    async loadCatalogue(requested) { calls.catalogues++; return { revision: requested, artifacts, fileShas: Object.fromEntries(artifacts.map((item) => [item.id, `${item.id === 'one' ? 'b' : 'c'}`.repeat(8)])) }; },
  };
}
function service(repo, cache, now, logger) { return new ArtifactCatalogueService({ repository: repo, cache, identity, now: () => new Date(now.value), freshnessSeconds: 300, logger }); }

test('first load publishes a complete snapshot and a fresh repeat avoids GitHub', async () => {
  const cache = new MemoryCatalogueCache(); const repo = repository(); const now = { value: '2026-08-02T00:00:00.000Z' }; const catalogue = service(repo, cache, now);
  const first = await catalogue.list(); const repeat = await catalogue.list();
  assert.equal(first.cacheState, 'refreshed'); assert.equal(repeat.cacheState, 'fresh');
  assert.deepEqual(repo.calls, { revisions: 3, catalogues: 1 });
  assert.ok([...cache.values.keys()].some(key => key.endsWith(':current')));
});

test('stale unchanged revision refreshes metadata without a catalogue download', async () => {
  const cache = new MemoryCatalogueCache(); const repo = repository(); const now = { value: '2026-08-02T00:00:00.000Z' }; const catalogue = service(repo, cache, now);
  await catalogue.list(); now.value = '2026-08-02T00:06:00.000Z';
  const result = await catalogue.list(); assert.equal(result.cacheState, 'refreshed'); assert.equal(result.refreshedAt, now.value); assert.equal(repo.calls.catalogues, 1); assert.equal(repo.calls.revisions, 6);
});

test('large catalogue inspection checks pointer metadata even when complete verification is outside the read budget', async () => {
  const cache = new MemoryCatalogueCache();
  const now = { value: '2026-08-02T00:00:00.000Z' };
  const artifacts = ['one', 'two', 'three'].map(id => ({ ...artifact(id), body: 'x'.repeat(800_000) }));
  const repo = repository('aaaaaaaa', artifacts);
  const catalogue = service(repo, cache, now);
  await catalogue.list({ force: true, full: true, manual: true });
  assert.equal([...cache.values.keys()].filter(key => key.includes(':chunk:')).length, 3);

  const reads = cache.reads;
  const current = await catalogue.inspect('aaaaaaaa');
  assert.deepEqual(current, { configured: true, state: 'fresh', integrity: 'inspection_limited',
    revision: 'aaaaaaaa', refreshedAt: now.value, ageSeconds: 0, currentRevisionMatches: true });
  assert.equal(cache.reads - reads, 2);
  assert.deepEqual(await catalogue.inspect('bbbbbbbb'), { ...current, state: 'stale', reason: 'revision_mismatch', currentRevisionMatches: false });
  now.value = '2026-08-02T00:06:00.000Z';
  assert.equal((await catalogue.inspect('aaaaaaaa')).reason, 'age');
  const explicit = await catalogue.list({ force: true, manual: true });
  assert.equal(explicit.cacheState, 'refreshed');
  assert.deepEqual(await catalogue.inspect('aaaaaaaa'), { ...current, refreshedAt: now.value });
  assert.equal(repo.calls.catalogues, 1);

  const chunk = [...cache.values.keys()].find(key => key.endsWith(':chunk:2'));
  await cache.delete(chunk);
  assert.equal((await catalogue.inspect('aaaaaaaa')).integrity, 'inspection_limited');
  await catalogue.list();
  assert.equal(repo.calls.catalogues, 2, 'Ordinary retrieval validates all chunks before serving them');
});

test('catalogue inspection distinguishes missing, corrupt and inaccessible evidence', async () => {
  const cache = new MemoryCatalogueCache();
  const now = { value: '2026-08-02T00:00:00.000Z' };
  const catalogue = service(repository(), cache, now);
  assert.deepEqual(await catalogue.inspect(), { configured: true, state: 'missing' });
  await catalogue.list();
  assert.equal((await catalogue.inspect()).integrity, 'verified');
  const pointerKey = [...cache.values.keys()].find(key => key.endsWith(':current'));
  const pointer = JSON.parse(cache.values.get(pointerKey));
  const read = cache.get.bind(cache);
  cache.get = async key => {
    if (key === pointer.chunks[0]) throw new Error('private chunk failure');
    return read(key);
  };
  const unavailableChunk = await catalogue.inspect('aaaaaaaa');
  assert.equal(unavailableChunk.state, 'degraded');
  assert.equal(unavailableChunk.cacheDiagnostic.cause, 'catalogue_chunk_read_failed');
  assert.equal(unavailableChunk.currentRevisionMatches, true);
  assert.equal(unavailableChunk.integrity, undefined);
  cache.get = read;
  await cache.put(pointerKey, JSON.stringify({ ...pointer, chunks: [...pointer.chunks, 'another-scope', 'unexpected-address'] }));
  assert.equal((await catalogue.inspect()).state, 'corrupt');
  await cache.put(pointerKey, JSON.stringify(pointer));
  cache.get = async () => { throw new Error('private KV failure'); };
  const unavailable = await catalogue.inspect();
  assert.equal(unavailable.state, 'degraded');
  assert.equal(unavailable.reason, 'cache_read_unavailable');
  assert.equal(unavailable.integrity, undefined);
  assert.doesNotMatch(JSON.stringify(unavailable), /private KV failure/);
});

test('changed revision publishes a new snapshot and detail SHA belongs to it', async () => {
  const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; let revision = 'aaaaaaaa';
  const base = repository(); base.getBaseRevision = async () => (base.calls.revisions++, revision); base.loadCatalogue = async requested => (base.calls.catalogues++, { revision: requested, artifacts: [artifact(requested)], fileShas: { [requested]: requested === 'aaaaaaaa' ? 'bbbbbbbb' : 'dddddddd' } });
  const catalogue = service(base, cache, now); await catalogue.list(); revision = 'cccccccc'; now.value = '2026-08-02T00:06:00.000Z'; await catalogue.list();
  const detail = await catalogue.findByIdWithRevision('cccccccc'); assert.equal(detail.currentFileSha, 'dddddddd'); assert.equal(detail.artifact.id, 'cccccccc');
  assert.ok([...cache.values.keys()].some(key => key.includes('snapshot:aaaaaaaa'))); assert.ok([...cache.values.keys()].some(key => key.includes('snapshot:cccccccc')));
});

test('temporary failures serve marked stale but access and content failures fail closed', async () => {
  for (const [error, stale] of [[new ArtifactRepositoryUnavailableError(429), true], [new ArtifactRepositoryAccessError(), false], [new ArtifactRepositoryContentError(), false]]) {
    const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; const repo = repository(); const catalogue = service(repo, cache, now); await catalogue.list(); now.value = '2026-08-02T00:06:00.000Z'; repo.getBaseRevision = async () => { throw error; };
    if (stale) {
      const result = await catalogue.list();
      assert.equal(result.cacheState, 'stale');
      assert.equal(result.staleReason, 'rate_limited');
      assert.deepEqual(result.staleDiagnostic, { component: 'github', cause: 'http_rejected', upstreamStatus: 429 });
    }
    else await assert.rejects(catalogue.list(), error.constructor);
  }
});

test('malformed cache fails closed and refreshes without logging bodies', async () => {
  const cache = new MemoryCatalogueCache(); const repo = repository(); const now = { value: '2026-08-02T00:00:00.000Z' }; const messages = []; const logger = { info: value => messages.push(value), error: value => messages.push(value) };
  await service(repo, cache, now, logger).list(); const pointer = [...cache.values.keys()].find(key => key.endsWith(':current')); cache.values.set(pointer, JSON.stringify({ body: 'TOP SECRET artifact body' }));
  await service(repo, cache, now, logger).list(); assert.equal(repo.calls.catalogues, 2); assert.ok(messages.some(value => value.includes('cache_corruption'))); assert.ok(messages.every(value => !value.includes('TOP SECRET')));
});

test('manual full refresh rebuilds and concurrent requests share one flight', async () => {
  const cache = new MemoryCatalogueCache(); const repo = repository(); const now = { value: '2026-08-02T00:00:00.000Z' }; let release; const gate = new Promise(resolve => { release = resolve; }); const original = repo.loadCatalogue; repo.loadCatalogue = async revision => { await gate; return original.call(repo, revision); };
  const catalogue = service(repo, cache, now); const first = catalogue.list({ force: true, full: true, manual: true }); const second = catalogue.list({ force: true }); release();
  assert.deepEqual(await first, await second); assert.equal(repo.calls.catalogues, 1);
});

test('failed chunk write never publishes a pointer over the last known good snapshot', async () => {
  const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; await service(repository(), cache, now).list(); const pointerKey = [...cache.values.keys()].find(key => key.endsWith(':current')); const oldPointer = cache.values.get(pointerKey);
  const originalPut = cache.put.bind(cache); cache.put = async (key, value) => { if (key.includes('snapshot:cccccccc:chunk')) throw new Error('storage unavailable'); return originalPut(key, value); };
  now.value = '2026-08-02T00:06:00.000Z'; const result = await service(repository('cccccccc'), cache, now).list(); assert.equal(result.cacheState, 'degraded'); assert.equal(cache.values.get(pointerKey), oldPointer);
});

test('freshness override is bounded and invalid values use the default', () => {
  assert.equal(catalogueFreshnessSeconds('1'), 30); assert.equal(catalogueFreshnessSeconds('99999'), 3600); assert.equal(catalogueFreshnessSeconds('nope'), 300);
});

test('KV pointer read failure loads GitHub and returns fresh degraded content', async () => {
  const base = new MemoryCatalogueCache(); const repo = repository(); const now = { value: '2026-08-02T00:00:00.000Z' };
  const cache = { ...base, get: async key => { if (key.endsWith(':current')) throw new Error('KV token secret'); return base.get(key); }, put: base.put.bind(base), delete: base.delete.bind(base) };
  const result = await service(repo, cache, now).list(); assert.equal(result.cacheState, 'degraded'); assert.equal(result.artifacts.length, 1); assert.equal(repo.calls.catalogues, 1);
  assert.equal(result.cacheDiagnostic.cause, 'catalogue_pointer_read_failed');
  assert.doesNotMatch(JSON.stringify(result.cacheDiagnostic), /KV token secret/);
});

test('KV publication failure returns validated GitHub content as degraded', async () => {
  const base = new MemoryCatalogueCache(); const repo = repository(); const now = { value: '2026-08-02T00:00:00.000Z' };
  const cache = { get: base.get.bind(base), delete: base.delete.bind(base), put: async key => { if (key.includes(':snapshot:')) throw new Error('rate limited'); } };
  const result = await service(repo, cache, now).list(); assert.equal(result.cacheState, 'degraded'); assert.equal(result.revision, 'aaaaaaaa');
  assert.equal(result.cacheDiagnostic.cause, 'catalogue_chunk_write_failed');
});

test('invalidation generation prevents a refresh started earlier from publishing', async () => {
  const cache = new MemoryCatalogueCache(); const repo = repository(); const now = { value: '2026-08-02T00:00:00.000Z' }; let release; const gate = new Promise(resolve => { release = resolve; });
  const original = repo.loadCatalogue; repo.loadCatalogue = async revision => { const loaded = await original.call(repo, revision); await gate; return loaded; };
  const refreshing = service(repo, cache, now); const pending = refreshing.list({ force: true, full: true }); await new Promise(resolve => setTimeout(resolve, 0));
  await new ArtifactCatalogueService({ repository: repo, cache, identity }).invalidate(); release(); const result = await pending;
  assert.equal(result.cacheState, 'degraded'); assert.equal([...cache.values.keys()].some(key => key.endsWith(':current')), false);
});

test('detail uses the exact resolved snapshot without rereading a changed pointer', async () => {
  const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; const initial = service(repository(), cache, now); await initial.list();
  let pointerReads = 0; const wrapped = { put: cache.put.bind(cache), delete: cache.delete.bind(cache), get: async key => { if (key.endsWith(':current') && ++pointerReads > 1) return JSON.stringify({ invalid: true }); return cache.get(key); } };
  const detail = await service(repository(), wrapped, now).findByIdWithRevision('one'); assert.equal(detail.artifact.id, 'one'); assert.equal(detail.currentFileSha, 'bbbbbbbb'); assert.equal(pointerReads, 1);
});

test('a queued full rebuild is not downgraded by an ordinary refresh', async () => {
  const cache = new MemoryCatalogueCache(); const repo = repository(); const now = { value: '2026-08-02T00:00:00.000Z' }; let release; const gate = new Promise(resolve => { release = resolve; }); let checks = 0;
  repo.getBaseRevision = async () => { checks++; if (checks === 1) await gate; return 'aaaaaaaa'; };
  const catalogue = service(repo, cache, now); const ordinary = catalogue.list({ force: true }); await new Promise(resolve => setTimeout(resolve, 0)); const full = catalogue.list({ force: true, full: true, manual: true }); release(); await ordinary; await full;
  assert.equal(repo.calls.catalogues, 2); assert.equal(checks, 6);
});

test('duplicate full rebuilds share one full-strength flight', async () => {
  const cache = new MemoryCatalogueCache(); const repo = repository(); const now = { value: '2026-08-02T00:00:00.000Z' }; const catalogue = service(repo, cache, now);
  await Promise.all([catalogue.list({ force: true, full: true }), catalogue.list({ force: true, full: true })]); assert.equal(repo.calls.catalogues, 1);
});

test('an old same-revision pointer does not masquerade as a competing publication', async () => {
  const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; await service(repository(), cache, now).list(); const pointerKey = [...cache.values.keys()].find(key => key.endsWith(':current')); const oldPointer = cache.values.get(pointerKey);
  now.value = '2026-08-02T00:06:00.000Z'; const contended = { get: cache.get.bind(cache), delete: cache.delete.bind(cache), put: async key => { if (key.includes(':snapshot:')) throw new Error('KV rate limit'); return cache.put(key, '{}'); } };
  const result = await service(repository(), contended, now).list({ force: true, full: true }); assert.equal(result.cacheState, 'degraded'); assert.equal(cache.values.get(pointerKey), oldPointer);
});

test('a genuine newer competing publication for the current generation is accepted', async () => {
  const cache = new MemoryCatalogueCache(); const competingNow = { value: '2026-08-02T00:02:00.000Z' }; await service(repository(), cache, competingNow).list();
  const attemptedNow = { value: '2026-08-02T00:01:00.000Z' }; const contended = { get: cache.get.bind(cache), delete: cache.delete.bind(cache), put: async key => { if (key.includes(':snapshot:')) throw new Error('KV contention'); return cache.put(key, '{}'); } };
  const result = await service(repository(), contended, attemptedNow).list({ force: true, full: true }); assert.equal(result.cacheState, 'refreshed');
});

test('a competing pointer with an obsolete generation is rejected', async () => {
  const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; await service(repository(), cache, now).list(); const generationKey = [...cache.values.keys()].find(key => key.endsWith(':generation')) ?? [...cache.values.keys()].find(key => key.endsWith(':current')).replace(':current', ':generation');
  await cache.put(generationKey, JSON.stringify({ schemaVersion: 1, generation: 'new-generation' })); now.value = '2026-08-02T00:06:00.000Z'; const contended = { get: cache.get.bind(cache), delete: cache.delete.bind(cache), put: async key => { if (key.includes(':snapshot:')) throw new Error('KV contention'); return cache.put(key, '{}'); } };
  const result = await service(repository(), contended, now).list({ force: true, full: true }); assert.equal(result.cacheState, 'degraded');
});

test('failed invalidation marks the isolate dirty so the old pointer is not reused', async () => {
  const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; await service(repository(), cache, now).list();
  const failing = { get: cache.get.bind(cache), delete: cache.delete.bind(cache), put: async key => { if (key.endsWith(':generation')) throw new Error('KV unavailable'); return cache.put(key, '{}'); } };
  const invalidated = await new ArtifactCatalogueService({ repository: repository(), cache: failing, identity }).invalidate(); assert.equal(invalidated, false);
  const changed = repository('cccccccc'); const result = await service(changed, cache, now).list(); assert.equal(result.revision, 'cccccccc'); assert.equal(changed.calls.catalogues, 1);
});

test('chunk read outage is cache degradation rather than corruption', async () => {
  const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; await service(repository(), cache, now).list(); const logs = []; const wrapped = { put: cache.put.bind(cache), delete: cache.delete.bind(cache), get: async key => { if (key.includes(':chunk:')) throw new Error('secret cached value'); return cache.get(key); } };
  const result = await service(repository(), wrapped, now, { info: value => logs.push(value), error: value => logs.push(value) }).list(); assert.equal(result.cacheState, 'degraded'); assert.ok(logs.some(value => value.includes('cache_read_failure') && value.includes('chunk_read'))); assert.ok(logs.every(value => !value.includes('cache_corruption') && !value.includes('secret cached value') && !value.includes('private body')));
});

test('malformed chunk is classified as corruption without logging cached content', async () => {
  const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; await service(repository(), cache, now).list(); const chunkKey = [...cache.values.keys()].find(key => key.includes(':chunk:')); cache.values.set(chunkKey, JSON.stringify({ body: 'private body secret' })); const logs = [];
  await service(repository(), cache, now, { info: value => logs.push(value), error: value => logs.push(value) }).list(); assert.ok(logs.some(value => value.includes('cache_corruption'))); assert.ok(logs.every(value => !value.includes('private body secret')));
});

test('eventually consistent pointer visibility cannot leave revision A newly fresh after revision B invalidates', async () => {
  class EventuallyConsistentCache {
    visible = new Map(); pending = new Map(); pendingDeletes = new Set(); hide = { generation: true, pointer: true, chunk: false }; onPointerPut;
    kind(key) { return key.endsWith(':generation') ? 'generation' : key.endsWith(':current') ? 'pointer' : 'chunk'; }
    async get(key) { return this.visible.get(key) ?? null; }
    async put(key, value) { const kind = this.kind(key); if (this.hide[kind]) this.pending.set(key, value); else this.visible.set(key, value); if (kind === 'pointer') await this.onPointerPut?.(); }
    async delete(key) { if (this.hide[this.kind(key)]) this.pendingDeletes.add(key); else this.visible.delete(key); }
    flush(kind) { for (const [key, value] of this.pending) if (this.kind(key) === kind) { this.visible.set(key, value); this.pending.delete(key); } for (const key of this.pendingDeletes) if (this.kind(key) === kind) { this.visible.delete(key); this.pendingDeletes.delete(key); } }
  }
  const cache = new EventuallyConsistentCache(); let revision = 'aaaaaaaa'; const repo = repository(); repo.getBaseRevision = async () => revision; const first = new ArtifactCatalogueService({ repository: repo, cache, identity }); const second = new ArtifactCatalogueService({ repository: repo, cache, identity });
  cache.onPointerPut = async () => { cache.onPointerPut = undefined; revision = 'cccccccc'; await second.invalidate(); };
  const result = await first.list({ force: true, full: true }); assert.equal(result.cacheState, 'degraded'); cache.flush('pointer'); assert.equal([...cache.visible.keys()].some(key => key.endsWith(':current')), false);
});

test('own uncertain pointer is cleaned up, never reused, and cleanup failures log safely', async () => {
  const cache = new MemoryCatalogueCache(); const repo = repository(); const wrapped = { get: cache.get.bind(cache), delete: cache.delete.bind(cache), put: async (key, value) => { await cache.put(key, value); if (key.endsWith(':current')) throw new Error('uncertain write'); } };
  const catalogue = service(repo, wrapped, { value: '2026-08-02T00:00:00.000Z' }); const result = await catalogue.list(); assert.equal(result.cacheState, 'degraded'); assert.equal([...cache.values.keys()].some(key => key.endsWith(':current')), false);
  await catalogue.list(); assert.equal(repo.calls.catalogues, 2);

  const failingCache = new MemoryCatalogueCache(); const logs = []; const secret = 'github_pat_cleanup_secret'; const body = 'private artifact body'; let pointerAttempted = false;
  const failing = { get: failingCache.get.bind(failingCache), delete: async () => { throw new Error(secret); }, put: async (key, value) => { if (key.endsWith(':generation') && pointerAttempted) throw new Error(body); await failingCache.put(key, value); if (key.endsWith(':current')) { pointerAttempted = true; throw new Error('uncertain write'); } } };
  const failedCleanup = await service(repository(), failing, { value: '2026-08-02T00:00:00.000Z' }, { info: value => logs.push(value), error: value => logs.push(value) }).list(); assert.equal(failedCleanup.cacheState, 'degraded'); assert.ok(logs.some(value => value.includes('verification_cleanup_failure'))); assert.ok(logs.every(value => !value.includes(secret) && !value.includes(body)));
  assert.deepEqual(failedCleanup.cacheDiagnostic, { component: 'worker', cause: 'catalogue_pointer_write_failed', secondaryCause: 'catalogue_cleanup_generation_write_failed' });
});

test('final repository verification errors retain repository classification', async () => {
  for (const error of [new ArtifactRepositoryAccessError(), new ArtifactRepositoryConfigurationError('bad config'), new ArtifactRepositoryContentError()]) {
    const cache = new MemoryCatalogueCache(); const repo = repository(); let calls = 0; repo.getBaseRevision = async () => { calls++; if (calls === 3) throw error; return 'aaaaaaaa'; };
    await assert.rejects(service(repo, cache, { value: '2026-08-02T00:00:00.000Z' }).list(), error.constructor); assert.equal([...cache.values.keys()].some(key => key.endsWith(':current')), false);
  }
});

test('temporary final repository verification failure returns degraded without cache misclassification', async () => {
  const cache = new MemoryCatalogueCache(); const repo = repository(); const logs = []; let calls = 0; repo.getBaseRevision = async () => { calls++; if (calls === 3) throw new ArtifactRepositoryUnavailableError(503); return 'aaaaaaaa'; };
  const result = await service(repo, cache, { value: '2026-08-02T00:00:00.000Z' }, { info: value => logs.push(value), error: value => logs.push(value) }).list(); assert.equal(result.cacheState, 'degraded'); assert.ok(logs.some(value => value.includes('repository_unavailable'))); assert.ok(logs.every(value => !value.includes('cache_publication_failure'))); assert.equal([...cache.values.keys()].some(key => key.endsWith(':current')), false);
});

test('detail metadata and SHA come from one fresh resolved catalogue', async () => {
  const cache = new MemoryCatalogueCache(); const now = { value: '2026-08-02T00:00:00.000Z' }; const detail = await service(repository(), cache, now).findByIdWithRevision('one'); assert.equal(detail.currentFileSha, 'bbbbbbbb'); assert.deepEqual(detail.catalogue, { revision: 'aaaaaaaa', refreshedAt: now.value, cacheState: 'refreshed', cacheEnabled: true });
});

test('detail metadata identifies stale and degraded results separately', async () => {
  const now = { value: '2026-08-02T00:00:00.000Z' }; const staleCache = new MemoryCatalogueCache(); const staleRepo = repository(); const staleService = service(staleRepo, staleCache, now); await staleService.list(); now.value = '2026-08-02T00:06:00.000Z'; staleRepo.getBaseRevision = async () => { throw new ArtifactRepositoryUnavailableError(503); }; const stale = await staleService.findByIdWithRevision('one'); assert.equal(stale.catalogue.cacheState, 'stale');
  const degradedCache = new MemoryCatalogueCache(); degradedCache.get = async () => { throw new Error('KV down'); }; const degraded = await service(repository(), degradedCache, now).findByIdWithRevision('one'); assert.equal(degraded.catalogue.cacheState, 'degraded');
});

test('catalogue snapshots accept canonical statusless artifacts and enforce physical layout', async () => { const valid=[{...artifact('canonical'),path:'prompts/canonical.md',layout:'canonical'}];const cache=new MemoryCatalogueCache(),now={value:'2026-08-02T00:00:00.000Z'},repo=repository('aaaaaaaa',valid);const result=await service(repo,cache,now).list();assert.equal(result.artifacts.length,1);assert.equal('status' in result.artifacts[0],false); });

test('browsing and detail reads keep their own catalogue operation during a bounded refresh', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const cache = new MemoryCatalogueCache();
  const repo = repository();
  const limited = new Error('Automatic catalogue budget exceeded');
  const diagnosticSource = {
    getBaseRevision: repo.getBaseRevision,
    async loadCatalogue() {
      started.resolve();
      await release.promise;
      throw limited;
    },
  };
  const catalogue = new ArtifactCatalogueService({ repository: repo, diagnosticSource, cache, identity });
  const automatic = catalogue.list({ observedHead: { revision: 'aaaaaaaa', readStartedAt: Date.now() } }).catch(error => error);
  await started.promise;
  const browsing = catalogue.list();
  const detail = catalogue.findByIdWithRevision('one');
  release.resolve();
  assert.equal(await automatic, limited);
  assert.equal((await browsing).artifacts[0].id, 'one');
  assert.equal((await detail).currentFileSha, 'bbbbbbbb');
  assert.equal(repo.calls.catalogues, 1);
});

function diagnosticFixture(count = 12) {
  const cache = new MemoryCatalogueCache();
  const now = { value: '2026-08-02T00:00:00.000Z' };
  const makeFile = (id, version = 'old', path = `prompts/${id}.md`) => {
    const content = `---\nid: ${id}\ntitle: Title ${id}\ntype: prompt\n---\n${version} body\n`;
    const sha = createHash('sha1').update(content).digest('hex');
    return { sha, path, type: 'blob', content };
  };
  const state = { files: Array.from({ length: count }, (_, i) => makeFile(`entry-${i}`)), revision: 'aaaaaaaa', calls: [] };
  const access = { ...identity, repo: identity.repository, installationCredentialProvider: async capability => {
    assert.equal(capability, 'read');
    return { token: 'fixture', permissions: { contents: 'read' } };
  } };
  const fetch = async input => {
    const path = new URL(input).pathname;
    state.calls.push(path);
    if (path.includes('/git/ref/')) {
      if (state.refFailure?.()) return Response.json({}, { status: 429 });
      return Response.json({ object: { sha: state.revision } });
    }
    if (path.includes('/git/trees/')) return Response.json({ tree: state.files.map(({ path, sha, type }) => ({ path, sha, type })) });
    const file = state.files.find(entry => path.endsWith(entry.sha));
    if (!file) return Response.json({}, { status: 404 });
    if (state.blobGate) await state.blobGate(file);
    if (state.failedBlob === file.sha) return Response.json({}, { status: 503 });
    return Response.json({ encoding: 'base64', content: Buffer.from(file.content).toString('base64') });
  };
  const repository = new GitHubArtifactRepository({ owner: identity.owner, repo: identity.repository,
    credentialProvider: access.installationCredentialProvider, fetch });
  const catalogue = () => new ArtifactCatalogueService({ repository, cache, identity, now: () => new Date(now.value),
    diagnosticSource: diagnosticCatalogueSource(access, identity.branch, AbortSignal.timeout(8000), fetch) });
  return { state, makeFile, catalogue, cache, now,
    next(revision = 'bbbbbbbb') { state.revision = revision; now.value = '2026-08-02T00:06:00.000Z'; state.calls.length = 0; },
    observed() { return { observedHead: { revision: state.revision, readStartedAt: Date.parse(now.value) } }; },
    blobs() { return state.calls.filter(path => path.includes('/git/blobs/')); },
    pointerKey: `catalogue:v2:repository:42:acme:private-artifacts:main:artifacts:current`,
  };
}

test('incremental refresh reads one changed blob in a catalogue with twelve entries', async () => {
  const fixture = diagnosticFixture();
  await fixture.catalogue().list();
  fixture.next();
  const changed = fixture.makeFile('entry-9', 'new');
  fixture.state.files[9] = changed;
  const result = await fixture.catalogue().list(fixture.observed());
  assert.equal(result.revision, 'bbbbbbbb');
  assert.equal(result.artifacts.length, 12);
  assert.equal(result.artifacts.find(item => item.id === 'entry-9').body, 'new body');
  assert.deepEqual(fixture.blobs().map(path => path.split('/').at(-1)), [changed.sha]);
  const detail = await fixture.catalogue().findByIdWithRevision('entry-9');
  assert.equal(detail.currentFileSha, changed.sha);
  assert.equal(fixture.blobs().length, 1, 'A normal read reuses the published, validated snapshot');
});

test('a failed final HEAD check retains the previous validated snapshot when it is safe to restore', async () => {
  const fixture = diagnosticFixture();
  await fixture.catalogue().list();
  const previous = fixture.cache.values.get(fixture.pointerKey);
  fixture.next();
  fixture.state.files[7] = fixture.makeFile('entry-7', 'new');
  fixture.state.refFailure = () => fixture.cache.values.get(fixture.pointerKey) !== previous;
  const result = await fixture.catalogue().list(fixture.observed());
  assert.equal(result.cacheState, 'degraded');
  assert.equal(fixture.cache.values.get(fixture.pointerKey), previous);
  const cached = await fixture.catalogue().inspect(fixture.state.revision);
  assert.equal(cached.state, 'stale');
  assert.equal(cached.revision, 'aaaaaaaa');
  assert.equal(cached.artifactCount, 12);
});

test('incremental refresh handles additions, removals, renames and changes outside the library', async () => {
  const fixture = diagnosticFixture();
  await fixture.catalogue().list();
  fixture.next();
  const old = fixture.state.files.shift();
  const added = fixture.makeFile('added');
  const renamed = { ...fixture.state.files[0], path: 'prompts/renamed.md' };
  fixture.state.files[0] = renamed;
  fixture.state.files.push(added);
  const result = await fixture.catalogue().list(fixture.observed());
  assert.equal(result.artifacts.length, 12);
  assert.ok(result.artifacts.every(item => item.path !== old.path));
  assert.equal(result.artifacts.find(item => item.id === 'entry-1').path, renamed.path);
  assert.equal(result.artifacts.find(item => item.id === 'added').path, added.path);
  assert.deepEqual(fixture.blobs().map(path => path.split('/').at(-1)).sort(), [added.sha, renamed.sha].sort());
  fixture.next('cccccccc');
  const unchanged = await fixture.catalogue().list(fixture.observed());
  assert.equal(unchanged.revision, 'cccccccc');
  assert.deepEqual(unchanged.artifacts, JSON.parse(JSON.stringify(result.artifacts)));
  assert.deepEqual(fixture.blobs(), []);
});

test('missing and invalid snapshots require a complete rebuild within the automatic budget', async () => {
  for (const corrupt of [false, true]) {
    const fixture = diagnosticFixture(9);
    if (corrupt) {
      await fixture.catalogue().list();
      const chunkKey = [...fixture.cache.values.keys()].find(key => key.includes(':chunk:'));
      fixture.cache.values.set(chunkKey, '{}');
    }
    fixture.next();
    const pointer = fixture.cache.values.get(fixture.pointerKey);
    await assert.rejects(fixture.catalogue().list(fixture.observed()), AutomaticCatalogueBudgetExceeded);
    assert.deepEqual(fixture.blobs(), []);
    assert.equal(fixture.cache.values.get(fixture.pointerKey), pointer);
    fixture.state.files.pop();
    const result = await fixture.catalogue().list(fixture.observed());
    assert.equal(result.artifacts.length, 8);
    assert.equal(fixture.blobs().length, 8);
  }
});

test('too much changed work, malformed content and duplicate IDs preserve the prior complete snapshot', async () => {
  const fixture = diagnosticFixture();
  await fixture.catalogue().list();
  fixture.next();
  const pointer = fixture.cache.values.get(fixture.pointerKey);
  const old = fixture.state.files;
  fixture.state.files = old.map((_, i) => fixture.makeFile(`entry-${i}`, 'replacement'));
  await assert.rejects(fixture.catalogue().list(fixture.observed()), AutomaticCatalogueBudgetExceeded);
  assert.deepEqual(fixture.blobs(), []);
  assert.equal(fixture.cache.values.get(fixture.pointerKey), pointer);

  fixture.state.files = [...old, { ...old[0], path: 'prompts/duplicate.md' }];
  await assert.rejects(fixture.catalogue().list(fixture.observed()), /Duplicate artifact id/);
  assert.equal(fixture.cache.values.get(fixture.pointerKey), pointer);

  fixture.state.files = [...old, { ...fixture.makeFile('new'), content: 'invalid document' }];
  await assert.rejects(fixture.catalogue().list(fixture.observed()), ArtifactRepositoryContentError);
  assert.equal(fixture.cache.values.get(fixture.pointerKey), pointer);

  const failed = fixture.makeFile('new');
  fixture.state.files = [...old, failed];
  fixture.state.failedBlob = failed.sha;
  const stale = await fixture.catalogue().list(fixture.observed());
  assert.equal(stale.cacheState, 'stale');
  assert.equal(stale.revision, 'aaaaaaaa');
  assert.equal(stale.artifacts.length, 12);
  assert.equal(fixture.cache.values.get(fixture.pointerKey), pointer);
});

test('an incremental read cannot publish across invalidation or over a newer catalogue', async () => {
  for (const publishNewer of [false, true]) {
    const fixture = diagnosticFixture();
    await fixture.catalogue().list();
    fixture.next();
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const changed = fixture.makeFile('entry-0', 'new');
    fixture.state.files[0] = changed;
    fixture.state.blobGate = async file => {
      if (file.sha !== changed.sha) return;
      started.resolve();
      await release.promise;
    };
    const service = fixture.catalogue();
    const pending = service.list(fixture.observed());
    const sameDiagnostic = service.list(fixture.observed());
    await started.promise;
    if (publishNewer) {
      fixture.state.blobGate = undefined;
      fixture.next('cccccccc');
      fixture.now.value = '2026-08-02T00:07:00.000Z';
      fixture.state.files[0] = fixture.makeFile('entry-0', 'newer');
      await fixture.catalogue().list({ force: true, full: true, manual: true });
    } else {
      await fixture.catalogue().invalidate();
    }
    release.resolve();
    assert.equal((await pending).cacheState, 'degraded');
    assert.deepEqual(await sameDiagnostic, await pending);
    if (publishNewer) assert.equal((await fixture.catalogue().inspect()).revision, 'cccccccc');
    else {
      assert.equal(fixture.blobs().length, 1, 'Compatible reads in a request share the diagnostic work');
      assert.equal(fixture.cache.values.has(fixture.pointerKey), false);
    }
  }
});
