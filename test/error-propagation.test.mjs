import assert from "node:assert/strict";
import test from "node:test";
import { installTsxHook } from "./render-tsx.mjs";
import { apiErrorMessage, apiRequest } from "../lib/api-request.ts";

const require = installTsxHook();
const { requestRepositoryCredential, runtimeControl } = require("../lib/runtime-service-client.ts");
const { workflowError } = require("../lib/workflow-http.ts");

const secret = "synthetic-private-credential-".repeat(2);
const config = { baseUrl: "https://runtime.example", authSecret: secret };
const command = { operation: "runs.list", repositoryId: 42, limit: 1 };
const managed = { protocolVersion: "adt-runtime-v1", ok: true };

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
  }, { status: 422 })), error => {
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
