import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initializeRuntimeDatabase, runtimePostgresPool } from "../../adt-runtime/dist/postgres.js";
import { PostgresWorkflowDatabase } from "../../adt-runtime/dist/workflow-database.js";
import { createRuntimeApplication } from "../../adt-runtime/dist/workflow-application.js";
import { readKnowledgeSettings, saveKnowledgeSettings } from "../../lib/knowledge-settings.ts";
import { KnowledgeSearchIndex } from "../../lib/knowledge-search-index.ts";
import { ToolPermissionStore } from "../../lib/tool-permission-store.ts";
import { knowledgeFixture, document } from "../support/knowledge-fixture.mjs";
import { context } from "../support/advisor-fixtures.mjs";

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
  await cp(fileURLToPath(new URL("../../adt-runtime/migrations/", import.meta.url)), prior, {
    recursive: true, filter: name => !name.endsWith("0023_application_configuration.sql"),
  });
  pool = runtimePostgresPool({ connectionString: url });
  const keyPath = join(keyDirectory, "root.json");
  const previous = await initializeRuntimeDatabase(pool, keyPath, new URL("./prior-migrations/", `file://${keyPath}`));
  installation = await initializeRuntimeDatabase(pool, keyPath);
  assert.equal(installation.rootKey.vaultKey(scope.repositoryId, 1), previous.rootKey.vaultKey(scope.repositoryId, 1));
  db = new PostgresWorkflowDatabase(pool);
});

after(async () => {
  await pool?.end();
  if (keyDirectory) await rm(keyDirectory, { recursive: true });
});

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
