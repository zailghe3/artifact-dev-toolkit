import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { pathToFileURL } from "node:url";
import { initializeRuntimeDatabase, runtimePostgresPool } from "../../adt-runtime/dist/postgres.js";
import { PostgresWorkflowDatabase } from "../../adt-runtime/dist/workflow-database.js";
import { createRuntimeApplication } from "../../adt-runtime/dist/workflow-application.js";
import { createRuntimeServer } from "../../adt-runtime/dist/server.js";
import { recordManagementNonce } from "../../adt-runtime/dist/operational-settings.js";
import { readKnowledgeSettings, saveKnowledgeSettings } from "../../lib/knowledge-settings.ts";
import { KnowledgeSearchIndex } from "../../lib/knowledge-search-index.ts";
import { ToolPermissionStore } from "../../lib/tool-permission-store.ts";
import { knowledgeFixture, document } from "../support/knowledge-fixture.mjs";
import { context } from "../support/advisor-fixtures.mjs";
import { installTsxHook } from "../render-tsx.mjs";

const url = process.env.ADT_TEST_CONFIGURATION_POSTGRES_URL;
const settings = { connectionId: "openai-primary", model: "text-embedding-3-small", dimensions: 1536, protocol: "native" };
const legacy = { ADT_RUNTIME_EMBEDDING_CONNECTION: settings.connectionId, ADT_RUNTIME_EMBEDDING_MODEL: settings.model,
  ADT_RUNTIME_EMBEDDING_DIMENSIONS: String(settings.dimensions) };
const scope = { ...context, repositoryId: 1001 };
let pool, db, keyDirectory, installation;

before(async () => {
  if (!url) return;
  keyDirectory = await mkdtemp(join(tmpdir(), "adt-config-postgres-"));
  const prior = join(keyDirectory, "prior-migrations");
  const migrationSource = new URL("../../adt-runtime/migrations/", import.meta.url);
  const historical = (await readdir(migrationSource)).filter(name =>
    /^\d{4}_[a-z0-9_]+\.sql$/.test(name) && Number(name.slice(0, 4)) <= 22).sort();
  assert.deepEqual(historical.map(name => Number(name.slice(0, 4))), Array.from({ length: 22 }, (_, index) => index + 1));
  await mkdir(prior);
  await Promise.all(historical.map(name => copyFile(new URL(name, migrationSource), join(prior, name))));
  pool = runtimePostgresPool({ connectionString: url });
  const keyPath = join(keyDirectory, "root.json");
  const previous = await initializeRuntimeDatabase(pool, keyPath, pathToFileURL(prior + "/"));
  const historicalMigrations = await pool.query("SELECT name, checksum FROM schema_migrations ORDER BY name");
  installation = await initializeRuntimeDatabase(pool, keyPath);
  const upgradedMigrations = await pool.query("SELECT name, checksum FROM schema_migrations ORDER BY name");
  assert.deepEqual(upgradedMigrations.rows.slice(0, historical.length), historicalMigrations.rows);
  assert.ok(upgradedMigrations.rows.some(row => row.name === "0024_skill_snapshots.sql"));
  assert.equal((await pool.query("SELECT skill_snapshot FROM workflow_runs LIMIT 0")).fields[0].name, "skill_snapshot");
  assert.equal(installation.rootKey.vaultKey(scope.repositoryId, 1), previous.rootKey.vaultKey(scope.repositoryId, 1));
  db = new PostgresWorkflowDatabase(pool);
});

after(async () => {
  await pool?.end();
  if (keyDirectory) await rm(keyDirectory, { recursive: true });
});

async function permissionBoundary(t, { repositoryId, actorId, env, permissionFetcher }) {
  const authSecret = "configuration-test-runtime-authentication-secret";
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const makeApplication = () => createRuntimeApplication({ pool, ...installation, env, permissionFetcher });
  let application = makeApplication();
  const runtime = await createRuntimeServer({ host: "127.0.0.1", port: 0, authSecret, privateKeyPem: privateKey,
    revision: "configuration-integration", control: command => application.store(command),
    recordManagementNonce: (nonce, time) => recordManagementNonce(pool, nonce, time), logger() {} });
  await runtime.listen();
  t.after(async () => { await application.stop(); await runtime.close(); });
  const config = { baseUrl: `http://127.0.0.1:${runtime.server.address().port}`, authSecret };
  const require = installTsxHook();
  const { runtimeControl } = require("../lib/runtime-service-client.ts");
  const control = command => runtimeControl(config, { repositoryId, ...command });
  const Module = require("node:module"), original = Module._load;
  const routePath = require.resolve("../app/api/settings/permissions/route.ts");
  const current = { actorId, repositoryId };
  Module._load = function(request, ...args) {
    if (request === "@/lib/auth") return {
      requireApiRepositoryAccess: async (_request, options) => {
        assert.equal(options.fresh, true);
        return { session: { githubId: current.actorId }, access: { repositoryId: current.repositoryId } };
      },
    };
    if (request === "@/lib/workflow-services") return { workflowRuntimeCommand: control };
    return original.call(this, request, ...args);
  };
  let route;
  try { route = require(routePath); }
  finally { Module._load = original; delete require.cache[routePath]; }
  const endpoint = "https://adt.example/api/settings/permissions";
  return {
    current, control,
    read: () => route.GET(new Request(endpoint)),
    edit: change => route.PUT(new Request(endpoint, { method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify(change) })),
    async restart() { await application.stop(); application = makeApplication(); },
  };
}

async function expectPermissionFailure(response, status, code, guidance) {
  assert.equal(response.status, status);
  const body = await response.json();
  assert.equal(body.code, code);
  assert.match(body.error, guidance);
  assert.equal(body.diagnostic.httpStatus, status);
  assert.equal(body.diagnostic.result, "operation_rejected");
  assert.doesNotMatch(JSON.stringify(body), /private upstream details|broken\[login\]/);
}

test("knowledge settings import once and never restore a disabled configuration", { skip: !url }, async () => {
  const key = scope.repositoryId;
  const [first, simultaneous] = await Promise.all([readKnowledgeSettings(db, key, legacy), readKnowledgeSettings(db, key, legacy)]);
  assert.deepEqual(first, simultaneous);
  assert.deepEqual(first, { enabled: true, settings, revision: 1, migrationInvalid: false });
  await assert.rejects(saveKnowledgeSettings(db, key, { enabled: false, settings }, 1, 10, async () => false), /permission_denied/);
  const disabled = await saveKnowledgeSettings(db, key, { enabled: false, settings }, 1, 10, async () => true);
  assert.equal(disabled.revision, 2);
  await assert.rejects(saveKnowledgeSettings(db, key, { enabled: true, settings }, 1, 10, async () => true), /knowledge_settings_conflict/);
  assert.deepEqual(await readKnowledgeSettings(db, key, legacy), disabled);
  const invalid = await readKnowledgeSettings(db, scope.repositoryId + 1, {
    ADT_RUNTIME_EMBEDDING_MODEL: "incomplete",
  });
  assert.deepEqual(invalid, { enabled: false, settings: null, revision: 1, migrationInvalid: true });
});

test("permission migration, delegation, revocation and recovery use stable repository-scoped identities", { skip: !url }, async () => {
  const env = { ADT_TOOL_APPROVERS: "Approver", ADT_TOOL_OPERATORS: "operator",
    ADT_TOOL_POLICY_ADMINS: "policy", ADT_PERMISSION_RECOVERY_ADMINISTRATORS: "1001:10" };
  const ids = { approver: 21, operator: 22, policy: 23, delegated: 24 };
  const identities = async input => {
    const login = new URL(String(input)).pathname.split("/").at(-1);
    return ids[login] ? Response.json({ login, id: ids[login] }) : new Response(null, { status: 404 });
  };
  const roles = new ToolPermissionStore(db, env, scope.repositoryId, identities);
  await roles.initialize();
  assert.equal(await roles.has(21, "approver"), true);
  assert.equal(await roles.has(22, "operator"), true);
  assert.equal(await roles.has(22, "approver"), false);
  assert.equal(await roles.has(23, "policy_admin"), true);
  assert.equal(await roles.has(23, "knowledge_maintainer"), true);
  assert.equal(await roles.has(10, "operator"), false);
  assert.equal(await roles.hasApproved({ decided_by: "Approver" }), true);
  const delegate = { subject: { login: "delegated" }, role: "permission_admin", granted: true };
  await assert.rejects(roles.edit(23, delegate), /permission_denied/);
  await assert.rejects(roles.edit(10, { ...delegate, subject: { login: "unconfirmed" } }), /permission_identity_unknown/);
  await roles.edit(10, delegate);
  assert.equal(await roles.has(24, "permission_admin"), true);
  await assert.rejects(roles.edit(24, { ...delegate, subject: { login: "policy" } }), /permission_denied/);
  await assert.rejects(roles.edit(24, { ...delegate, role: "operator" }), /permission_denied/);
  await roles.edit(24, { subject: { githubId: 21 }, role: "approver", granted: false });
  const restarted = new ToolPermissionStore(db, env, scope.repositoryId, () => assert.fail("migration replayed"));
  assert.equal(await restarted.hasApproved({ decided_by_id: 21, decided_by: "renamed" }), false);
  assert.equal(await restarted.hasApproved({ decided_by: "Approver" }), false);
  assert.equal(await restarted.has(21, "approver"), false);
  await restarted.edit(10, { subject: { githubId: 24 }, role: "permission_admin", granted: false });
  assert.equal(await restarted.has(24, "permission_admin"), false);
  const record = await restarted.inspect(10);
  assert.equal(record.recovery, true);
  assert.ok(record.audit.some(entry => entry.actorId === 24 && entry.subjectId === 21 && !entry.granted));
  const application = createRuntimeApplication({ pool, ...installation, env });
  assert.equal(await application.store({ operation: "permissions.check", repositoryId: scope.repositoryId, actorId: 21, role: "approver" }), false);
  assert.equal(await application.hasPermission(scope.repositoryId, 22, "operator"), true);
  await assert.rejects(application.store({ operation: "knowledge.index", repositoryId: scope.repositoryId, scope,
    action: "refresh", actor: "policy", actorId: 21 }), /permission_denied/);
  await assert.rejects(application.store({ operation: "knowledge.index", repositoryId: scope.repositoryId, scope,
    action: "refresh", actor: "policy" }), /permission_denied/);
  const other = new ToolPermissionStore(db, { ADT_PERMISSION_RECOVERY_ADMINISTRATORS: env.ADT_PERMISSION_RECOVERY_ADMINISTRATORS },
    scope.repositoryId + 1, identities);
  assert.equal(await other.has(10, "permission_admin"), false);
  assert.equal(await other.has(22, "operator"), false);
});

test("a recovery administrator can explicitly grant and revoke their own operational authority", { skip: !url }, async t => {
  const repositoryId = scope.repositoryId + 10, recoveryId = 101, delegateId = 102;
  const env = { ADT_PERMISSION_RECOVERY_ADMINISTRATORS: `${repositoryId}:${recoveryId}` };
  const boundary = await permissionBoundary(t, { repositoryId, actorId: recoveryId, env,
    permissionFetcher: async input => {
      const login = new URL(String(input)).pathname.split("/").at(-1);
      assert.ok(["recovery-user", "delegate-user"].includes(login));
      return Response.json({ login, id: login === "recovery-user" ? recoveryId : delegateId });
    } });
  const policyMutation = (repo, name) => boundary.control({ operation: "policy", repositoryId: repo, method: "begin",
    actorId: recoveryId, requiresPolicy: true, arguments: [name, null, false] });
  const grant = (login, role) => boundary.edit({ subject: { login }, role, granted: true });
  const initial = await (await boundary.read()).json();
  assert.deepEqual({ canManage: initial.canManage, recovery: initial.recovery, grants: initial.grants },
    { canManage: true, recovery: true, grants: [] });
  await assert.rejects(policyMutation(repositoryId, "before-grant"), /permission_denied/);
  for (const role of ["policy_admin", "approver"]) assert.equal((await grant("recovery-user", role)).status, 200);
  assert.equal((await grant("recovery-user", "permission_admin")).status, 403);
  await boundary.restart();
  assert.equal(await boundary.control({ operation: "permissions.check", actorId: recoveryId, role: "approver" }), true);
  assert.match(await policyMutation(repositoryId, "after-grant"), /^[0-9a-f-]{36}$/);
  await assert.rejects(policyMutation(repositoryId + 1, "different-repo"), /permission_denied/);
  boundary.current.repositoryId++;
  assert.equal((await (await boundary.read()).json()).canManage, false);
  assert.equal((await grant("recovery-user", "policy_admin")).status, 403);
  boundary.current.repositoryId--;
  assert.equal((await grant("delegate-user", "permission_admin")).status, 200);
  boundary.current.actorId = delegateId;
  assert.equal((await grant("delegate-user", "approver")).status, 403);
  assert.equal((await grant("recovery-user", "operator")).status, 403);
  boundary.current.actorId = recoveryId;
  for (const role of ["policy_admin", "approver"]) {
    assert.equal((await boundary.edit({ subject: { githubId: recoveryId }, role, granted: false })).status, 200);
  }
  await boundary.restart();
  await assert.rejects(policyMutation(repositoryId, "after-revocation"), /permission_denied/);
  assert.equal(await boundary.control({ operation: "permissions.check", actorId: recoveryId, role: "approver" }), false);
  const final = await (await boundary.read()).json();
  assert.equal(final.canManage, true);
  assert.equal(final.recovery, true);
  assert.ok(final.grants.every(grant => grant.githubId !== recoveryId));
  assert.deepEqual(final.audit.filter(entry => entry.subjectId === recoveryId).map(({ actorId, role, granted }) => [actorId, role, granted]),
    [[recoveryId, "approver", false], [recoveryId, "policy_admin", false], [recoveryId, "approver", true], [recoveryId, "policy_admin", true]]);
});

test("permission migration reports safe API errors and imports atomically after correction or retry", { skip: !url }, async t => {
  const repositoryId = scope.repositoryId + 12, actorId = 201;
  const env = { ADT_TOOL_APPROVERS: "valid-user,broken[login]" };
  let outage = "unknown", requests = 0;
  const boundary = await permissionBoundary(t, { repositoryId, actorId, env,
    permissionFetcher: async input => {
      requests++;
      const login = new URL(String(input)).pathname.split("/").at(-1);
      if (login === "valid-user") return Response.json({ login, id: 202 });
      if (outage === "unknown") return new Response("private upstream details", { status: 404 });
      if (outage === "transient") throw new Error("private upstream details");
      return Response.json({ login, id: 203 });
    } });
  await expectPermissionFailure(await boundary.read(), 503, "permission_migration_invalid", /invalid GitHub username/);
  env.ADT_TOOL_APPROVERS = "valid-user,retry-user";
  await expectPermissionFailure(await boundary.read(), 503, "permission_migration_scope_required", /recovery administrator for this repository/);
  env.ADT_PERMISSION_RECOVERY_ADMINISTRATORS = "invalid";
  await expectPermissionFailure(await boundary.read(), 503, "permission_recovery_configuration_invalid", /repositoryId:githubUserId/);
  assert.equal(requests, 0);
  env.ADT_PERMISSION_RECOVERY_ADMINISTRATORS = `${repositoryId}:${actorId}`;
  await expectPermissionFailure(await boundary.read(), 503, "permission_migration_identity_unknown", /Verify the usernames/);
  const untouched = async () => {
    for (const table of ["tool_permission_initializations", "tool_permission_grants", "tool_permission_legacy_identities", "tool_permission_audit"]) {
      assert.equal(await db.prepare(`SELECT 1 FROM ${table} WHERE repository_id=?`).bind(repositoryId).first(), null);
    }
  };
  await untouched();
  outage = "transient";
  await expectPermissionFailure(await boundary.read(), 503, "permission_migration_unavailable", /Retry loading repository permissions/);
  await untouched();
  outage = "recovered";
  const imported = await (await boundary.read()).json();
  assert.deepEqual(imported.grants.map(grant => grant.githubId).sort(), [202, 203]);
  const lookupsAfterImport = requests;
  assert.deepEqual(await (await boundary.read()).json(), imported);
  assert.equal((await boundary.edit({ subject: { githubId: 202 }, role: "approver", granted: false })).status, 200);
  await boundary.restart();
  assert.deepEqual((await (await boundary.read()).json()).grants.map(grant => grant.githubId), [203]);
  assert.equal(requests, lookupsAfterImport);
});

test("a batch completing after a configuration change cannot publish stale pgvector results", { skip: !url }, async () => {
  const raceScope = { ...scope, repositoryId: scope.repositoryId + 2 };
  const key = raceScope.repositoryId;
  const current = await readKnowledgeSettings(db, key, legacy);
  const git = knowledgeFixture();
  git.add(document("entry"));
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const released = new Promise(resolve => { finish = resolve; });
  const old = new KnowledgeSearchIndex(db, raceScope, git.repository, async () => ({
    key: "old-configuration", provider: "openai", model: "old-model", dimensions: 3, batchSize: 8,
    current: async tx => (await tx.prepare("SELECT revision FROM knowledge_embedding_settings WHERE repository_id=?")
      .bind(key).first("revision")) === current.revision,
    async embed(inputs) {
      enter();
      await released;
      return inputs.map(() => [1, 0, 0]);
    },
  }));
  const work = old.manage("refresh");
  await Promise.race([entered, work.then(() => assert.fail("indexing did not call the provider"))]);
  try {
    const next = await saveKnowledgeSettings(db, key, { enabled: true, settings: { ...settings, model: "text-embedding-3-large" } },
      current.revision, 10, async () => true);
    assert.equal(next.revision, current.revision + 1);
  } finally { finish(); }
  assert.equal((await work).semantic, "index_incomplete");
  const ready = await db.prepare("SELECT 1 FROM knowledge_embeddings WHERE embedding_key=? AND status='ready'").bind("old-configuration").first();
  assert.equal(ready, null);
  const disabled = new KnowledgeSearchIndex(db, raceScope, git.repository, async () => assert.fail("disabled indexing called provider"),
    async () => ({ enabled: false, configuration: null, invalid: false }));
  const results = await disabled.search({ query: "retry" });
  assert.equal(results.retrieval.mode, "lexical");
  assert.equal(results.results[0]?.metadata.id, "entry");
});
