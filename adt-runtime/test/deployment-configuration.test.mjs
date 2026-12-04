import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { optionalSecretValue, secretValue } from "../dist/deployment-secrets.js";
import { configureObjectStorage } from "../dist/object-storage.js";
import { readRuntimePostgresConfiguration } from "../dist/postgres-configuration.js";

test("explicit values and paths resolve without fallback on invalid configuration", async t => {
  const folder = await mkdtemp(join(tmpdir(), "adt-secrets-"));
  t.after(() => rm(folder, { recursive: true }));
  const file = join(folder, "auth");
  await writeFile(file, "example-from-file\n");
  const name = "ADT_RUNTIME_AUTH_SECRET";
  assert.equal(secretValue(name, { [name]: "direct-value" }), "direct-value");
  assert.equal(secretValue(name, { [name + "_FILE"]: file }), "example-from-file");
  assert.throws(() => secretValue(name, { [name]: "", [name + "_FILE"]: file }), /_ambiguous$/);
  assert.throws(() => secretValue(name, { [name]: " \n" }), /_empty$/);
  assert.throws(() => secretValue(name, { [name + "_FILE"]: "" }), /_unreadable$/);
  assert.throws(() => secretValue(name, { [name + "_FILE"]: folder }), /_unreadable$/);
  assert.throws(() => secretValue(name, { [name + "_FILE"]: join(folder, "missing") }), /_unreadable$/);
  await writeFile(file, " \r\n");
  assert.throws(() => secretValue(name, { [name + "_FILE"]: file }), /_empty$/);
  assert.throws(() => secretValue("TEST_REQUIRED_CREDENTIAL", {}), /_missing$/);
  assert.equal(optionalSecretValue("TEST_OPTIONAL_CREDENTIAL", {}), undefined);
});

test("Runtime defaults the PostgreSQL port and existing key path without masking invalid overrides", () => {
  const env = { ADT_RUNTIME_DB_HOST: "db", ADT_RUNTIME_DB_NAME: "adt", ADT_RUNTIME_DB_USER: "runtime",
    ADT_RUNTIME_DB_PASSWORD: "disposable-password" };
  const resolved = readRuntimePostgresConfiguration(env);
  assert.equal(resolved.keyPath, "/runtime-keys/root.json");
  assert.equal(resolved.pool.port, 5432);
  assert.equal(readRuntimePostgresConfiguration({ ...env, ADT_RUNTIME_ROOT_KEY_FILE: "/key/override.json" }).keyPath, "/key/override.json");
  assert.equal(readRuntimePostgresConfiguration({ ...env, ADT_RUNTIME_DB_PORT: "5433" }).pool.port, 5433);
  assert.throws(() => readRuntimePostgresConfiguration({ ...env, ADT_RUNTIME_DB_PASSWORD_FILE: "/missing" }), /postgres_configuration_invalid/);
  assert.throws(() => readRuntimePostgresConfiguration({ ...env, ADT_RUNTIME_ROOT_KEY_FILE: "" }), /postgres_configuration_invalid/);
});

test("S3 is optional and explicitly invalid optional credentials are scoped to storage", () => {
  assert.deepEqual(configureObjectStorage({}), { failure: "storage_not_configured" });
  const env = { ADT_RUNTIME_S3_ENDPOINT: "http://object-storage:7070", ADT_RUNTIME_S3_REGION: "eu-west-2",
    ADT_RUNTIME_S3_BUCKET: "adt-files", ADT_RUNTIME_S3_ACCESS_KEY_ID: "test-id", ADT_RUNTIME_S3_SECRET_ACCESS_KEY: "test-secret" };
  assert.equal(configureObjectStorage(env).settings.pathStyle, true);
  assert.deepEqual(configureObjectStorage({ ...env, ADT_RUNTIME_S3_SESSION_TOKEN_FILE: "" }), { failure: "storage_configuration_invalid" });
  assert.deepEqual(configureObjectStorage({ ...env, ADT_RUNTIME_S3_SECRET_ACCESS_KEY_FILE: "/missing" }), { failure: "storage_configuration_invalid" });
});
