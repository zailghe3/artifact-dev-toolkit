import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { installTsxHook } from './render-tsx.mjs';
import { exportSkillArchive, importSkillArchive } from '../lib/skill-archive.ts';
import { validateSkillPackage } from '../lib/skill-package.ts';
import { GitHubSkillRepository } from '../lib/skill-repository.ts';
import { executeSkillRead, loadInitialSkills } from '../lib/skill-execution.ts';
import { freezeRunSkills } from '../lib/skill-admission.ts';
import { executionOptions, validateConversationExecution } from '../lib/conversation-execution.ts';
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
  const requests = [], refUpdates = [];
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
      if (input.refUpdates) {
        assert.equal(input.repositoryId, 'R_fixture');
        assert.equal(input.refUpdates.length, 1);
        const update = input.refUpdates[0];
        assert.equal(update.name, 'refs/heads/main');
        assert.equal(update.force, false);
        refUpdates.push(update);
        if (mutationMode === 'rewind') head = { commit: sha('older-ancestor') };
        if (mutationMode === 'branch-rule') return Response.json({ data: { updateRefs: null }, errors: [{ type: 'FORBIDDEN' }] });
        if (update.beforeOid !== head.commit) return Response.json({ data: { updateRefs: null }, errors: [{ type: 'UNPROCESSABLE' }] });
        const staged = commits.get(update.afterOid);
        assert.equal(staged.parents[0].sha, head.commit);
        head = { commit: update.afterOid };
        if (mutationMode === 'lost') throw new Error('fixture disconnect');
        return Response.json({ data: { updateRefs: { clientMutationId: input.clientMutationId } } });
      }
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
    if (path === '/repos/fixture/library') return Response.json({ id: 7, node_id: 'R_fixture' });
    assert.match(path, /^\/repos\/fixture\/library\/git\//);
    if (init.method === 'POST') {
      assert.match(init.headers.authorization, /write$/);
      const data = JSON.parse(init.body);
      if (path.endsWith('/git/blobs')) {
        assert.equal(data.encoding, 'base64');
        const bytes = Buffer.from(data.content, 'base64');
        const oid = sha(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes]));
        blobs.set(oid, { sha: oid, encoding: 'base64', size: bytes.length, content: data.content });
        return Response.json({ sha: oid });
      }
      if (path.endsWith('/git/trees')) {
        if (!data.base_tree) {
          const oid = tree(data.tree.map(entry => ({ ...entry, mode: mutationMode === 'bad-mode' ? '100644' : entry.mode,
            size: blobs.get(entry.sha).size })));
          return Response.json({ sha: oid });
        }
        assert.deepEqual(data.tree.map(entry => [entry.path, entry.mode, entry.type]), [[`skills/${id}`, '040000', 'tree']]);
        const [change] = data.tree;
        const original = trees.get(data.base_tree);
        const namespace = original.find(entry => entry.path === 'skills');
        const other = (trees.get(namespace?.sha) ?? []).filter(entry => entry.path !== id);
        const skills = tree(change.sha ? [...other, { ...change, path: id }] : other);
        return Response.json({ sha: tree([...original.filter(entry => entry.path !== 'skills'),
          { path: 'skills', mode: '040000', type: 'tree', sha: skills }]) });
      }
      if (path.endsWith('/git/commits')) {
        assert.deepEqual(data.parents, [head.commit]);
        const commit = sha(JSON.stringify(data));
        const value = { sha: commit, tree: { sha: data.tree }, parents: data.parents.map(sha => ({ sha })) };
        commits.set(commit, value);
        return Response.json(value);
      }
      assert.fail('Unexpected Git write');
    }
    if (path.endsWith('/git/ref/heads/main')) return Response.json({ object: { type: 'commit', sha: head.commit } });
    const oid = path.split('/').at(-1);
    if (path.includes('/git/commits/')) return Response.json(commits.get(oid));
    if (path.includes('/git/trees/')) return Response.json({ sha: oid, truncated: false, tree: trees.get(oid) });
    if (path.includes('/git/blobs/')) return Response.json(blobs.get(oid));
    assert.fail('Unexpected Git read');
  };
  const repo = new GitHubSkillRepository({ owner: 'fixture', repo: 'library', branch: 'main', repositoryId: 7 },
    async capability => ({ token: `fixture-${capability}`, permissions: { contents: capability } }), fetcher);
  return { repo, fetcher, requests, refUpdates, setMutationMode: mode => { mutationMode = mode; }, replace: next => { head = save(next); return head; } };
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

test('executable resources survive archive import, edits, Git revisions and export', async () => {
  const script = 'scripts/example.sh';
  const scriptIn = skill => skill.files.find(file => file.path === script);
  const source = files.map(item => ({ ...item, executable: item.path === script }));
  const { repo, replace, refUpdates, setMutationMode } = githubFixture();
  const prior = replace([]);
  const imported = importSkillArchive(exportSkillArchive(validateSkillPackage(id, source)));
  const created = await repo.write(id, null, imported.files, 'fixture-user');
  assert.equal(refUpdates[0].beforeOid, prior.commit);
  let stored = await repo.read(id, created.commit, created.revision);
  assert.equal(scriptIn(stored).executable, true);
  assert.equal(stored.files.find(file => file.path === 'references/guides/rules.md').executable, false);
  const replaced = stored.files.map(item => item.path === script ? file(script, '#!/bin/sh\nprintf replaced\n') : item);
  const edited = await repo.write(id, created.revision, replaced, 'fixture-user');
  assert.notEqual(edited.revision, created.revision);
  stored = await repo.read(id);
  assert.match(scriptIn(stored).bytes.toString(), /replaced/);
  assert.equal(scriptIn(stored).executable, true);
  const exportState = skill => skill.files.map(item => [item.path, item.executable, [...item.bytes]]);
  assert.deepEqual(exportState(importSkillArchive(exportSkillArchive(stored))), exportState(stored));
  const plain = stored.files.map(item => ({ ...item, executable: false }));
  const modeOnly = await repo.write(id, edited.revision, plain, 'fixture-user');
  assert.notEqual(modeOnly.revision, edited.revision);
  assert.equal(scriptIn(await repo.read(id)).executable, false);
  assert.equal(scriptIn(await repo.read(id, edited.commit, edited.revision)).executable, true);
  assert.deepEqual(await repo.write(id, modeOnly.revision, plain, 'fixture-user'), modeOnly);
  setMutationMode('bad-mode');
  await assert.rejects(repo.write(id, modeOnly.revision, source, 'fixture-user'), /skill_unavailable/);
  assert.equal(refUpdates.length, 3);
  assert.equal(await repo.head(), modeOnly.commit);
  setMutationMode('branch-rule');
  await assert.rejects(repo.write(id, modeOnly.revision, source, 'fixture-user'), /skill_mode_publish_denied/);
  assert.equal(await repo.head(), modeOnly.commit);
  setMutationMode('lost');
  await assert.rejects(repo.write(id, modeOnly.revision, source, 'fixture-user'), /skill_mutation_uncertain/);
  assert.equal(refUpdates.length, 5);
  stored = await repo.read(id);
  assert.equal(scriptIn(stored).executable, true);
  setMutationMode(undefined);
  await repo.write(id, stored.revision, null, 'fixture-user');
  await assert.rejects(repo.read(id), /skill_missing/);
});

test('mode-aware publication rejects a stale head after staging even when it moves backwards', async () => {
  const { repo, replace, refUpdates, setMutationMode } = githubFixture();
  const previous = replace(files);
  setMutationMode('rewind');
  await assert.rejects(repo.write(id, previous.revision,
    files.map(item => ({ ...item, executable: item.path.startsWith('scripts/') })), 'fixture-user'), /skill_conflict/);
  assert.equal(refUpdates.length, 1);
  assert.equal(refUpdates[0].beforeOid, previous.commit);
  assert.equal(await repo.head(), sha('older-ancestor'));
});

test('Skill editor imports executable metadata and preserves it through replacement, API save and export', async t => {
  const { fetcher } = githubFixture();
  const script = 'scripts/example.sh';
  const archive = exportSkillArchive(validateSkillPackage(id, files.map(file => ({ ...file, executable: file.path === script }))));
  const require = installTsxHook(), Module = require('node:module');
  const originalLoad = Module._load;
  const { AppRouterContext } = require('next/dist/shared/lib/app-router-context.shared-runtime');
  Module._load = function(name, ...args) {
    if (name === 'next/link') return function FixtureLink(props) { return React.createElement('a', props); };
    if (name === '@/lib/auth') return { requireApiRepositoryAccess: async () => ({ session: { login: 'fixture-user' },
      access: { owner: 'fixture', repo: 'library', repositoryId: 7, installationCredentialProvider: async capability => ({
        token: `fixture-${capability}`, permissions: { contents: capability },
      }) } }) };
    return originalLoad.call(this, name, ...args);
  };
  let route, SkillPackageEditor;
  try {
    ({ SkillPackageEditor } = require('../components/SkillPackageEditor.tsx'));
    route = require('../app/api/skills/[id]/route.ts');
  } finally { Module._load = originalLoad; }
  const previous = { fetch: globalThis.fetch, act: globalThis.IS_REACT_ACT_ENVIRONMENT };
  const params = { params: Promise.resolve({ id }) };
  let tree, destination;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.fetch = (url, init) => url.startsWith('/api/skills/') ? route.PUT(new Request(`https://adt.example${url}`, init), params) : fetcher(url, init);
  t.after(async () => {
    await act(async () => tree?.unmount());
    globalThis.fetch = previous.fetch;
    globalThis.IS_REACT_ACT_ENVIRONMENT = previous.act;
  });
  await act(async () => {
    tree = create(React.createElement(AppRouterContext.Provider, { value: { replace: path => { destination = path; } } },
      React.createElement(SkillPackageEditor)));
  });
  const upload = (input, name, bytes) => input.props.onChange({ target: { files: [new File([bytes], name)], value: name } });
  await act(async () => upload(tree.root.findByProps({ accept: '.tar' }), 'skill.tar', archive));
  await act(async () => tree.root.findByType('select').props.onChange({ target: { value: script } }));
  const executable = () => tree.root.findByProps({ type: 'checkbox' });
  assert.equal(executable().props.checked, true);
  await act(async () => tree.root.findByType('textarea').props.onChange({ target: { value: '#!/bin/sh\nprintf edited\n' } }));
  assert.equal(executable().props.checked, true);
  const replacement = tree.root.findAllByType('label').find(label => label.children[0] === 'Replace ');
  await act(async () => upload(replacement.findByProps({ type: 'file' }), 'example.sh', '#!/bin/sh\nprintf replacement\n'));
  assert.equal(executable().props.checked, true);
  const save = tree.root.findAllByType('button').find(button => button.children.join('') === 'Save package');
  await act(async () => save.props.onClick());
  assert.equal(destination, `/artifacts/skills/${id}`);
  const result = await route.GET(new Request(`https://adt.example/api/skills/${id}?download=1`), params);
  assert.equal(result.status, 200);
  const exported = importSkillArchive(new Uint8Array(await result.arrayBuffer()));
  assert.equal(exported.files.find(file => file.path === script).executable, true);
  assert.equal(exported.files.find(file => file.path.endsWith('rules.md')).executable, false);
  assert.match(Buffer.from(exported.files.find(file => file.path === script).bytes).toString(), /replacement/);
});

test('admission pins the selected block and native retrieval uses exact revisions and paths', async () => {
  const { repo, requests, replace } = githubFixture();
  const admitted = replace(files);
  const grant = { id, revision: admitted.revision };
  const agent = { id: 'reviewer', connectionKey: 'native', skills: [grant] };
  const another = { id: 'another', connectionKey: 'native' };
  const node = (nodeId, agentId) => ({ id: nodeId, blockType: 'agent', blockVersion: 4,
    config: { agentId, executionOverrides: ['skills', 'tools'] } });
  const run = { executionPlan: { planVersion: 2, nodes: [node('left', agent.id), node('right', another.id)] },
    agentSnapshots: { [agent.id]: agent, [another.id]: another }, connectionSnapshots: { native: { adapter: 'ollama-chat' } } };
  await assert.rejects(freezeRunSkills(run, [{ nodeId: 'right', skills: { selected: [grant] } }], false, repo), /skill_configuration/);
  const codex = { ...run, connectionSnapshots: { native: { adapter: 'codex-runner' } } };
  assert.equal((await freezeRunSkills(codex, [], false, repo)).catalogues[agent.id][0].revision, grant.revision);
  await assert.rejects(freezeRunSkills({ ...codex, agentSnapshots: { ...codex.agentSnapshots,
    [agent.id]: { ...agent, securityProfileId: 'review' } } }, [], false, repo), /skill_initial_review_required/);
  await assert.rejects(freezeRunSkills({ ...run, connectionSnapshots: { native: { adapter: 'work-iq-rest' } } }, [], false, repo), /skill_unsupported/);
  await assert.rejects(freezeRunSkills(run, [{ nodeId: 'left', skills: { selected: [{ id, revision: '0'.repeat(40) }] } }], false, repo), /skill_changed/);
  const requiredRun = { ...run, agentSnapshots: { ...run.agentSnapshots, [agent.id]: { ...agent, skills: [{ ...grant, mandatory: true }] } } };
  await assert.rejects(freezeRunSkills(requiredRun, [{ nodeId: 'left', skills: { selected: [], allowlist: [] } }], false, repo), /skill_configuration/);
  const selected = [{ nodeId: 'left', skills: { selected: [grant] } }];
  const withTools = toolRestrictions => ({ ...run, executionPlan: { ...run.executionPlan,
    nodes: [{ ...run.executionPlan.nodes[0], config: { ...run.executionPlan.nodes[0].config, toolRestrictions } }, run.executionPlan.nodes[1]] } });
  const withAgent = settings => ({ ...run, agentSnapshots: { ...run.agentSnapshots, [agent.id]: { ...agent, ...settings } } });
  const beforeAdmission = requests.length;
  await assert.rejects(freezeRunSkills(withTools({ allowlist: [] }), selected, false, repo), /skill_initial_tool_disabled/);
  await assert.rejects(freezeRunSkills({ ...requiredRun, executionOverrides: [{ nodeId: 'left', tools: [] }] }, [], false, repo), /skill_initial_tool_disabled/);
  await assert.rejects(freezeRunSkills(withTools({ requireApproval: ['adt_skill'] }), selected, false, repo), /skill_initial_review_required/);
  await assert.rejects(freezeRunSkills(withAgent({ toolApproval: 'approval' }), selected, false, repo), /skill_initial_review_required/);
  await assert.rejects(freezeRunSkills(withAgent({ securityProfileId: 'review', skills: [{ ...grant, mandatory: true }] }), [], false, repo), /skill_initial_review_required/);
  assert.equal(requests.length, beforeAdmission);
  assert.equal(executionOptions(withAgent({ toolApproval: 'approval' }), false)[0].skillInitialConflict, 'skill_initial_review_required');
  await assert.rejects(validateConversationExecution(requiredRun, [{ nodeId: 'left', tools: [] }], false), /skill_initial_tool_disabled/);
  await assert.rejects(validateConversationExecution(withAgent({ toolApproval: 'approval' }), selected, false), /skill_initial_review_required/);
  assert.ok(await freezeRunSkills(withAgent({ toolApproval: 'approval' }), [], false, repo));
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
