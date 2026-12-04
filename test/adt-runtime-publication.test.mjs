import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const workflow = readFileSync(new URL('../.github/workflows/publish-adt-runtime.yml', import.meta.url), 'utf8');
const main = readFileSync(new URL('../.github/workflows/main-orchestrator.yml', import.meta.url), 'utf8');
const stack = readFileSync(new URL('../adt-runtime/docker-stack.example.yml', import.meta.url), 'utf8');
const maintenanceStack = readFileSync(new URL('../adt-runtime/docker-stack.maintenance.example.yml', import.meta.url), 'utf8');
const dockerfile = readFileSync(new URL('../adt-runtime/Dockerfile', import.meta.url), 'utf8');

test('trusted Runtime publication is reusable and targets Docker Hub only', () => {
  assert.match(workflow, /workflow_call:[\s\S]*commit_sha:[\s\S]*required: true/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /\n  push:/);
  assert.match(workflow, /node scripts\/reconcile-runtime-publication\.mjs/);
  assert.doesNotMatch(workflow, /ghcr\.io|packages: write|self-hosted|portainer|shepherd/i);

});

test('Main publishes Runtime only from canonical component impact and immutable target SHA', () => {
  const job = main.slice(main.indexOf('  publish-runtime:'), main.indexOf('  publish-runner:'));
  assert.match(job, /needs\.classify\.outputs\.publish_runtime == 'true'/);
  assert.match(job, /uses: \.\/\.github\/workflows\/publish-adt-runtime\.yml/);
  assert.match(job, /commit_sha: \$\{\{ needs\.resolve-context\.outputs\.target_sha \}\}/);
  assert.match(job, /integration_already_verified: \$\{\{/);
  assert.match(job, /DOCKERHUB_TOKEN: \$\{\{ secrets\.DOCKERHUB_TOKEN \}\}/);
});

test('Runtime publisher verifies exact source before testing or publishing', () => {
  assert.match(workflow, /TARGET_SHA: \$\{\{ inputs\.commit_sha \|\| github\.sha \}\}/);
  assert.match(workflow, /ref: \$\{\{ inputs\.commit_sha \|\| github\.sha \}\}/);
  assert.match(workflow, /test "\$\(git rev-parse HEAD\)" = "\$\{TARGET_SHA\}"/);
  assert.match(workflow, /ADT_RUNTIME_REVISION="\$\{\{ steps\.source\.outputs\.source_sha \}\}"/);
  assert.doesNotMatch(workflow, /ADT_RUNTIME_REVISION="\$GITHUB_SHA"/);
});

test('publication reuses same-job Runtime build and only skips integration after the trusted main gate', () => {
  const runtimeInstall = workflow.indexOf('Install ADT Runtime dependencies in isolation');
  const runtimeTest = workflow.indexOf('Test exact merged Runtime source in isolation');
  const rootInstall = workflow.indexOf('Install root integration dependencies');
  const integrationTest = workflow.indexOf('Test control-plane and ADT Runtime integration using tested Runtime build');
  const imageBuild = workflow.indexOf('Build and smoke-test exact image');
  const login = workflow.indexOf('Authenticate to Docker Hub');
  const push = workflow.indexOf('Reconcile current Runtime publication under immutable and moving tags');
  assert.ok(runtimeInstall >= 0 && runtimeInstall < runtimeTest);
  assert.ok(runtimeTest < rootInstall && rootInstall < integrationTest);
  assert.ok(integrationTest < imageBuild && imageBuild < login && login < push);
  assert.match(workflow.slice(runtimeInstall, runtimeTest), /working-directory: adt-runtime[\s\S]*run: npm ci/);
  assert.match(workflow.slice(runtimeTest, rootInstall), /run: npm test/);
  assert.doesNotMatch(workflow.slice(runtimeTest, rootInstall), /npm run typecheck/);
  assert.match(workflow.slice(rootInstall, integrationTest), /if: inputs\.integration_already_verified != true/);
  assert.match(workflow.slice(integrationTest, imageBuild), /if: inputs\.integration_already_verified != true[\s\S]*node --test test\/integration\/workflow-runtime-integration\.test\.mjs/);
  assert.match(workflow, /integration_already_verified:[\s\S]*default: false/);
});

test('Runtime runs as non-root and PostgreSQL uses a private network and single-writer updates', () => {
  assert.match(stack, /image: poulti\/adt-runtime:latest/);
  assert.match(stack, /external: true/);
  assert.match(stack, /limits:/);
  assert.doesNotMatch(stack, /docker\.sock|provider.*key/i);
  const databaseService = stack.slice(stack.indexOf('  postgres:'), stack.indexOf('\nsecrets:'));
  assert.match(databaseService, /image: postgres:\d+\.\d+-alpine@sha256:[a-f0-9]{64}/);
  assert.doesNotMatch(databaseService, /ports:|ingress/);
  assert.match(databaseService, /networks: \[database\]/);
  assert.match(databaseService, /replicas: 1[\s\S]*node.labels.adt-postgres[\s\S]*order: stop-first/);
  assert.match(stack, /database: \{driver: overlay, internal: true\}/);
  assert.match(stack, /runtime-keys:\/runtime-keys/);
  assert.match(stack, /postgres-data:\/var\/lib\/postgresql\/data/);
  assert.match(dockerfile, /USER node/);
  assert.doesNotMatch(dockerfile, /VOLUME|ghcr\.io/);
});

test('image revision is build-owned and Runtime key identity needs no separately provisioned secret', () => {
  assert.match(dockerfile, /printf '%s' "\$ADT_RUNTIME_REVISION" > \/runtime\/REVISION/);
  assert.doesNotMatch(dockerfile, /ENV ADT_RUNTIME_REVISION/);
  assert.doesNotMatch(stack, /ADT_RUNTIME_REVISION|ADT_RUNTIME_KEY_ID|adt_runtime_key_id/);
  assert.doesNotMatch(stack, /ADT_RUNTIME_PRIVATE_KEY|adt_runtime_private_key/);
  assert.doesNotMatch(stack, /REDEPLOY_WEBHOOK|redeploy_webhook/i);
  assert.match(workflow, /smoke-image\.sh adt-runtime:verified "\$\{\{ steps\.source\.outputs\.source_sha \}\}"/);
});

test('optional maintenance overlay mounts all fixed external webhook secrets without changing the base stack', () => {
  assert.doesNotMatch(maintenanceStack, /image:|ADT_RUNTIME_AUTH_SECRET|ADT_RUNTIME_PRIVATE_KEY|docker\.sock/);
  const overlay = parse(maintenanceStack).services['adt-runtime'];
  assert.equal(overlay.environment, undefined);
  assert.deepEqual(overlay.secrets.map(secret => secret.target), ['ADT_Runtime_Redeploy_Webhook',
    'Codex_Runner_Controller_Redeploy_Webhook', 'Codex_Runner_Executor_Redeploy_Webhook',
    'Codex_Runner_Repository_Manager_Redeploy_Webhook']);
  assert.equal((maintenanceStack.match(/external: true/g) ?? []).length, 4);
  for (const name of ['ADT_Runtime_Redeploy_Webhook', 'Codex_Runner_Controller_Redeploy_Webhook', 'Codex_Runner_Executor_Redeploy_Webhook', 'Codex_Runner_Repository_Manager_Redeploy_Webhook']) assert.match(maintenanceStack, new RegExp(`name: ${name}`));
});

test('Swarm examples connect Runtime and Runner Controller on the existing shared overlay', () => {
  const existingPostgresStack = readFileSync(new URL('../adt-runtime/docker-stack.existing-postgres.example.yml', import.meta.url), 'utf8');
  const runnerStack = parse(readFileSync(new URL('../codex-runner/docker-stack.split.example.yml', import.meta.url), 'utf8'));
  const sharedSecret = 'Codex_Runner_Shared_Secret';
  const controller = runnerStack.services['codex-runner-controller'];

  assert.deepEqual(runnerStack.networks['traefik-overlay'], { external: true });
  assert.deepEqual(controller.networks, ['traefik-overlay', 'codex-runner-control-overlay']);
  assert.equal(controller.ports, undefined);
  assert.equal(controller.environment.CODEX_RUNNER_SHARED_SECRET_FILE, undefined);
  assert.ok(controller.secrets.includes(sharedSecret));
  assert.equal(runnerStack.secrets[sharedSecret].external, true);

  for (const example of [stack, existingPostgresStack]) {
    const configuration = parse(example);
    const runtime = configuration.services['adt-runtime'];
    assert.deepEqual(runtime.networks, ['ingress', 'database']);
    assert.deepEqual(configuration.networks.ingress, { external: true, name: 'traefik-overlay' });
    assert.equal(runtime.environment.CODEX_RUNNER_TRANSPORT, 'swarm-internal');
    assert.equal(runtime.environment.CODEX_RUNNER_BASE_URL, 'http://codex-runner-controller:8789');
    assert.equal(runtime.environment.CODEX_RUNNER_SHARED_SECRET_FILE, undefined);
    assert.ok(runtime.secrets.includes(sharedSecret));
    assert.equal(configuration.secrets[sharedSecret].external, true);
    assert.equal(runtime.environment.CODEX_RUNNER_ACCESS_CLIENT_ID_FILE, undefined);
    assert.equal(runtime.environment.CODEX_RUNNER_ACCESS_CLIENT_SECRET_FILE, undefined);
  }
});
