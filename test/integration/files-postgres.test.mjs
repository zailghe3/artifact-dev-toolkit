import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { initializeRuntimeDatabase, runtimePostgresPool } from "../../adt-runtime/dist/postgres.js";
import { configureObjectStorage } from "../../adt-runtime/dist/object-storage.js";
import { FileService } from "../../adt-runtime/dist/file-service.js";
import { createRuntimeServer } from "../../adt-runtime/dist/server.js";
import { createRuntimeApplication } from "../../adt-runtime/dist/workflow-application.js";
import { recordManagementNonce } from "../../adt-runtime/dist/operational-settings.js";
import { runtimeControl } from "../../lib/runtime-service-client.ts";
import { gatewayFileCommand, gatewayFileTransfer } from "../../lib/file-gateway.ts";
import { signedDigestHeaders } from "../../lib/adt-runtime-client.ts";
import { compileWorkflowV2ExecutionPlan, workflowDefinitionSchema } from "../../lib/workflow-definitions.ts";
import { conversationRunKey } from "../../adt-runtime/src/conversation-contract.ts";
import { context, agent, run } from "../support/advisor-fixtures.mjs";
import { deterministicConnection } from "../../lib/workflow-connections.ts";

const { S3Client, CreateBucketCommand, PutBucketPolicyCommand, HeadBucketCommand, PutObjectCommand,
  CreateMultipartUploadCommand, ListMultipartUploadsCommand } = createRequire(new URL("../../adt-runtime/package.json", import.meta.url))("@aws-sdk/client-s3");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const scope = { repositoryId: 42, actorId: 123 };
const bucket = "adt-files";
let endpoint = process.env.ADT_TEST_FILES_ENDPOINT;
const database = process.env.ADT_TEST_FILES_POSTGRES_URL;

test("VersityGW POSIX sidecar storage and PostgreSQL preserve signed binary files, versions and admitted inputs", {
  skip: (!database || !endpoint) && "Run adt-runtime/scripts/test-postgres.sh", timeout: 180_000,
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "adt-files-postgres-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pool = runtimePostgresPool({ connectionString: database });
  t.after(() => pool.end());
  const keyPath = join(directory, "root.json");
  const installation = await initializeRuntimeDatabase(pool, keyPath);
  const accessKeyId = "adt-test-application", secretAccessKey = "adt-test-application-secret";
  const s3 = credentials => new S3Client({ endpoint, region: "eu-west-2", forcePathStyle: true, credentials, maxAttempts: 1 });
  const admin = s3({ accessKeyId: "adt-test-root", secretAccessKey: "adt-test-root-secret" });
  let client = s3({ accessKeyId, secretAccessKey });
  t.after(() => { admin.destroy(); client.destroy(); });
  for (const Bucket of [bucket, "another-bucket"])
    await admin.send(new CreateBucketCommand({ Bucket, CreateBucketConfiguration: { LocationConstraint: "eu-west-2" } }));
  const statement = (actions, resource) => ({ Effect: "Allow", Principal: { AWS: [accessKeyId] }, Action: actions, Resource: resource });
  await admin.send(new PutBucketPolicyCommand({ Bucket: bucket, Policy: JSON.stringify({ Version: "2012-10-17", Statement: [
    statement(["s3:ListBucket", "s3:ListBucketMultipartUploads"], `arn:aws:s3:::${bucket}`),
    statement(["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload"],
      [`arn:aws:s3:::${bucket}/files/*`, `arn:aws:s3:::${bucket}/diagnostics/*`]),
  ] }) }));
  await assert.rejects(client.send(new HeadBucketCommand({ Bucket: "another-bucket" })), error => error.$metadata.httpStatusCode === 403);
  await assert.rejects(client.send(new CreateBucketCommand({ Bucket: "denied-creation" })), error => error.$metadata.httpStatusCode === 403);
  await assert.rejects(client.send(new PutObjectCommand({ Bucket: bucket, Key: "other/prefix", Body: "denied" })),
    error => error.$metadata.httpStatusCode === 403);

  const credentials = { ADT_RUNTIME_S3_ACCESS_KEY_ID: accessKeyId, ADT_RUNTIME_S3_SECRET_ACCESS_KEY: secretAccessKey };
  const storageConfiguration = () => configureObjectStorage({ ...credentials, ADT_RUNTIME_S3_ENDPOINT: endpoint, ADT_RUNTIME_S3_BUCKET: bucket,
    ADT_RUNTIME_S3_REGION: "eu-west-2", ADT_RUNTIME_S3_MAX_UPLOAD_BYTES: String(8 * 1024 * 1024) });
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" } });
  const authSecret = "adt-test-files-binary-transport-secret";
  const env = { ADT_RUNTIME_AUTH_SECRET: authSecret, ADT_RUNTIME_WRAPPING_PUBLIC_KEY: keys.publicKey, WORKFLOW_ENABLE_DETERMINISTIC_TEST_CONNECTION: "true" };
  let runtime, application, config, service, storage;
  async function start(configuration = storageConfiguration()) {
    storage = configuration.adapter;
    service = new FileService(pool, configuration);
    application = createRuntimeApplication({ pool, ...installation, env, files: service });
    runtime = await createRuntimeServer({ files: service, host: "127.0.0.1", port: 0, authSecret, privateKeyPem: keys.privateKey,
      revision: "files-integration", control: application.store, recordManagementNonce: (nonce, time) => recordManagementNonce(pool, nonce, time), logger() {} });
    await runtime.listen();
    config = { baseUrl: `http://127.0.0.1:${runtime.server.address().port}`, authSecret };
    env.ADT_RUNTIME_BASE_URL = config.baseUrl;
  }
  async function stop() {
    await application?.stop();
    if (runtime) { runtime.server.closeAllConnections(); await runtime.close(); runtime = undefined; }
  }
  t.after(stop);
  await start();
  const command = (command, actor = scope) => gatewayFileCommand(config, actor, command);
  const transfer = (selection, kind, bytes, checksum = sha(bytes ?? ""), actor = scope) => gatewayFileTransfer(config, actor, selection, kind,
    new Request("http://localhost", { method: kind === "upload" ? "PUT" : "GET",
      ...(kind === "upload" ? { body: bytes, headers: { "content-type": "application/octet-stream", "x-adt-file-sha256": checksum } } : {}) }));
  async function reserve(filename, bytes, options = {}) {
    const upload = { filename, size: bytes.length, sha256: sha(bytes), requestId: randomUUID(), source: "library", ...options };
    const result = await command({ action: "reserve", upload });
    assert.equal(result.status, 200, JSON.stringify(await result.clone().json()));
    const { id, versionId, status } = await result.json();
    assert.equal(status, "pending");
    return { selection: { id, versionId }, upload };
  }
  const setAge = id => pool.query("UPDATE file_versions SET operation_expires_at=now()-interval '1 second' WHERE id=$1", [id]);
  const checked = async response => { assert.equal(response.status, 200, JSON.stringify(await response.clone().json())); return response.json(); };

  assert.equal((await checked(await command({ action: "readiness" }))).state, "bucket_accessible");
  assert.deepEqual(await checked(await command({ action: "validate" })), { state: "operational" });
  assert.equal((await fetch(config.baseUrl + "/v1/files", { method: "POST" })).status, 401);

  const bytes = Buffer.from("# Stored evidence\n\nimmutable original\n");
  const { selection, upload } = await reserve("evidence.md", bytes);
  assert.equal((await command({ action: "list", query: "evid", state: "active", sort: "modified", offset: 0 })).status, 200);
  assert.equal((await command({ action: "get", id: selection.id }, { ...scope, repositoryId: 43 })).status, 404);
  assert.equal((await transfer(selection, "upload", bytes, sha(bytes), { ...scope, actorId: 111 })).status, 403);
  assert.equal((await transfer(selection, "upload", Buffer.from("wrong data"), sha(bytes))).status, 422);
  assert.equal((await checked(await command({ action: "reserve", upload }))).status, "pending");
  const stored = await checked(await transfer(selection, "upload", bytes));
  assert.equal(stored.sha256, sha(bytes));
  assert.equal(stored.extraction, "ready");
  assert.equal(stored.hasText, true);
  assert.equal((await checked(await command({ action: "reserve", upload }))).status, "available");
  assert.equal((await transfer(selection, "download", undefined, undefined, { ...scope, repositoryId: 43 })).status, 404);
  const download = await transfer(selection, "download");
  assert.match(download.headers.get("content-disposition"), /^attachment;.*evidence.md$/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);

  const repeatedPath = `/v1/file-content/42/123/${selection.id}/${selection.versionId}/download`;
  const headers = await signedDigestHeaders(authSecret, "GET", repeatedPath, createHash("sha256").digest("base64url"), randomUUID());
  assert.equal((await fetch(config.baseUrl + repeatedPath, { headers })).status, 200);
  await stop();
  execFileSync("docker", ["restart", process.env.ADT_TEST_FILES_CONTAINER], { stdio: "ignore" });
  endpoint = "http://" + execFileSync("docker", ["port", process.env.ADT_TEST_FILES_CONTAINER, "7070/tcp"], { encoding: "utf8" }).trim();
  client.destroy();
  client = s3({ accessKeyId, secretAccessKey });
  await start();
  assert.equal((await fetch(config.baseUrl + repeatedPath, { headers })).status, 401);
  for (let attempt = 0; attempt < 20; attempt++) {
    if ((await checked(await command({ action: "readiness" }))).state === "bucket_accessible") break;
    await delay(250);
  }
  assert.deepEqual(Buffer.from(await (await transfer(selection, "download")).arrayBuffer()), bytes);

  const part = Buffer.alloc(5 * 1024 * 1024 + 1, 42);
  const large = (await reserve("multipart.bin", part)).selection;
  assert.equal((await checked(await transfer(large, "upload", part))).sha256, sha(part));
  assert.equal(sha(Buffer.from(await (await transfer(large, "download")).arrayBuffer())), sha(part));
  const abandoned = (await reserve("abandoned.bin", part)).selection;
  const abandonedKey = `files/42/${abandoned.versionId}`;
  await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: abandonedKey }));
  await pool.query("UPDATE file_versions SET status='uncertain' WHERE id=$1", [abandoned.versionId]);
  await setAge(abandoned.versionId);
  assert.equal((await checked(await command({ action: "reconcile" }))).failed, 1);
  assert.equal((await client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: abandonedKey }))).Uploads?.length ?? 0, 0);

  const uncertain = (await reserve("recover.txt", bytes)).selection;
  const path = join(directory, "object");
  await writeFile(path, bytes);
  await storage.put(`files/42/${uncertain.versionId}`, path, bytes.length, sha(bytes));
  await pool.query("UPDATE file_versions SET status='uncertain' WHERE id=$1", [uncertain.versionId]);
  await setAge(uncertain.versionId);
  assert.equal((await checked(await command({ action: "reconcile" }))).recovered, 1);
  assert.deepEqual(Buffer.from(await (await transfer(uncertain, "download")).arrayBuffer()), bytes);

  const definition = workflowDefinitionSchema.parse({ schemaVersion: 2, id: "attached-evidence", name: "Attached evidence", description: "", status: "draft",
    nodes: [{ id: "analyse", blockType: "agent", blockVersion: 2, config: { agentId: agent.id, context: { includeFiles: true } } }],
    edges: [], limits: { maxStepExecutions: 4 } });
  const safeAgent = { ...agent, connectionKey: "deterministic-test", tools: undefined };
  const connection = deterministicConnection(env);
  async function launch(selection, turn) {
    const submission = { conversationId: randomUUID(), turnId: randomUUID(), after: null,
      target: { kind: "workflow", id: definition.id }, message: "", exactTurnIds: [], files: [selection], ...turn };
    const snapshot = run({ workflow: definition, executionPlan: compileWorkflowV2ExecutionPlan(definition, [safeAgent]),
      agents: [safeAgent], connections: [connection], initialInput: submission.message, clientIdempotencyKey: conversationRunKey(submission) });
    const request = { operation: "runs.launch", repositoryId: 42, snapshot, initiatorId: scope.actorId, conversation: submission };
    return { result: await runtimeControl(config, request), request };
  }
  const { result: first, request } = await launch(selection);
  assert.equal((await runtimeControl(config, request)).runId, first.runId);
  const second = (await launch(selection)).result;
  application.start();
  for (let attempt = 0; attempt < 80; attempt++) {
    const status = (await pool.query("SELECT status FROM workflow_runs WHERE id=$1", [first.runId])).rows[0]?.status;
    if (["succeeded", "failed"].includes(status)) break;
    await delay(150);
  }
  const execution = (await pool.query("SELECT status,final_output AS output,failure_message AS failure FROM workflow_runs WHERE id=$1", [first.runId])).rows[0];
  assert.equal(execution.status, "succeeded", execution.failure);
  assert.match(execution.output, /immutable original/);
  assert.notEqual(second.runId, first.runId);
  const detail = await runtimeControl(config, { operation: "runs.detail", repositoryId: context.repositoryId, runId: first.runId });
  assert.equal(detail.files[0].versionId, selection.versionId);
  const replacementBytes = Buffer.from("changed content");
  const replacement = (await reserve("new.txt", replacementBytes, { fileId: selection.id })).selection;
  await checked(await transfer(replacement, "upload", replacementBytes));
  assert.deepEqual(Buffer.from(await (await transfer(selection, "download")).arrayBuffer()), bytes);
  const file = await checked(await command({ action: "get", id: selection.id }));
  assert.equal(file.current.id, replacement.versionId);
  assert.equal(file.uses.length, 2);
  const archived = await checked(await command({ action: "archive", id: file.id, revision: file.revision }));
  assert.equal((await command({ action: "delete", id: file.id, revision: archived.revision, confirm: true })).status, 409);
  await assert.rejects(launch(selection), error => error.code === "file_selection_unavailable");
  const regeneration = { conversationId: randomUUID(), turnId: randomUUID(), after: null,
    target: request.conversation.target, message: "", exactTurnIds: [],
    fork: { mode: "regenerate", sourceId: first.conversationId, point: { id: first.turnId, generation: 1 } } };
  const regenerated = await runtimeControl(config, { ...request, conversation: regeneration, historicalGitReferences: [],
    snapshot: { ...request.snapshot, id: randomUUID(), clientIdempotencyKey: conversationRunKey(regeneration) } });
  const regeneratedDetail = await runtimeControl(config, { operation: "runs.detail", repositoryId: scope.repositoryId, runId: regenerated.runId });
  assert.equal(regeneratedDetail.files[0].versionId, selection.versionId);
  const removable = await checked(await command({ action: "get", id: large.id }));
  const archivedLarge = await checked(await command({ action: "archive", id: large.id, revision: removable.revision }));
  assert.equal((await checked(await command({ action: "delete", id: large.id, revision: archivedLarge.revision, confirm: true }))).completed, true);
  assert.equal((await transfer(large, "download")).status, 404);
  assert.equal((await command({ action: "reserve", upload: { ...upload, requestId: randomUUID(), size: 9 * 1024 * 1024 } })).status, 413);

  if (process.env.ADT_TEST_FILES_BROWSER === "1") {
    const { testFilesBrowser } = await import("./files-browser.mjs");
    assert.ok(process.env.ADT_TEST_FILES_WORKER_SCRIPT, "Set the Wrangler dry-run Worker bundle path.");
    await testFilesBrowser(process.env.ADT_TEST_FILES_WORKER_SCRIPT, config);
  }

  await stop();
  await start(configureObjectStorage({}));
  assert.equal((await checked(await command({ action: "readiness" }))).state, "storage_not_configured");
  assert.equal((await fetch(config.baseUrl + "/healthz")).status, 200);
  assert.ok((await launch(undefined, { files: undefined, message: "Text still works." })).result.runId);
});
