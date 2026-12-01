import assert from "node:assert/strict";
import test from "node:test";
import { installTsxHook } from "./render-tsx.mjs";
import { apiErrorMessage, apiRequest, readApiResponse } from "../lib/api-request.ts";
import { notificationPageSchema } from "../adt-runtime/src/execution-notification-contract.ts";
import { submitConversationTurn } from "../lib/conversation-client.ts";

const require = installTsxHook();
const { requestRepositoryCredential, runtimeControl } = require("../lib/runtime-service-client.ts");
const { workflowError } = require("../lib/workflow-http.ts");

const secret = "synthetic-private-credential-".repeat(2);
const config = { baseUrl: "https://runtime.example", authSecret: secret };
const command = { operation: "runs.list", repositoryId: 42, limit: 1 };
const managed = { protocolVersion: "adt-runtime-v1", ok: true };

test("conditional notification reads keep the safe failure and validate successful pages", async () => {
  const contract = {schema: notificationPageSchema, maxBytes: 131_072};
  const page = {items: [{id: 1, kind: "failed", runId: "run-1", generation: 1, createdAt: "2026-01-01T00:00:00.000Z",
    read: false, resolved: false, conversationId: null, turnId: null, sectionId: null, advisor: false}], unread: 1, before: null};
  assert.deepEqual(await readApiResponse(Response.json(page), contract), page);
  await assert.rejects(readApiResponse(new Response("{" + secret), contract), {code: "response_json_invalid"});
  await assert.rejects(readApiResponse(Response.json({...page, unread: -1}), contract), {code: "response_schema_invalid"});
  const reference = "n".repeat(32);
  await assert.rejects(readApiResponse(Response.json({error: "Notifications unavailable.",
    code: "storage_query_unavailable", requestId: reference,
    executionDiagnostic: {cause: "postgres_permission_denied"}, private: secret}, {status: 503}), contract), failure => {
    const message = apiErrorMessage(failure, "Notifications could not be loaded.");
    assert.match(message, /PostgreSQL denied/);
    assert.match(message, new RegExp(reference));
    assert.doesNotMatch(JSON.stringify(failure), new RegExp(secret));
    return true;
  });
});

test("Security Profile reads retain the credential verification cause", async () => {
  const { safeSecurityProfile } = require("../lib/workflow-services.ts");
  const { RuntimeManagementError } = require("../lib/runtime-service-client.ts");
  const item={definition:{id:"fixture",endpointUrl:"wss://example.test"},fileSha:"fixture-revision"};
  const vault = error => ({currentSecurityProfileCredentialBinding:async()=>{throw error}});
  const failed = new RuntimeManagementError("storage_query_unavailable",{cause:"postgres_permission_denied"});
  Object.defineProperty(failed,"cause",{value:new Error(secret)});
  const unavailable=await safeSecurityProfile(42,item,vault(failed));
  assert.equal(unavailable.definition.credentialConfigured,false);
  assert.deepEqual(unavailable.definition.credentialFailure,{cause:"postgres_permission_denied"});
  assert.doesNotMatch(JSON.stringify(unavailable),new RegExp(secret));
  const missing=await safeSecurityProfile(42,item,vault(new Error("vault_secret_unavailable")));
  assert.equal(missing.definition.credentialFailure.cause,"vault_secret_unavailable");
});

test("Workflow knowledge context retains a bounded lexical fallback cause", async () => {
  const { freezeKnowledgeContext, workflowKnowledgeContext } = await import("../lib/workflow-knowledge-context.ts");
  const failure = { stage: "embedding", cause: "http_rejected", upstreamStatus: 429 };
  const context = await freezeKnowledgeContext(async () => ({
    results: [{ metadata: { id: "fixture", title: "Fixture", status: "active" },
      revision: "a".repeat(40), fileSha: "a".repeat(40), excerpt: "Published context" }],
    nextOffset: null, retrieval: { mode: "lexical", failure, private: secret },
  }));
  assert.deepEqual(context.retrievalFailure, failure);
  assert.match(context.text, /Published context/);
  assert.doesNotMatch(JSON.stringify(context), new RegExp(secret));
  const store = value => ({prepare:()=>({bind:()=>({first:async()=>value})})});
  assert.deepEqual(await workflowKnowledgeContext(store(JSON.stringify(context)), "run"), context);
  const legacy={...context,retrievalFailure:undefined};
  assert.equal((await workflowKnowledgeContext(store(JSON.stringify(legacy)), "run")).retrievalFailure, undefined);
  await assert.rejects(workflowKnowledgeContext(store(secret), "run"), {message:"invalid_run_snapshot"});
});

test("a dispatched 409 preserves submission uncertainty, nested cause and safe reference", async () => {
  const submission={conversationId:crypto.randomUUID(),turnId:crypto.randomUUID(),message:"fixture"};
  const reference="r".repeat(32),requests=[];
  const fetcher=async (_input,init)=>{
    requests.push(JSON.parse(init.body));
    if(requests.length>1)return Response.json({...requests[0],message:undefined,runId:crypto.randomUUID(),replay:true});
    return Response.json({code:"conversation_head_changed",error:"The operation failed.",operation:"runs.launch",
      diagnostic:{requestId:reference,stage:"dispatch",result:"operation_rejected",authenticated:true,
        protocolCompatible:true,noncePersisted:true,accepted:true,dispatched:true,httpStatus:409,elapsedMs:14,
        execution:{cause:"response_body_unreadable",upstreamStatus:200}},private:secret}, { status:409 });
  };
  await assert.rejects(submitConversationTurn(submission,fetcher),error=>{
    assert.equal(error.outcome,"unconfirmed");assert.equal(error.dispatch,"dispatched");
    assert.equal(error.diagnostic.operation,"runs.launch");assert.equal(error.diagnostic.elapsedMs,14);
    assert.match(apiErrorMessage(error,"fallback"),/response body could not be read/);
    assert.match(apiErrorMessage(error,"fallback"),new RegExp(reference));
    assert.doesNotMatch(JSON.stringify(error),/synthetic-private/);return true;
  });
  const replay=await submitConversationTurn(submission,fetcher);
  assert.equal(replay.replay,true);assert.deepEqual(requests,[submission,submission]);
  await assert.rejects(submitConversationTurn(submission,async()=>Response.json({turnId:crypto.randomUUID()})),
    {code:"response_schema_invalid",outcome:"unconfirmed"});
});

async function throughWorkflowApi(config, fetcher, input = command) {
  const previousFetch = globalThis.fetch;
  globalThis.fetch = fetcher;
  try {
    await runtimeControl(config, input);
    assert.fail("Expected the management call to fail");
  } catch (error) {
    const response = workflowError(error);
    return { status: response.status, body: await response.json() };
  } finally {
    globalThis.fetch = previousFetch;
  }
}

test("Runtime configuration, transport and response failures reach the Workflow API with safe diagnostics", async t => {
  const logs = t.mock.method(console, "info", () => {});
  const dns = () => {
    throw new TypeError(secret, { cause: Object.assign(new Error(secret), { code: "ENOTFOUND" }) });
  };
  const timeout = () => { throw new DOMException(secret, "TimeoutError"); };
  const cases = [
    [{ authSecret: secret }, dns, "runtime_url_missing", "configuration", 503],
    [{ ...config, baseUrl: "not a URL" }, dns, "runtime_url_invalid", "configuration", 503],
    [config, dns, "dns_failure", "transport", 502],
    [config, timeout, "request_timeout", "transport", 504],
    [config, () => new Response("{" + secret), "response_json_invalid", "response", 502],
    [config, () => Response.json({ ...managed, result: [{ private: secret }] }), "workflow_history_invalid", "response", 502],
    [config, () => new Response(secret, { status: 403, headers: { "content-type": "text/html", "cf-ray": "edge" } }), "unexpected_html", "response", 502],
  ];
  for (const [configuration, fetcher, cause, stage, status] of cases) {
    const result = await throughWorkflowApi(configuration, fetcher);
    assert.equal(result.status, status);
    assert.equal(result.body.diagnostic.cause, cause);
    assert.equal(result.body.diagnostic.stage, stage);
    assert.equal(result.body.diagnostic.dispatched, null);
    assert.equal(result.body.requestId, result.body.diagnostic.requestId);
    assert.match(result.body.requestId, /^[A-Za-z0-9_-]{32}$/);
    assert.ok(!JSON.stringify(result).includes(secret));
  }
  assert.ok(!JSON.stringify(logs.mock.calls.map(call => call.arguments)).includes(secret));
});

test("A trusted management rejection keeps correlation and dispatch evidence through the API and browser", async t => {
  t.mock.method(console, "info", () => {});
  const { runtimeRequestId } = require("../lib/adt-runtime-client.ts");
  const result = await throughWorkflowApi(config, async (_url, init) => {
    const requestId = await runtimeRequestId(init.headers["x-adt-nonce"]);
    return Response.json({
      protocolVersion: "adt-runtime-v1", ok: false, code: "runtime_authentication_failed", cause: "replay_rejected",
      management: { requestId, stage: "nonce", result: "authentication_failed", authenticated: true,
        protocolCompatible: true, noncePersisted: false, accepted: false, dispatched: false },
      untrusted: secret,
    }, { status: 401 });
  });
  assert.equal(result.status, 502);
  const response = Response.json(result.body, { status: result.status });
  await assert.rejects(apiRequest("/api/workflow-runs/run/cancel", { method: "POST" }, async () => response), error => {
    assert.equal(error.outcome, "rejected");
    assert.equal(error.causeCode, "replay_rejected");
    assert.equal(error.requestId, result.body.requestId);
    const message = apiErrorMessage(error, "fallback");
    assert.match(message, /signed request as a replay/);
    assert.ok(!message.includes(secret));
    return true;
  });
});

test("Browser distinguishes rejected validation, unreadable reads and uncertain mutations", async () => {
  const failedFetch = async () => { throw new TypeError(secret); };
  await assert.rejects(apiRequest("/api/conversations", { method: "POST" }, failedFetch), error => {
    assert.equal(error.code, "request_transport_failed");
    assert.equal(error.outcome, "unconfirmed");
    assert.match(apiErrorMessage(error, "fallback"), /result is unconfirmed/);
    assert.ok(!error.message.includes(secret));
    return true;
  });
  await assert.rejects(apiRequest("/api/conversations", undefined, async () => new Response("{" + secret)), {
    code: "response_json_invalid", outcome: "read_failed",
  });
  await assert.rejects(apiRequest("/api/workflow-definitions", { method: "POST" }, async () => Response.json({
    code: "unsupported_workflow_topology", error: "Workflow graph topology is invalid or unsupported.",
    fieldErrors: { edges: ["Workflow must have exactly one successful terminal."] }, private: secret,
  }, { status: 422, headers: { "X-ADT-Operation-Outcome": "rejected" } })), error => {
    assert.equal(error.outcome, "rejected");
    assert.match(apiErrorMessage(error, "fallback"), /exactly one successful terminal/);
    assert.ok(!JSON.stringify(error).includes(secret));
    return true;
  });
});

test("Credential broker distinguishes missing configuration, authority denial and GitHub rate limits", async t => {
  t.mock.method(console, "info", () => {});
  const scope = { repositoryId: 42, installationId: 53, owner: "example", repository: "repo", branch: "main", root: "root" };
  const priorFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = priorFetch; });
  await assert.rejects(requestRepositoryCredential({ authSecret: secret }, { purpose: "artifacts", context: scope }),
    { code: "runtime_not_configured", causeCode: "runtime_url_missing" });
  for (const [status, code, cause] of [[403, "permission_denied", "broker_authority_denied"], [503, "github_broker_unavailable", "github_rate_limited"]]) {
    globalThis.fetch = async () => Response.json({ protocolVersion: "adt-runtime-v1", ok: false, code, cause, private: secret }, { status });
    await assert.rejects(requestRepositoryCredential({ base: config.baseUrl, authSecret: secret }, { purpose: "artifacts", context: scope }),
      error => error.code === code && error.causeCode === cause && error.httpStatus === status && !JSON.stringify(error).includes(secret));
  }
});

test("Agent evidence survives a terminal journal read, Workflow persistence and authenticated rendering", async t => {
  const { nativeFixture } = await import("./support/native-adt-fixture.mjs");
  const { AgentOperationFailure } = await import("../lib/adt-runtime-client.ts");
  const reference=crypto.randomUUID();
  const agent=await nativeFixture(t,{remote:{agentOperation:async()=>{
    throw new AgentOperationFailure("authentication_failed","The provider rejected the credential.",{
      operation:"model_progression",stage:"response",clientRequestId:reference,outcome:"response_received",elapsedMs:28,
      httpStatus:502,providerExecutionEntered:true,execution:{cause:"http_rejected",upstreamStatus:401},
    },false);
  }}});
  const result=await agent.step();
  assert.equal(result.state,"failed");
  const historical=await agent.step();
  assert.equal(historical.agentFailure.diagnostics.clientRequestId,reference);
  const detail=await agent.storage.getRun(agent.value.id);
  assert.equal(detail.attempts[0].agentFailure.execution.upstreamStatus,401);
  assert.equal(detail.attempts[0].retryable,false);
  const output=await agent.data.execute("adt_execution_errors_read",{runId:agent.value.id},agent.value.repositoryContext);
  assert.equal(output.results[0].agentFailure.execution.cause,"http_rejected");
  assert.doesNotMatch(JSON.stringify(output),new RegExp(reference));
  const { WorkflowProviderDiagnostics }=require("../components/WorkflowProviderDiagnostics.tsx");
  const { createElement }=require("react");
  const { renderToStaticMarkup }=require("react-dom/server");
  const html=renderToStaticMarkup(createElement(WorkflowProviderDiagnostics,{attempt:detail.attempts[0]}));
  assert.match(html,/upstream service rejected/i);
  assert.match(html,new RegExp(reference));
});

test("cancellation keeps the Runner cause while the Workflow records a failed stop", async () => {
  const { InMemoryWorkflowRunStorage }=await import("../lib/workflow-storage.ts");
  const { cancelDurableWorkflow }=await import("../lib/workflow-durable-driver.ts");
  const { run }=await import("./support/advisor-fixtures.mjs");
  const storage=new InMemoryWorkflowRunStorage(),value=run();
  await storage.createRun(value);
  await storage.ensureGraphActivation(value.id,"analyse","scope");
  const { attempt }=await storage.claimGraphNode(value.id,"analyse","request","scope");
  await storage.persistProviderTask(value.id,"analyse",attempt.iteration,attempt.attempt,"provider-job",1_000);
  await storage.requestCancellation(value.id);
  assert.equal(await cancelDurableWorkflow({storage,detail:await storage.getRun(value.id),
    resolveConnection:async (_key,snapshot)=>snapshot, runtimes:{resolve:()=>({cancel:async()=>{
      throw Object.assign(new Error(secret),{diagnostic:{component:"codex_runner",operation:"provider_cancel",outcome:"unconfirmed",
        runnerRequest:{origin:"executor",failureCause:"executor_request_timeout"}}});
    }})}}),"safe_failure");
  const detail=await storage.getRun(value.id);
  assert.equal(detail.run.cancellationDiagnostics[0].diagnostic.runnerRequest.failureCause,"executor_request_timeout");
  assert.equal(detail.run.cancellationDiagnostics[0].diagnostic.outcome,"unconfirmed");
  assert.doesNotMatch(JSON.stringify(detail),/synthetic-private/);
});

test("credential compensation keeps revision conflict and the cleanup failure", async () => {
  const {recoverConnectionCredential}=await import("../lib/provider-vault-connection-mutations.ts");
  const revision="a".repeat(40),ref="sec_"+"a".repeat(43);
  await assert.rejects(recoverConnectionCredential({fileSha:revision,
    definition:{id:"connection",credential:{source:"adt-vault",secretRef:ref}}},revision,secret,{
      hasCredential:async()=>false,create:async()=>ref,delete:async()=>{throw new Error(secret)},
    },{updateConnection:async()=>{throw new Error("connection_revision_conflict")}}),asyncError=>{
      assert.equal(asyncError.executionEvidence.cause,"connection_revision_conflict");
      assert.equal(asyncError.executionEvidence.secondaryCause,"vault_compensation_failed");
      assert.equal(asyncError.executionEvidence.outcome,"unconfirmed");
      assert.doesNotMatch(JSON.stringify(asyncError),/synthetic-private/);
      return true;
    });
});

test("model and Advisor see the allowlisted MCP error without remote payloads", async t => {
  const {fixture}=await import("./helpers/agent-tool-fixture.mjs");
  const {AdtObservability}=await import("../lib/adt-observability.ts");
  const {context}=await import("./support/advisor-fixtures.mjs");
  let modelResult;
  const f=await fixture(t,{policy:{classification:"read_only"},options:{
    progress:async request=>{
      if(request.conversation.at(-1)?.role==="tool"){
        modelResult=JSON.parse(request.conversation.at(-1).text);
        return {version:1,text:"Finished",calls:[]};
      }
      return {version:1,text:"",calls:[{id:"reported-call",name:"change",arguments:{repo:"safe"}}]};
    },
    execute:async()=>({isError:true,structuredContent:{code:"rate_limited",message:secret},content:[{type:"text",text:secret}]}),
  }});
  await f.db.prepare("UPDATE workflow_runs SET repository_context_json=? WHERE id=?").bind(JSON.stringify(context),f.options.runId).run();
  for(let turn=0;turn<8&&!modelResult;turn++)await f.step();
  assert.deepEqual(modelResult,{ok:false,code:"tool_rate_limited",origin:"mcp_tool"});
  const reader=new AdtObservability(f.db,{getAgent:async()=>undefined});
  const [invocation]=await f.journal.calls(f.options.id);
  const output=await reader.execute("adt_tool_execution_read",{runId:f.options.runId,invocationId:invocation.id,includePayload:true},context);
  assert.equal(output.results[0].diagnosticCode,"tool_rate_limited");
  assert.equal(output.results[0].diagnosticOrigin,"mcp_tool");
  assert.doesNotMatch(JSON.stringify(output),/synthetic-private/);
  const outside=await reader.execute("adt_tool_execution_read",{runId:f.options.runId},{...context,repositoryId:77});
  assert.equal(outside.available,false);
});

test("managed publication separates ambiguous dispatch and confirmed upstream failure", async () => {
  const {CodexRunnerWorkflowGateway}=await import("../lib/codex-runner-workflow-gateway.ts");
  const {managedPublicationFailure}=await import("../lib/managed-pull-request-publication.ts");
  const {GitHubPullRequestError}=await import("../lib/github-pull-requests.ts");
  let calls=0;
  const gateway=new CodexRunnerWorkflowGateway({baseUrl:"https://runner.example",accessClientId:"test",accessClientSecret:secret,sharedSecret:secret},
    async()=>{calls++;return Response.json({error:"repository_publish_result_unknown",origin:"repository_manager",
      failureCause:"repository_git_network_failed",internal:secret},{status:503});});
  await assert.rejects(gateway.publish({environmentKey:"fixture",taskId:"task",credential:secret,message:"change",
    expectedRepository:{owner:"org",repo:"repo",baseBranch:"main"}}),error=>{
      const failure=managedPublicationFailure(error,"dispatch");
      assert.equal(failure.code,"provider_publish_ambiguous");
      assert.equal(failure.diagnostic.outcome,"unconfirmed");
      assert.equal(failure.diagnostic.component,"repository_manager");
      assert.equal(failure.executionEvidence.cause,"repository_git_network_failed");
      assert.doesNotMatch(JSON.stringify(failure),/synthetic-private/);
      return true;
    });
  assert.equal(calls,1);
  const denied=managedPublicationFailure(new GitHubPullRequestError("permission_denied",{
    cause:"github_pull_request_permission_denied",upstreamStatus:403,outcome:"failed",
  }),"dispatch");
  assert.equal(denied.code,"github_pull_request_permission_denied");
  assert.equal(denied.diagnostic.outcome,"failed");
});
