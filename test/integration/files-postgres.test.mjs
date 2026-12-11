import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { initializeRuntimeDatabase, runtimePostgresPool } from "../../adt-runtime/dist/postgres.js";
import { configureObjectStorage, FileFailure } from "../../adt-runtime/dist/object-storage.js";
import { FileService } from "../../adt-runtime/dist/file-service.js";
import { createRuntimeServer } from "../../adt-runtime/dist/server.js";
import { createRuntimeApplication } from "../../adt-runtime/dist/workflow-application.js";
import { recordManagementNonce } from "../../adt-runtime/dist/operational-settings.js";
import { runtimeControl } from "../../lib/runtime-service-client.ts";
import { gatewayFileCommand, gatewayFileTransfer } from "../../lib/file-gateway.ts";
import { signedDigestHeaders } from "../../lib/adt-runtime-client.ts";
import { compileWorkflowV2ExecutionPlan, workflowDefinitionSchema } from "../../lib/workflow-definitions.ts";
import { conversationRunKey } from "../../adt-runtime/src/conversation-contract.ts";
import { context, agent, connection as advisorConnection, run } from "../support/advisor-fixtures.mjs";
import { codexRunnerDescriptor, deterministicConnection } from "../../lib/workflow-connections.ts";

import { defaultAdvisorDefinitions } from "../../lib/advisor-default.ts";
import { WORKFLOW_INTERACTION_VERSION } from "../../adt-runtime/src/workflow-interaction-contract.ts";
import { ADVISOR_WORKFLOW_VERSION } from "../../adt-runtime/src/advisor-proposal-contract.ts";
import { DOCUMENT_CONTEXT_BYTES } from "../../adt-runtime/src/file-contract.ts";

const { S3Client, CreateBucketCommand, PutBucketPolicyCommand, HeadBucketCommand, PutObjectCommand,
  CreateMultipartUploadCommand, ListMultipartUploadsCommand } = createRequire(new URL("../../adt-runtime/package.json", import.meta.url))("@aws-sdk/client-s3");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
function revenueWorkbook(total) {
  return execFileSync("python3",["-c",`
import sys, zipfile
from io import BytesIO
folder = "http://schemas.openxmlformats.org"
sheet = folder + "/spreadsheetml/2006/main"
relations = folder + "/officeDocument/2006/relationships"
package = folder + "/package/2006/relationships"
types = folder + "/package/2006/content-types"
buffer = BytesIO()
with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as book:
    book.writestr("[Content_Types].xml", f'<Types xmlns="{types}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>')
    book.writestr("_rels/.rels", f'<Relationships xmlns="{package}"><Relationship Id="rId1" Type="{relations}/officeDocument" Target="xl/workbook.xml"/></Relationships>')
    book.writestr("xl/workbook.xml", f'<workbook xmlns="{sheet}" xmlns:r="{relations}"><sheets><sheet name="Analysis" sheetId="1" r:id="rId1"/></sheets></workbook>')
    book.writestr("xl/_rels/workbook.xml.rels", f'<Relationships xmlns="{package}"><Relationship Id="rId1" Type="{relations}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>')
    book.writestr("xl/worksheets/sheet1.xml", f'<worksheet xmlns="{sheet}"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Total revenue</t></is></c><c r="B1"><v>{int(sys.argv[1])}</v></c></row></sheetData></worksheet>')
sys.stdout.buffer.write(buffer.getvalue())
`,String(total)]);
}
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
  const recoveryActorId = 999;
  const env = { ADT_RUNTIME_AUTH_SECRET: authSecret, ADT_RUNTIME_WRAPPING_PUBLIC_KEY: keys.publicKey,
    ADT_PERMISSION_RECOVERY_ADMINISTRATORS: `${scope.repositoryId}:${recoveryActorId}`,
    WORKFLOW_ENABLE_DETERMINISTIC_TEST_CONNECTION: "true",
    CODEX_RUNNER_BASE_URL:"https://runner.example.test",CODEX_RUNNER_SHARED_SECRET:"fixture-runner-secret" };
  const advisorInputs = [];
  let delegatedFile;
  const broker = createServer((request,response)=>{
    request.resume();
    request.once("end",()=>{
      response.writeHead(200,{"content-type":"application/json"});
      response.end(JSON.stringify({protocolVersion:"adt-runtime-v1",ok:true,result:{token:"fixture-file-broker-token",
        permissions:{contents:"read"},expiresAt:new Date(Date.now()+60_000).toISOString()}}));
    });
  });
  await new Promise(resolve=>broker.listen(0,"127.0.0.1",resolve));
  t.after(()=>{broker.closeAllConnections();return new Promise(resolve=>broker.close(resolve));});
  env.ADT_RUNTIME_WORKER_URL=`http://127.0.0.1:${broker.address().port}`;
  const provider = async (url, init) => {
    assert.equal(new URL(url).pathname, "/v1/chat/completions");
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer fixture-advisor-credential");
    const body = JSON.parse(init.body);
    if(delegatedFile&&body.messages.some(message=>typeof message.content==="string"&&message.content.includes("Fixture mixed-team lead"))){
      const child=body.messages.find(message=>message.role==="tool");
      const answer=child?{content:`Consolidated: ${JSON.parse(child.content).result.output}`}:{content:null,tool_calls:[{
        id:"delegated-production",type:"function",function:{name:"adt_delegate",arguments:JSON.stringify({
          agentId:"workbook-specialist",objective:"Calculate revenue and create a workbook",files:[delegatedFile],
        })},
      }]};
      return Response.json({id:"mixed-files-fixture",object:"chat.completion",model:body.model,created:1,
        choices:[{index:0,finish_reason:child?"stop":"tool_calls",message:{role:"assistant",...answer}}]});
    }
    advisorInputs.push(body);
    const content = JSON.stringify({ version: 1, kind: "recommendations", answer: "Advisor reviewed the attached evidence.", recommendations: [] });
    if (body.stream) return new Response([
      { index: 0, delta: { role: "assistant", content }, finish_reason: null },
      { index: 0, delta: {}, finish_reason: "stop" },
    ].map(choice => 'data: ' + JSON.stringify({ id: "advisor-fixture", object: "chat.completion.chunk", choices: [choice] }) + "\n\n")
      .join("") + "data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    return Response.json({ id: "advisor-fixture", object: "chat.completion", model: "gpt-5", created: 1,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }] });
  };
  const codexStarts = [], codexJobs = new Map();
  let loseDeliveryOnce = true, loseRegistrationOnce = true, retainedMode;
  let filesOffline=false, acknowledgementFailure;
  const deliveryAcknowledgements=new Map();
  const runnerFetcher = async (target, init) => {
    assert.equal(new Headers(init.headers).get("x-codex-runner-secret"),"fixture-runner-secret");
    const {pathname} = new URL(target);
    if(pathname==="/v1/resource-capabilities")return Response.json({version:1,approvalBudget:true,deliveryAcknowledgement:true});
    if(pathname==="/v1/jobs/resources"){
      const submitted=JSON.parse(init.body);
      const input=submitted.resources.inputs[0];
      const rows=Buffer.from(input.base64,"base64").toString().trim().split("\n").slice(1);
      const total=rows.reduce((sum,row)=>sum+Number(row.split(",")[1]),0);
      const output=revenueWorkbook(total);
      const jobId=sha(submitted.idempotencyKey).slice(0,48);
      codexStarts.push({submitted,jobId});
      codexJobs.set(jobId,{output,mode:retainedMode,outputText:`The total revenue is ${total}.`,
        acknowledgementRequests:0, deliveryRequests:0, registrations:0});
      return Response.json({jobId,state:"queued"},{status:202});
    }
    const [,jobId,suffix]=/^\/v1\/jobs\/([a-f0-9]{48})(?:\/(deliverables))?$/.exec(pathname)??[];
    const job=codexJobs.get(jobId);
    if(!job)return Response.json({error:"not_found"},{status:404});
    if(suffix==="deliverables"){
      if(init.method==="POST"){
        job.acknowledgementRequests++;
        if(job.mode==="acknowledgement"&&acknowledgementFailure==="before_accept")
          throw new TypeError("simulated acknowledgement transport failure");
        const {digest}=JSON.parse(init.body);
        const prior=deliveryAcknowledgements.get(jobId);
        if(prior)assert.equal(digest,prior);
        deliveryAcknowledgements.set(jobId,digest);
        if(job.mode==="acknowledgement"&&acknowledgementFailure==="lost_response")
          throw new TypeError("simulated loss of the accepted acknowledgement response");
        return Response.json({jobId});
      }
      job.deliveryRequests++;
      if(job.mode==="missing")return Response.json({jobId,delivery:{status:"collection_failed"}});
      if(job.mode==="invalid")return Response.json({jobId,delivery:{status:"ready",files:[{filename:"bad.txt",mediaType:"text/plain",base64:"WA==",size:1,sha256:"a".repeat(64)}]}});
      if(loseDeliveryOnce){loseDeliveryOnce=false;throw new TypeError("simulated lost delivery response")}
      return Response.json({jobId,delivery:{status:"ready",files:[{filename:"analysis.xlsx",mediaType:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        base64:job.output.toString("base64"),size:job.output.length,sha256:sha(job.output)},
        ...(job.mode==="partial"?[{filename:"notes.txt",mediaType:"text/plain",base64:"WA==",size:1,sha256:sha("X")}]:[])]}});
    }
    return Response.json({jobId,state:"completed",resourcesPrepared:true,outputText:job.outputText});
  };
  let runtime, application, config, service, storage;
  async function start(configuration = storageConfiguration()) {
    storage = configuration.adapter;
    service = new FileService(pool, configuration);
    const register = service.registerCodexDeliverable.bind(service);
    service.registerCodexDeliverable = async (...args) => {
      const [authority,activation,file]=args;
      const job=codexJobs.get(activation.jobId);
      if(job)job.registrations++;
      if(job?.mode==="partial"&&file.filename==="notes.txt"&&filesOffline){
        await pool.query("UPDATE workflow_step_attempts SET provider_poll_count=720 WHERE run_id=$1 AND provider_task_id=$2",
          [authority.runId,activation.jobId]);
        throw new Error("simulated temporary loss of the Files service");
      }
      const result = await register(...args);
      if (loseRegistrationOnce) {
        loseRegistrationOnce = false;
        throw new Error("simulated lost registration response after commit");
      }
      return result;
    };
    application = createRuntimeApplication({ pool, ...installation, env, files: service, providerFetcher: provider,runnerFetcher,
      permissionFetcher: async () => Response.json({ id: scope.actorId, login: "fixture-user" }) });
    runtime = await createRuntimeServer({ files: service, host: "127.0.0.1", port: 0, authSecret, privateKeyPem: keys.privateKey,
      revision: "files-integration", canOperateFiles: (repositoryId, actorId) => application.hasPermission(repositoryId, actorId, "operator"),
      providerHttp: { fetcher: provider }, control: application.store, recordManagementNonce: (nonce, time) => recordManagementNonce(pool, nonce, time), logger() {} });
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
  const versionRow = async ({ versionId }) => (await pool.query("SELECT * FROM file_versions WHERE id=$1", [versionId])).rows[0];
  const checked = async response => { assert.equal(response.status, 200, JSON.stringify(await response.clone().json())); return response.json(); };

  assert.equal((await checked(await command({ action: "readiness" }))).state, "bucket_accessible");
  assert.equal((await command({ action: "validate" })).status, 403);
  await runtimeControl(config, { operation: "permissions", repositoryId: scope.repositoryId, actorId: recoveryActorId,
    change: { subject: { login: "fixture-user" }, role: "operator", granted: true } });
  assert.equal((await command({ action: "reconcile" }, { ...scope, actorId: 111 })).status, 403);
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
  const abandonedKey = (await versionRow(abandoned)).object_key;
  await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: abandonedKey }));
  await pool.query("UPDATE file_versions SET status='uncertain' WHERE id=$1", [abandoned.versionId]);
  await setAge(abandoned.versionId);
  assert.equal((await checked(await command({ action: "reconcile" }))).failed, 1);
  assert.equal((await client.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: abandonedKey }))).Uploads?.length ?? 0, 0);

  const uncertain = (await reserve("recover.txt", bytes)).selection;
  const path = join(directory, "object");
  await writeFile(path, bytes);
  await storage.put((await versionRow(uncertain)).object_key, path, bytes.length, sha(bytes));
  await pool.query("UPDATE file_versions SET status='uncertain' WHERE id=$1", [uncertain.versionId]);
  await setAge(uncertain.versionId);
  assert.equal((await checked(await command({ action: "reconcile" }))).recovered, 1);
  assert.deepEqual(Buffer.from(await (await transfer(uncertain, "download")).arrayBuffer()), bytes);

  // Pause one replica after it claims the row. A second replica can proceed only after the lease expires.
  const racing = (await reserve("recovery-race.txt", bytes)).selection;
  const racingKey = (await versionRow(racing)).object_key;
  await storage.put(racingKey, path, bytes.length, sha(bytes));
  await pool.query("UPDATE file_versions SET status='uncertain' WHERE id=$1", [racing.versionId]);
  await setAge(racing.versionId);
  const competingConfiguration = storageConfiguration();
  const competingService = new FileService(pool, competingConfiguration);
  const originalGet = competingConfiguration.adapter.get.bind(competingConfiguration.adapter);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  competingConfiguration.adapter.get = async (key, signal) => {
    if (key !== racingKey) return originalGet(key, signal);
    entered.resolve();
    await resume.promise;
    throw new FileFailure("storage_object_corrupt");
  };
  const stale = competingService.reconcile(scope);
  try {
    await Promise.race([entered.promise, stale.then(() => { throw new Error("Recovery did not claim the expected version"); })]);
    const claim = await versionRow(racing);
    const competing = await service.reconcile(scope);
    assert.equal(competing.recovered + competing.failed + competing.deferred, 0);
    assert.equal((await versionRow(racing)).operation_token, claim.operation_token);
    await setAge(racing.versionId);
    assert.equal((await service.reconcile(scope)).recovered, 1);
  } finally { resume.resolve(); }
  assert.equal((await stale).deferred, 1);
  assert.equal((await versionRow(racing)).status, "available");
  assert.deepEqual(Buffer.from(await (await transfer(racing, "download")).arrayBuffer()), bytes);

  const corrupted = await reserve("corrupted.txt", bytes);
  const damagedPath = join(directory, "corrupted");
  const damaged = Buffer.alloc(bytes.length, 42);
  await writeFile(damagedPath, damaged);
  const oldKey = (await versionRow(corrupted.selection)).object_key;
  await storage.put(oldKey, damagedPath, damaged.length, sha(damaged));
  await pool.query("UPDATE file_versions SET status='uncertain' WHERE id=$1", [corrupted.selection.versionId]);
  await setAge(corrupted.selection.versionId);
  assert.equal((await command({ action: "recover-upload", selection: corrupted.selection }, { ...scope, actorId: 111 })).status, 403);
  const originalRemove = storage.remove.bind(storage);
  storage.remove = async (key, signal) => {
    if (key === oldKey) throw new FileFailure("storage_unreachable");
    return originalRemove(key, signal);
  };
  try {
    const recovery = await checked(await command({ action: "reconcile" }));
    assert.equal(recovery.failed, 1);
    assert.equal(recovery.cleanupFailed, 1);
    assert.equal((await versionRow(corrupted.selection)).failure, "storage_object_corrupt");
    assert.equal((await checked(await command({ action: "readiness" }))).metrics.cleanupFailures, 1);
  } finally { storage.remove = originalRemove; }
  assert.deepEqual(await checked(await command({ action: "reserve", upload: corrupted.upload })),
    { ...corrupted.selection, status: "pending" });
  const newKey = (await versionRow(corrupted.selection)).object_key;
  assert.notEqual(newKey, oldKey);
  await checked(await transfer(corrupted.selection, "upload", bytes));
  await pool.query("UPDATE file_retired_objects SET eligible_at=now() WHERE object_key=$1", [oldKey]);
  assert.ok((await service.reconcile(scope)).cleaned >= 1);
  await assert.rejects(storage.info(oldKey), error => error.$metadata.httpStatusCode === 404);
  assert.deepEqual(Buffer.from(await (await transfer(corrupted.selection, "download")).arrayBuffer()), bytes);

  const unavailable = (await reserve("storage-outage.txt", bytes)).selection;
  await pool.query("UPDATE file_versions SET status='uncertain' WHERE id=$1", [unavailable.versionId]);
  await setAge(unavailable.versionId);
  const serviceGet = storage.get.bind(storage);
  storage.get = async () => { throw new FileFailure("storage_unreachable"); };
  try {
    assert.equal((await checked(await command({ action: "recover-upload", selection: unavailable }))).result, "deferred");
    assert.equal((await versionRow(unavailable)).status, "uncertain");
    assert.equal((await command({ action: "discard-upload", selection: unavailable })).status, 409);
  } finally { storage.get = serviceGet; }
  await setAge(unavailable.versionId);
  assert.deepEqual(await checked(await command({ action: "discard-upload", selection: unavailable })), { discarded: true });
  assert.equal((await command({ action: "get", id: unavailable.id })).status, 404);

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
  async function completed(runId) {
    let execution;
    for (let attempt = 0; attempt < 120; attempt++) {
      execution = (await pool.query("SELECT status,final_output AS output,failure_message AS failure FROM workflow_runs WHERE id=$1", [runId])).rows[0];
      if (["succeeded", "failed"].includes(execution?.status)) break;
      await delay(100);
    }
    assert.equal(execution?.status, "succeeded", execution?.failure??`Run ${runId} remained ${execution?.status}`);
    return execution;
  }
  const execution = await completed(first.runId);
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
  assert.equal(regeneratedDetail.files[0].textSha256, detail.files[0].textSha256);
  assert.equal((await command({ action: "discard-upload", selection })).status, 409);
  assert.equal((await command({ action: "recover-upload", selection })).status, 409);
  await checked(await command({ action: "reconcile" }));
  assert.deepEqual(Buffer.from(await (await transfer(selection, "download")).arrayBuffer()), bytes);

  const latePassage = "DISTINCTIVE ADVISOR PASSAGE AFTER EIGHT KIB";
  const longDocument = Buffer.from("source evidence ".repeat(4800) + "\n" + latePassage);
  const longSelection = (await reserve("long-advisor-evidence.txt", longDocument)).selection;
  await checked(await transfer(longSelection, "upload", longDocument));
  const credentialSecretRef = await runtimeControl(config, { operation: "vault", repositoryId: scope.repositoryId, method: "create",
    arguments: ["fixture-advisor-credential"] });
  const advisor = defaultAdvisorDefinitions(advisorConnection.key);
  const advisorSubmission = { conversationId: randomUUID(), turnId: randomUUID(), after: null, message: "Review the attached evidence.",
    target: { kind: "workflow", id: advisor.workflow.id }, exactTurnIds: [], files: [longSelection] };
  const advisorSnapshot = run({ workflow: advisor.workflow, agents: [advisor.agent], executionPolicy: "read-only",
    executionPlan: compileWorkflowV2ExecutionPlan(advisor.workflow, [advisor.agent]),
    connections: [{ ...advisorConnection, credentialSecretRef }], initialInput: advisorSubmission.message,
    clientIdempotencyKey: conversationRunKey(advisorSubmission) });
  const advisorLaunch = await runtimeControl(config, { operation: "runs.launch", repositoryId: scope.repositoryId, initiatorId: scope.actorId,
    snapshot: advisorSnapshot, conversation: advisorSubmission, advisorVersion: ADVISOR_WORKFLOW_VERSION, interactionVersion: WORKFLOW_INTERACTION_VERSION });
  await completed(advisorLaunch.runId);
  assert.equal(advisorInputs.length, 1);
  const requestBody = advisorInputs[0];
  const payload = requestBody.messages.findLast(message => message.role === "user").content;
  assert.match(payload, new RegExp(latePassage));
  assert.match(requestBody.messages.find(message => ["developer", "system"].includes(message.role)).content, /read-only native tools/);
  assert.deepEqual(new Set(requestBody.tools.map(tool => tool.function.name)), new Set(advisor.agent.tools));
  const advisorDetail = await runtimeControl(config, { operation: "runs.detail", repositoryId: scope.repositoryId, runId: advisorLaunch.runId });
  assert.equal(advisorDetail.run.executionPolicy, "read-only");
  assert.equal(advisorDetail.files[0].textBytes, longDocument.length);
  assert.equal(advisorDetail.files[0].contextBudget, DOCUMENT_CONTEXT_BYTES);
  assert.equal(advisorDetail.files[0].extractionRevision, 2);
  assert.equal(advisorDetail.files[0].textSha256, sha(longDocument));

  const finalPassage = "ATTACHMENT EXCERPT CHOSEN BY THE USER";
  const prefix = "evidence ".repeat(12000);
  const truncatedDocument = Buffer.from(prefix + finalPassage + " discarded tail");
  const truncatedSelection = (await reserve("choose-passage.txt", truncatedDocument)).selection;
  await checked(await transfer(truncatedSelection, "upload", truncatedDocument));
  await assert.rejects(launch(truncatedSelection), error => error.code === "file_context_acknowledgement_required");
  const automatic = await launch(truncatedSelection, { fileContextAcknowledged: true });
  assert.doesNotMatch((await completed(automatic.result.runId)).output, new RegExp(finalPassage));
  const excerpt = { start: Buffer.byteLength(prefix), end: Buffer.byteLength(prefix + finalPassage) };
  const chosen = await launch({ ...truncatedSelection, excerpt });
  assert.match((await completed(chosen.result.runId)).output, new RegExp(finalPassage));
  const chosenDetail = await runtimeControl(config, { operation: "runs.detail", repositoryId: scope.repositoryId, runId: chosen.result.runId });
  assert.equal(chosenDetail.files[0].textStart, excerpt.start);
  assert.equal(chosenDetail.files[0].textSha256, sha(finalPassage));
  assert.equal(chosenDetail.files[0].extractedBytes, truncatedDocument.length);
  for (const mode of ["edit", "regenerate"]) {
    const original = chosen.request;
    const fork = { conversationId: randomUUID(), turnId: randomUUID(), after: null, target: original.conversation.target,
      message: mode === "edit" ? "Revised question" : "", exactTurnIds: [],
      fork: { mode, sourceId: chosen.result.conversationId, point: { id: chosen.result.turnId, generation: 1 } } };
    const alternative = await runtimeControl(config, { ...original, conversation: fork, historicalGitReferences: [],
      snapshot: { ...original.snapshot, id: randomUUID(), initialInput: fork.message, clientIdempotencyKey: conversationRunKey(fork) } });
    const saved = await runtimeControl(config, { operation: "runs.detail", repositoryId: scope.repositoryId, runId: alternative.runId });
    assert.deepEqual(saved.files, chosenDetail.files);
    assert.match((await completed(alternative.runId)).output, new RegExp(finalPassage));
  }

  const incoming = Buffer.from("region,revenue\nUK,7\nNL,13\n");
  const dataset = (await reserve("dataset.csv",incoming)).selection;
  await checked(await transfer(dataset,"upload",incoming));
  await assert.rejects(launch({...dataset,original:true}),error=>error.code==="codex_integration_unavailable");
  const codexAgent = {...safeAgent,connectionKey:"codex-primary",adapterOptions:{environmentKey:"desk",collectDeliverables:true}};
  for(const kind of ["agent","workflow"]){
    const codexWorkflow = kind==="agent"?{...definition,id:`agent-${sha(codexAgent.id)}`,
      nodes:[{id:"respond",blockType:"agent",blockVersion:1,config:{agentId:codexAgent.id}}],
      limits:{maxStepExecutions:1}}:definition;
    const submission={conversationId:randomUUID(),turnId:randomUUID(),after:null,exactTurnIds:[],
      message:"Calculate total revenue",target:{kind,id:kind==="agent"?codexAgent.id:codexWorkflow.id},files:[{...dataset,original:true}]};
    const snapshot=run({workflow:codexWorkflow,executionPlan:compileWorkflowV2ExecutionPlan(codexWorkflow,[codexAgent]),
      agents:[codexAgent],connections:[codexRunnerDescriptor(true)],initialInput:submission.message,clientIdempotencyKey:conversationRunKey(submission)});
    const admitted=await runtimeControl(config,{operation:"runs.launch",repositoryId:scope.repositoryId,snapshot,
      initiatorId:scope.actorId,codexIntegrationVersion:1,conversation:submission});
    assert.match((await completed(admitted.runId)).output,/total revenue is 20/);
    const created=codexStarts.at(-1);
    assert.equal(created.submitted.resources.inputs[0].versionId,dataset.versionId);
    assert.equal(created.submitted.resources.inputs[0].sha256,sha(incoming));
    assert.doesNotMatch(created.submitted.prompt,/UK,7/);
    const result=await runtimeControl(config,{operation:"runs.detail",repositoryId:scope.repositoryId,runId:admitted.runId});
    assert.equal(result.files[0].mode,"original");
    const [delivery]=result.deliverables;
    assert.equal(result.deliverables.length,1);
    assert.equal(delivery.jobId,created.jobId);
    assert.equal(delivery.nodeId,kind==="agent"?"respond":"analyse");
    assert.equal(delivery.sha256,sha(codexJobs.get(created.jobId).output));
    assert.deepEqual(Buffer.from(await (await transfer({id:delivery.id,versionId:delivery.versionId},"download")).arrayBuffer()),codexJobs.get(created.jobId).output);
    const conversation=await runtimeControl(config,{operation:"conversations.detail",repositoryId:scope.repositoryId,
      scope:context,id:admitted.conversationId});
    assert.equal(conversation.turns[0].deliverables[0].versionId,delivery.versionId);
  }
  assert.equal(codexStarts.length,2);
  assert.equal(loseRegistrationOnce,false);
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM codex_deliverables")).rows[0].count,2);

  const recover=async(mode,verify)=>{
    retainedMode=mode;
    const workflow={...definition,id:`recovery-${mode}`};
    const submission={conversationId:randomUUID(),turnId:randomUUID(),after:null,exactTurnIds:[],
      message:"Calculate total revenue",target:{kind:"workflow",id:workflow.id},files:[{...dataset,original:true}]};
    const snapshot=run({workflow,executionPlan:compileWorkflowV2ExecutionPlan(workflow,[codexAgent]),
      agents:[codexAgent],connections:[codexRunnerDescriptor(true)],initialInput:submission.message,clientIdempotencyKey:conversationRunKey(submission)});
    const admitted=await runtimeControl(config,{operation:"runs.launch",repositoryId:scope.repositoryId,snapshot,
      initiatorId:scope.actorId,codexIntegrationVersion:1,conversation:submission});
    assert.match((await completed(admitted.runId)).output,/total revenue is 20/);
    const getDetail=()=>runtimeControl(config,{operation:"runs.detail",repositoryId:scope.repositoryId,runId:admitted.runId});
    const detail=await getDetail(),attempt=detail.attempts.find(value=>value.providerTaskId);
    assert.equal(detail.run.status,"succeeded");
    const command={operation:"runs.codex-delivery",repositoryId:scope.repositoryId,actorId:scope.actorId,
      runId:admitted.runId,target:{nodeId:attempt.stepId,iteration:attempt.iteration,attempt:attempt.attempt}};
    await assert.rejects(runtimeControl(config,{...command,actorId:111}),error=>error.code==="permission_denied");
    await verify({command,detail,attempt,getDetail});
  };
  filesOffline=true;
  await recover("partial",async({command,detail,attempt,getDetail})=>{
    assert.equal(attempt.providerState,"codex_collection_recoverable");
    assert.equal(detail.deliverables.length,1);
    const original=detail.deliverables[0].versionId;
    assert.deepEqual(await runtimeControl(config,command),{status:"deferred"});
    filesOffline=false;
    assert.deepEqual(await runtimeControl(config,command),{status:"registered",count:2,acknowledgement:"confirmed"});
    // A durable Files receipt can outlive the acknowledgement and status write.
    await pool.query("UPDATE workflow_step_attempts SET provider_state='codex_collection_recoverable' WHERE run_id=$1 AND provider_task_id=$2",
      [command.runId,attempt.providerTaskId]);
    assert.deepEqual(await runtimeControl(config,command),{status:"registered",count:2,acknowledgement:"confirmed"});
    const recovered=await getDetail();
    assert.equal(recovered.deliverables.length,2);
    assert.equal(recovered.deliverables.find(file=>file.filename==="analysis.xlsx").versionId,original);
    assert.equal(recovered.attempts.find(item=>item.providerTaskId===attempt.providerTaskId).providerState,"codex_collection_complete");
    assert.match(deliveryAcknowledgements.get(attempt.providerTaskId),/^[a-f0-9]{64}$/);
  });
  acknowledgementFailure="before_accept";
  await recover("acknowledgement",async({command,detail,attempt,getDetail})=>{
    const job=codexJobs.get(attempt.providerTaskId);
    const [file]=detail.deliverables;
    const selection={id:file.id,versionId:file.versionId};
    const pendingList={operation:"runs.list",repositoryId:scope.repositoryId,limit:100,pendingCleanupActorId:scope.actorId};
    const assertPending=async()=>assert.equal((await getDetail()).attempts.find(item=>item.attempt===attempt.attempt&&
      item.stepId===attempt.stepId).codexDeliveryAcknowledgement,"pending");
    assert.equal(attempt.status,"succeeded");
    assert.equal(attempt.providerState,"codex_collection_complete");
    assert.equal(attempt.codexDeliveryAcknowledgement,"pending");
    assert.equal(job.acknowledgementRequests,2);
    assert.equal(job.deliveryRequests,1);
    assert.equal(deliveryAcknowledgements.has(attempt.providerTaskId),false);
    assert.deepEqual(Buffer.from(await (await transfer(selection,"download")).arrayBuffer()),job.output);
    assert.ok((await runtimeControl(config,pendingList)).some(run=>run.id===command.runId));
    await assert.rejects(runtimeControl(config,{...pendingList,pendingCleanupActorId:111}),error=>error.code==="permission_denied");
    await assert.rejects(runtimeControl(config,{...command,repositoryId:scope.repositoryId+1}),error=>error.code==="run_not_found");
    assert.equal(job.acknowledgementRequests,2);

    await stop();
    await start();
    application.start();
    await assertPending();
    acknowledgementFailure="lost_response";
    assert.deepEqual(await runtimeControl(config,command),{status:"registered",count:1,acknowledgement:"pending"});
    assert.match(deliveryAcknowledgements.get(attempt.providerTaskId),/^[a-f0-9]{64}$/);
    assert.equal(job.acknowledgementRequests,4);
    await assertPending();

    acknowledgementFailure=undefined;
    const confirmed={status:"registered",count:1,acknowledgement:"confirmed"};
    assert.deepEqual(await runtimeControl(config,command),confirmed);
    assert.deepEqual(await runtimeControl(config,command),confirmed);
    assert.equal(job.acknowledgementRequests,5);
    assert.equal(job.deliveryRequests,1);
    assert.equal(job.registrations,1);
    const after=await getDetail();
    assert.equal(after.run.status,"succeeded");
    assert.deepEqual(after.deliverables,[file]);
    assert.equal(after.attempts.find(item=>item.providerTaskId===attempt.providerTaskId).codexDeliveryAcknowledgement,"confirmed");
    assert.equal((await runtimeControl(config,pendingList)).some(run=>run.id===command.runId),false);
  });
  for(const mode of ["missing","invalid"]){
    await recover(mode,async({command,detail,attempt})=>{
      assert.equal(attempt.providerState,"codex_collection_lost");
      assert.equal(detail.deliverables,undefined);
      assert.deepEqual(await runtimeControl(config,command),{status:"lost"});
    });
  }

  retainedMode=undefined;
  delegatedFile=dataset;
  const fileLead={...safeAgent,connectionKey:advisorConnection.key,prompt:{source:"custom",text:"Fixture mixed-team lead"},masterPrompt:"Fixture mixed-team lead",
    team:{members:["workbook-specialist"],maxDepth:1,maxDelegations:2,maxPerAgent:1}};
  const producer={...codexAgent,id:"workbook-specialist",name:"Workbook specialist"};
  const teamWorkflow={...definition,id:"mixed-files",nodes:[
    {id:"analyse",blockType:"agent",blockVersion:2,config:{agentId:fileLead.id,context:{includeFiles:true}}},
  ],edges:[],limits:{maxStepExecutions:1}};
  const teamSubmission={conversationId:randomUUID(),turnId:randomUUID(),after:null,exactTurnIds:[],
    message:"Create a revenue workbook.",target:{kind:"workflow",id:teamWorkflow.id},files:[{...dataset,original:true}]};
  const teamSnapshot=run({workflow:teamWorkflow,executionPlan:compileWorkflowV2ExecutionPlan(teamWorkflow,[fileLead,producer]),
    agents:[fileLead,producer],agentRevisions:{[fileLead.id]:"lead-revision",[producer.id]:"specialist-revision"},
    connections:[{...advisorConnection,credentialSecretRef},codexRunnerDescriptor(true)],initialInput:teamSubmission.message,
    clientIdempotencyKey:conversationRunKey(teamSubmission)});
  const teamRun=await runtimeControl(config,{operation:"runs.launch",repositoryId:scope.repositoryId,snapshot:teamSnapshot,
    initiatorId:scope.actorId,teamVersion:1,codexIntegrationVersion:1,conversation:teamSubmission});
  assert.match((await completed(teamRun.runId)).output,/Consolidated: The total revenue is 20/);
  const teamDetail=await runtimeControl(config,{operation:"runs.detail",repositoryId:scope.repositoryId,runId:teamRun.runId});
  const teamFile=teamDetail.deliverables[0];
  assert.match(teamFile.nodeId,/^~delegate-/);
  assert.equal(teamDetail.attempts.find(attempt=>attempt.stepId===teamFile.nodeId).agentId,producer.id);
  assert.equal(codexStarts.at(-1).submitted.resources.inputs[0].versionId,dataset.versionId);
  assert.deepEqual(Buffer.from(await (await transfer({id:teamFile.id,versionId:teamFile.versionId},"download")).arrayBuffer()),codexJobs.get(teamFile.jobId).output);
  const teamActivity=await runtimeControl(config,{operation:"runs.tools",repositoryId:scope.repositoryId,runId:teamRun.runId,
    actor:"fixture-user",actorId:scope.actorId});
  assert.equal(teamActivity.orchestration.delegations[0].outcome.deliverables[0].versionId,teamFile.versionId);
  delegatedFile=undefined;

  const removable = await checked(await command({ action: "get", id: large.id }));
  const archivedLarge = await checked(await command({ action: "archive", id: large.id, revision: removable.revision }));
  assert.equal((await checked(await command({ action: "delete", id: large.id, revision: archivedLarge.revision, confirm: true }))).completed, true);
  assert.equal((await transfer(large, "download")).status, 404);
  assert.equal((await command({ action: "reserve", upload: { ...upload, requestId: randomUUID(), size: 9 * 1024 * 1024 } })).status, 413);

  if (process.env.ADT_TEST_FILES_BROWSER === "1") {
    const { testFilesBrowser } = await import("./files-browser.mjs");
    assert.ok(process.env.ADT_TEST_FILES_WORKER_SCRIPT, "Set the Wrangler dry-run Worker bundle path.");
    const browserRun = await testFilesBrowser(process.env.ADT_TEST_FILES_WORKER_SCRIPT, config);
    const browserExecution = await completed(browserRun);
    assert.match(browserExecution.output, /DISTINCTIVE BROWSER PASSAGE AFTER EIGHT KIB/);
    assert.match(browserExecution.output, /BROWSER SELECTED EXCERPT NEAR THE END/);
  }

  await stop();
  await start(configureObjectStorage({}));
  assert.equal((await checked(await command({ action: "readiness" }))).state, "storage_not_configured");
  assert.equal((await fetch(config.baseUrl + "/healthz")).status, 200);
  assert.ok((await launch(undefined, { files: undefined, message: "Text still works." })).result.runId);
});
