import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { loadConfiguration } from "../dist/configuration.js";
import { executorCodexConfigOverrides } from "../dist/app-server-client.js";

const keys = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const shared = { CODEX_RUNNER_SHARED_SECRET: "runner-test-credential" };

test("role ports and container SQLite defaults leave local and integrated Runner working", async () => {
  const controller = await loadConfiguration({ ...shared, CODEX_RUNNER_ROLE: "controller",
    CODEX_RUNNER_EXECUTOR_SIGNING_PRIVATE_KEY: keys.privateKey });
  assert.equal(controller.port, 8789);
  assert.equal(controller.redeployWebhook, undefined);
  assert.equal(controller.redeployConfigurationInvalid, false);
  const executorEnv = { ...shared, CODEX_RUNNER_ROLE: "executor", CODEX_RUNNER_EXECUTOR_VERIFYING_PUBLIC_KEY: keys.publicKey,
    CODEX_RUNNER_EXECUTOR_SIGNING_PRIVATE_KEY: keys.privateKey, CODEX_RUNNER_EXECUTOR_REDEPLOY_WEBHOOK: "https://restart.example/executor" };
  const local = await loadConfiguration(executorEnv);
  assert.equal(local.port, 8790);
  assert.equal(local.sqliteHome, undefined);
  const executor = await loadConfiguration({ ...executorEnv, CODEX_RUNNER_CONTAINER: "1" });
  assert.equal(executor.sqliteHome, "/data/codex-sqlite");
  assert.equal(executor.sqliteBackupRoot, "/data/codex/.adt/sqlite-backups");
  assert.equal(executor.sqliteBackupIntervalMs, 86_400_000);
  assert.equal(executor.sqliteBackupRetention, 14);
  assert.ok(executorCodexConfigOverrides({ CODEX_SQLITE_HOME: executor.sqliteHome }).includes('sqlite_home="/data/codex-sqlite"'));
  const repositories = await loadConfiguration({ ...executorEnv, CODEX_RUNNER_ROLE: "repository-manager", CODEX_RUNNER_CONTAINER: "1" });
  assert.equal(repositories.port, 8791);
  for (const isolated of [executor, repositories]) {
    assert.equal(isolated.executorSigningPrivateKey, undefined);
    assert.equal(isolated.sharedSecret, undefined);
    assert.equal(isolated.redeployWebhook, undefined);
  }
  const integrated = await loadConfiguration({ ...shared, CODEX_RUNNER_CONTAINER: "1" });
  assert.equal(integrated.sqliteHome, undefined);
  assert.equal(integrated.port, 8789);
  const overridden = await loadConfiguration({ ...executorEnv, PORT: "9770", CODEX_SQLITE_HOME: "/other/sqlite" });
  assert.equal(overridden.port, 9770);
  assert.equal(overridden.sqliteHome, "/other/sqlite");
  assert.ok(executorCodexConfigOverrides({ CODEX_SQLITE_HOME: overridden.sqliteHome }).includes('sqlite_home="/other/sqlite"'));
  assert.equal((await loadConfiguration({ ...shared, PORT: "9870" })).port, 9870);
});

test("Controller can use explicit legacy files and isolates invalid optional restart configuration", async t => {
  const root = await mkdtemp(join(tmpdir(), "adt-runner-configuration-"));
  t.after(() => rm(root, { recursive: true }));
  const signing = join(root, "old-signing.pem"), sharedFile = join(root, "old-shared"), catalogue = join(root, "old-catalogue.json");
  await Promise.all([writeFile(signing, keys.privateKey), writeFile(sharedFile, shared.CODEX_RUNNER_SHARED_SECRET),
    writeFile(catalogue, '{"schemaVersion":1,"environments":[]}')]);
  const env = { CODEX_RUNNER_ROLE: "controller", CODEX_RUNNER_SHARED_SECRET_FILE: sharedFile,
    CODEX_RUNNER_EXECUTOR_SIGNING_PRIVATE_KEY_FILE: signing, CODEX_RUNNER_ENVIRONMENTS_FILE: catalogue };
  const controller = await loadConfiguration({ ...env, CODEX_RUNNER_EXECUTOR_REDEPLOY_WEBHOOK_FILE: join(root, "missing-webhook") });
  assert.equal(controller.sharedSecret, shared.CODEX_RUNNER_SHARED_SECRET);
  assert.equal(controller.environmentsFile, catalogue);
  assert.equal(controller.redeployWebhook, undefined);
  assert.equal(controller.redeployConfigurationInvalid, true);
  await assert.rejects(loadConfiguration({ ...env, CODEX_RUNNER_SHARED_SECRET: "" }), /ambiguous_shared_secret_configuration/);
  await assert.rejects(loadConfiguration({ ...env, CODEX_RUNNER_EXECUTOR_SIGNING_PRIVATE_KEY_FILE: "" }), /file_unreadable/);
});
