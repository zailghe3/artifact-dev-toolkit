import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { exportSkillArchive, importSkillArchive } from '../lib/skill-archive.ts';
import { validateSkillPackage } from '../lib/skill-package.ts';
import { GitHubSkillRepository } from '../lib/skill-repository.ts';
import { executeSkillRead, loadInitialSkills } from '../lib/skill-execution.ts';
import { freezeRunSkills } from '../lib/skill-admission.ts';
import { validateExternalArtifactRepository } from '../lib/external-artifact-repository.ts';
import { isArtifactMarkdownCandidate } from '../lib/repository-layout.ts';

const sha = text => createHash('sha1').update(text).digest('hex');
const id = 'support-review';
const file = (path, text) => ({ path, bytes: Buffer.from(text) });
const files = [file('SKILL.md', '---\nname: support-review\ndescription: Classify support messages.\n---\nFollow references/guides/rules.md.\n'),
  file('references/guides/rules.md', 'Frozen reference'), file('scripts/example.sh', '#!/bin/sh\nprintf example\n'),
  file('assets/label.png', Uint8Array.of(137,80,78,71,13,10,26,10,0,1))];

function githubFixture() {
  const commits = new Map(), trees = new Map(), blobs = new Map();
  const requests = [];
  let mutationMode;
  function tree(entries) {
    const oid = sha(JSON.stringify(entries));
    trees.set(oid, entries);
    return oid;
  }
  function save(packageFiles) {
    const skillEntries = packageFiles.map(resource => {
      const size = resource.bytes.length;
      const oid = sha(Buffer.concat([Buffer.from(`blob ${size}\0`), resource.bytes]));
      blobs.set(oid, { sha: oid, encoding: 'base64', size, content: Buffer.from(resource.bytes).toString('base64') });
      return { path: resource.path, type: 'blob', mode: resource.executable ? '100755' : '100644', sha: oid, size };
    });
    const revision = tree(skillEntries);
    const skills = tree(packageFiles.length ? [{ path: id, type: 'tree', mode: '040000', sha: revision }] : []);
    const root = tree([{ path: 'skills', type: 'tree', mode: '040000', sha: skills }]);
    const commit = sha(root);
    commits.set(commit, { sha: commit, tree: { sha: root }, packageFiles });
    return { commit, revision };
  }
  let head = save([]);
  const fetcher = async (url, init) => {
    requests.push(url);
    const path = new URL(url).pathname;
    if (path === '/graphql') {
      assert.equal(init.method, 'POST');
      assert.match(init.headers.authorization, /write$/);
      const { variables: { input } } = JSON.parse(init.body);
      assert.equal(input.branch.repositoryNameWithOwner, 'fixture/library');
      assert.equal(input.branch.branchName, 'main');
      if (mutationMode === 'conflict' || input.expectedHeadOid !== head.commit) return Response.json({ data: { createCommitOnBranch: null }, errors: [{ type: 'STALE_DATA' }] });
      const current = new Map(commits.get(head.commit).packageFiles.map(item => [item.path, item]));
      const prefix = `skills/${id}/`;
      for (const entry of input.fileChanges.deletions) { assert.ok(entry.path.startsWith(prefix)); current.delete(entry.path.slice(prefix.length)); }
      for (const entry of input.fileChanges.additions) { assert.ok(entry.path.startsWith(prefix)); current.set(entry.path.slice(prefix.length), file(entry.path.slice(prefix.length), Buffer.from(entry.contents, 'base64'))); }
      head = save([...current.values()]);
      if (mutationMode === 'lost') throw new Error('fixture disconnect');
      return Response.json({ data: { createCommitOnBranch: { commit: { oid: head.commit } } } });
    }
    assert.match(path, /^\/repos\/fixture\/library\/git\//);
    if (path.endsWith('/git/ref/heads/main')) return Response.json({ object: { type: 'commit', sha: head.commit } });
    const oid = path.split('/').at(-1);
    if (path.includes('/git/commits/')) return Response.json(commits.get(oid));
    if (path.includes('/git/trees/')) return Response.json({ sha: oid, truncated: false, tree: trees.get(oid) });
    if (path.includes('/git/blobs/')) return Response.json(blobs.get(oid));
    assert.fail('Unexpected Git read');
  };
  const repo = new GitHubSkillRepository({ owner: 'fixture', repo: 'library', branch: 'main' },
    async capability => ({ token: `fixture-${capability}`, permissions: { contents: capability } }), fetcher);
  return { repo, requests, setMutationMode: mode => { mutationMode = mode; }, replace: next => { head = save(next); return head; } };
}

test('archive round-trips nested resources and rejects unsafe packages before storage', async t => {
  const skill = validateSkillPackage(id, files);
  const archive = exportSkillArchive(skill);
  const loaded = importSkillArchive(archive);
  assert.deepEqual(loaded.files.map(item => [item.path, [...item.bytes]]), files.map(item => [item.path, [...item.bytes]]));
  const damaged = new Uint8Array(archive);
  damaged[0] = 0;
  assert.throws(() => importSkillArchive(damaged), /skill_invalid/);
  for (const bad of ['../secret.txt', 'x/../foo.md', 'x\\escape.md', '.git/config', 'references/AUX.txt', 'references/guides/Rules.md'])
    assert.throws(() => validateSkillPackage(id, [...files, file(bad, 'data')]), /skill_invalid/);
  assert.throws(() => validateSkillPackage('wrong-name', files), /skill_invalid/);
  assert.equal(isArtifactMarkdownCandidate(`skills/${id}/SKILL.md`), false);

  const checkout = await mkdtemp(join(tmpdir(), 'adt-skill-validation-'));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  for (const item of files) {
    const location = join(checkout, 'skills', id, item.path);
    await mkdir(join(location, '..'), { recursive: true });
    await writeFile(location, item.bytes);
  }
  assert.equal((await validateExternalArtifactRepository(checkout)).valid, true);
  await symlink(join(checkout, 'skills', id, 'SKILL.md'), join(checkout, 'skills', id, 'shortcut.md'));
  assert.equal((await validateExternalArtifactRepository(checkout)).valid, false);
});

test('Git package writes compare the branch head and complete revision, including lost receipts', async () => {
  const { repo, requests, setMutationMode } = githubFixture();
  const created = await repo.write(id, null, files, 'fixture-user');
  assert.deepEqual((await repo.list()).skills, [{ id, revision: created.revision, description: 'Classify support messages.' }]);
  await assert.rejects(repo.write(id, null, files, 'fixture-user'), /skill_conflict/);
  const updatedFiles = files.map(item => item.path.endsWith('rules.md') ? file(item.path, 'New version') : item);
  setMutationMode('conflict');
  await assert.rejects(repo.write(id, created.revision, updatedFiles, 'fixture-user'), /skill_conflict/);
  assert.equal((await repo.read(id)).revision, created.revision);
  setMutationMode('lost');
  await assert.rejects(repo.write(id, created.revision, updatedFiles, 'fixture-user'), /skill_mutation_uncertain/);
  assert.equal(requests.filter(url => url.endsWith('/graphql')).length, 3);
  const updated = await repo.read(id);
  assert.notEqual(updated.revision, created.revision);
  assert.equal(updated.instructions, (await repo.read(id, created.commit, created.revision)).instructions);
  assert.equal(Buffer.from((await repo.read(id, created.commit, created.revision)).files[1].bytes).toString(), 'Frozen reference');
  await assert.rejects(repo.write(id, created.revision, null, 'fixture-user'), /skill_conflict/);
  setMutationMode(undefined);
  await repo.write(id, updated.revision, null, 'fixture-user');
  await assert.rejects(repo.read(id), /skill_missing/);
});

test('admission pins the selected block and native retrieval uses exact revisions and paths', async () => {
  const { repo, requests, replace } = githubFixture();
  const admitted = replace(files);
  const grant = { id, revision: admitted.revision };
  const agent = { id: 'reviewer', connectionKey: 'native', skills: [grant] };
  const another = { id: 'another', connectionKey: 'native' };
  const node = (nodeId, agentId) => ({ id: nodeId, blockType: 'agent', blockVersion: 4,
    config: { agentId, executionOverrides: ['skills'] } });
  const run = { executionPlan: { planVersion: 2, nodes: [node('left', agent.id), node('right', another.id)] },
    agentSnapshots: { [agent.id]: agent, [another.id]: another }, connectionSnapshots: { native: { adapter: 'ollama-chat' } } };
  await assert.rejects(freezeRunSkills(run, [{ nodeId: 'right', skills: { selected: [grant] } }], false, repo), /skill_configuration/);
  await assert.rejects(freezeRunSkills({ ...run, connectionSnapshots: { native: { adapter: 'codex-runner' } } }, [], false, repo), /skill_unsupported/);
  await assert.rejects(freezeRunSkills(run, [{ nodeId: 'left', skills: { selected: [{ id, revision: '0'.repeat(40) }] } }], false, repo), /skill_changed/);
  const requiredRun = { ...run, agentSnapshots: { ...run.agentSnapshots, [agent.id]: { ...agent, skills: [{ ...grant, mandatory: true }] } } };
  await assert.rejects(freezeRunSkills(requiredRun, [{ nodeId: 'left', skills: { selected: [], allowlist: [] } }], false, repo), /skill_configuration/);
  const snapshot = await freezeRunSkills(run, [{ nodeId: 'left', skills: { selected: [grant], allowlist: [id] } }], false, repo);
  const catalogue = snapshot.catalogues[agent.id];
  assert.equal(catalogue[0].commit, admitted.commit);
  replace(files.map(item => item.path.endsWith('rules.md') ? file(item.path, 'Changed since admission') : item));
  await assert.rejects(freezeRunSkills(run, [], false, repo), /skill_changed/);
  assert.match(await loadInitialSkills('Original task', { catalogue, selected: [id] }, repo, 2048), /Follow references/);
  const deadline = Date.now() + 10000;
  const initialRequests = requests.length;
  assert.equal((await executeSkillRead({ action: 'load', id: 'another' }, catalogue, repo, deadline)).reason, 'skill_not_authorised');
  assert.equal((await executeSkillRead({ action: 'read', id, path: '../private.md' }, catalogue, repo, deadline)).reason, 'invalid_resource_path');
  assert.equal(requests.length, initialRequests);
  const discovery = await executeSkillRead({ action: 'discover' }, catalogue, repo, deadline);
  assert.equal(discovery.skills[0].revision, admitted.revision);
  assert.equal(discovery.instructions, undefined);
  const loaded = await executeSkillRead({ action: 'load', id }, catalogue, repo, deadline);
  assert.equal(loaded.loaded.revision, admitted.revision);
  assert.match(loaded.instructions, /Follow references/);
  assert.equal((await executeSkillRead({ action: 'read', id, path: 'references/guides/rules.md' }, catalogue, repo, deadline)).text, 'Frozen reference');
  assert.equal((await executeSkillRead({ action: 'read', id, path: 'scripts/example.sh' }, catalogue, repo, deadline)).reason, 'resource_unsupported');
  assert.equal((await executeSkillRead({ action: 'read', id, path: 'assets/label.png' }, catalogue, repo, deadline)).reason, 'resource_unsupported');
});
