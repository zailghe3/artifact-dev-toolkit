import test from "node:test";import assert from "node:assert/strict";import {readFile} from "node:fs/promises";import {installTsxHook} from "./render-tsx.mjs";
const require=installTsxHook(),{codexRunnerFailureFeedback}=require("../lib/codex-runner-feedback.ts");
const routes=["status","device","logout","diagnostics","test","jobs","control"];
for(const route of routes)test(`${route} authenticates before Runner work and returns no-store responses`,async()=>{const source=await readFile(new URL(`../app/api/workflow-connections/codex-runner/${route}/route.ts`,import.meta.url),"utf8");const auth=source.indexOf("requireApiRepositoryAccess(request)"),runner=source.lastIndexOf(route==="status"?"getSafeCodexConnectionStatus":"getRuntimeCodexRunnerClient");assert.ok(auth>=0);assert.ok(runner>auth);assert.match(source,/auth instanceof Response\)\s*return auth/);assert.match(source,/noStoreHeaders/);for(const secret of ["CODEX_RUNNER_ACCESS_CLIENT_ID","CODEX_RUNNER_ACCESS_CLIENT_SECRET","CODEX_RUNNER_SHARED_SECRET","CF-Access-Client-Id","CF-Access-Client-Secret","X-Codex-Runner-Secret"])assert.doesNotMatch(source,new RegExp(secret))});

test("connection UI classifies safe failures and only validated sign-in actions",()=>{assert.deepEqual(codexRunnerFailureFeedback(503,{runnerCode:"device_auth_start_failed",error:"raw"},"connect","https://adt.example"),{message:"ChatGPT device connection could not be started. Try again."});assert.deepEqual(codexRunnerFailureFeedback(401,{signInUrl:"https://adt.example/sign-in?returnTo=%2Fworkflows"},"connect","https://adt.example"),{message:"Sign in to ADT to continue.",signInUrl:"/sign-in?returnTo=%2Fworkflows"});assert.equal(codexRunnerFailureFeedback(401,{signInUrl:"https://evil.example/steal"},"connect","https://adt.example").signInUrl,undefined);assert.match(codexRunnerFailureFeedback(403,{},"logout","https://adt.example").message,/rejected/)});
test("connection UI exposes only allowlisted device guidance",()=>{assert.match(codexRunnerFailureFeedback(503,{runnerCode:"device_auth_start_failed",deviceAuthReason:"device_auth_not_enabled"},"connect","https://adt.example").message,/not enabled or allowed/);assert.match(codexRunnerFailureFeedback(503,{runnerCode:"device_auth_start_failed",deviceAuthReason:"device_auth_upstream_forbidden"},"connect","https://adt.example").message,/rejected/);assert.match(codexRunnerFailureFeedback(503,{runnerCode:"device_auth_start_failed",deviceAuthReason:"device_auth_rate_limited"},"connect","https://adt.example").message,/rate limited/);assert.match(codexRunnerFailureFeedback(503,{runnerCode:"device_auth_start_failed",deviceAuthReason:"device_auth_upstream_unavailable"},"connect","https://adt.example").message,/temporarily unavailable/);assert.doesNotMatch(codexRunnerFailureFeedback(503,{runnerCode:"device_auth_start_failed",deviceAuthReason:"token=SECRET https://evil.invalid"},"connect","https://adt.example").message,/SECRET|evil|token/)});
test("connection operation renders bounded Runner feedback without remote fields",async t=>{
 const React=require("react"),{create,act}=require("react-test-renderer");
 const {CodexRunnerConnection}=require("../components/CodexRunnerConnection.tsx");
 const priorWindow=globalThis.window,priorSelf=globalThis.self,priorAct=globalThis.IS_REACT_ACT_ENVIRONMENT;
 globalThis.window={location:{origin:"https://adt.example"}};globalThis.self=globalThis;
 globalThis.IS_REACT_ACT_ENVIRONMENT=true;

 t.mock.method(globalThis,"fetch",async()=>Response.json({error:"runner_unavailable",runnerCode:"device_auth_start_failed",
  deviceAuthReason:"device_auth_rate_limited",failureCause:"app_server_rpc_timeout",opaque:"private-token"}, {status:503}));
 let view;
 await act(async()=>{view=create(React.createElement(CodexRunnerConnection,{initialStatus:{state:"disconnected",label:"Disconnected"}}))});
 t.after(async()=>{await act(()=>view.unmount());globalThis.window=priorWindow;globalThis.self=priorSelf;
  globalThis.IS_REACT_ACT_ENVIRONMENT=priorAct});
 const connect=view.root.findAllByType("button").find(button=>JSON.stringify(button.children.map(child=>typeof child==="string"?child:child.props.children)).includes("Connect ChatGPT"));
 await act(()=>connect.props.onClick());
 const output=JSON.stringify(view.toJSON());
 assert.match(output,/temporarily rate limited/);
 assert.match(output,/Codex App Server did not respond before the deadline/);
 assert.doesNotMatch(output,/private-token/);
});
test("connection UI is focused on connection management",async()=>{const source=await readFile(new URL("../components/CodexRunnerConnection.tsx",import.meta.url),"utf8");for(const token of ["Connect ChatGPT","Disconnect / Logout","Diagnostics &amp; maintenance","target=\"_blank\"","rel=\"noreferrer\""])assert.match(source,new RegExp(token));for(const removed of ["Test Codex","Run auth diagnostics","Codex native libc","IPv4 TLS"])assert.doesNotMatch(source,new RegExp(removed));assert.match(source,/setInterval/);assert.doesNotMatch(source,/dangerouslySetInnerHTML/)});

test("Test Codex proxy never forwards browser input or Runner credentials",async()=>{const source=await readFile(new URL("../app/api/workflow-connections/codex-runner/test/route.ts",import.meta.url),"utf8");assert.match(source,/getRuntimeCodexRunnerClient\(auth\.access\.repositoryId\)\)\.testCodex\(\)/);assert.doesNotMatch(source,/request\.(?:json|text)|body:|CODEX_RUNNER_|X-Codex-Runner-Secret|prompt/);assert.match(source,/runnerOperationalFailure/)});
test("Diagnostics owns the explicit bounded Test Codex action",async()=>{const diagnostic=await readFile(new URL("../components/CodexRunnerTestDiagnostic.tsx",import.meta.url),"utf8"),connection=await readFile(new URL("../components/CodexRunnerConnection.tsx",import.meta.url),"utf8");assert.match(diagnostic,/Test Codex/);assert.match(diagnostic,/codex-runner\/test/);assert.match(diagnostic,/unexpected_tool_activity/);assert.match(diagnostic,/PendingButtonContent/);assert.doesNotMatch(diagnostic,/useEffect/);assert.doesNotMatch(connection,/Test Codex|codex-runner\/test/)});
test("explicit auth diagnostics remain on the canonical diagnostics surface",async()=>{const route=await readFile(new URL("../app/api/workflow-connections/codex-runner/diagnostics/route.ts",import.meta.url),"utf8"),ui=await readFile(new URL("../components/DiagnosticsDomains.tsx",import.meta.url),"utf8");assert.match(route,/getRuntimeCodexRunnerClient\(auth\.access\.repositoryId\)\)\.authEnvironmentDiagnostics\(\)/);assert.match(ui,/CodexRunnerAdvancedDiagnostics/)});

test("Codex operational UI is mobile-friendly and poll-bounded",async()=>{const status=await readFile(new URL("../components/CodexRunnerOperationalStatus.tsx",import.meta.url),"utf8"),tile=await readFile(new URL("../components/CodexRunnerConnection.tsx",import.meta.url),"utf8");for(const token of ["Runner is idle","Current work","Recent jobs","Failure reason","4000","jobsInFlight","sm:grid-cols"])assert.match(status,new RegExp(token));assert.match(tile,/diagnostics#codex-runner/);assert.doesNotMatch(status,/outputText|fingerprint|threadId|turnId|cwd/)})
test("manual refresh includes every status dimension while active polling remains inexpensive",()=>{const {operationalRefreshScope}=require('../components/CodexRunnerOperationalStatus.tsx');assert.deepEqual([...operationalRefreshScope('manual')],['jobs','diagnostics','control']);assert.deepEqual([...operationalRefreshScope('poll')],['jobs'])})
test("operational view never presents unknown or stale state as current idle",()=>{const React=require('react'),{renderToStaticMarkup}=require('react-dom/server'),{CodexRunnerOperationalView}=require('../components/CodexRunnerOperationalStatus.tsx'),empty={capacity:{maxActive:1,activeJobId:null},jobs:[]},render=state=>renderToStaticMarkup(React.createElement(CodexRunnerOperationalView,{state}));const loading=render({status:'loading'}),unavailable=render({status:'unavailable'}),loaded=render({status:'loaded',data:empty,confirmedAt:'2026-08-18T00:00:00.000Z'}),stale=render({status:'unavailable',previous:empty,confirmedAt:'2026-08-18T00:00:00.000Z'});assert.doesNotMatch(loading,/Runner is idle|No terminal jobs/);assert.match(loading,/Checking current Runner work/);assert.doesNotMatch(unavailable,/Runner is idle|No terminal jobs/);assert.match(unavailable,/Current Runner job state is unknown/);assert.match(loaded,/Runner is idle/);assert.match(loaded,/No terminal jobs are available/);assert.doesNotMatch(stale,/Runner is idle/);assert.match(stale,/Current Runner state is unknown|information below is stale/);assert.match(stale,/last confirmed/i)});
test("ambiguous attempt correlation uses only safe coordinates and highlights a digest match",()=>{const React=require('react'),{renderToStaticMarkup}=require('react-dom/server'),{CodexRunnerOperationalView}=require('../components/CodexRunnerOperationalStatus.tsx'),{codexRunnerAttemptDigest,codexRunnerStatusHref}=require('../lib/codex-runner-correlation.ts'),coordinates={runId:'run-1',stepId:'codex-step',iteration:2,attempt:3},digest=codexRunnerAttemptDigest(coordinates),href=codexRunnerStatusHref(coordinates),job={jobId:'a'.repeat(48),idempotencyDigest:digest,environmentKey:'dev',state:'failed',reason:'timeout',createdAt:'2026-08-18T00:00:00.000Z',updatedAt:'2026-08-18T00:01:00.000Z'},state={status:'loaded',data:{capacity:{maxActive:1,activeJobId:null},jobs:[job]},confirmedAt:'2026-08-18T00:02:00.000Z'};assert.equal(digest,'ee4510f989b673daf44dba53cfffb97254d7ee6c633f0b16ca2b1875c0ae1369');assert.match(href,/runId=run-1.*stepId=codex-step.*iteration=2.*attempt=3/);assert.doesNotMatch(href,/prompt|secret|baseUrl|output/);assert.match(renderToStaticMarkup(React.createElement(CodexRunnerOperationalView,{state,expectedDigest:digest})),/Matches this Workflow attempt/);assert.match(renderToStaticMarkup(React.createElement(CodexRunnerOperationalView,{state,expectedDigest:'b'.repeat(64)})),/No matching Runner record was found in the available history/)});

test("on-demand diagnostics keeps startup details neutral until explicitly gathered",async()=>{const source=await readFile(new URL("../components/CodexRunnerAdvancedDiagnostics.tsx",import.meta.url),"utf8");for(const token of ["App Server startup","Category:","Elapsed:","Exit code:","Signal:","stderrTail","Not gathered","Gather auth/environment diagnostics"])assert.match(source,new RegExp(token));assert.match(source,/onClick=\{\(\)=>void gather\(\)\}/);assert.doesNotMatch(source,/useEffect/)});
test("Runner progressive actions are explicit and do not auto-load",async()=>{const source=await readFile(new URL("../components/CodexRunnerOperationalStatus.tsx",import.meta.url),"utf8");for(const label of ["Query operational details","Load recent jobs","Query storage & recovery"])assert.match(source,new RegExp(label));assert.doesNotMatch(source,/setTimeout\(\(\)=>void refreshAll/)});
test("workflow-attempt deep link automatically queries only jobs",async()=>{const React=require("react"),renderer=require("react-test-renderer"),{CodexRunnerOperationalStatus}=require("../components/CodexRunnerOperationalStatus.tsx"),calls=[];const previous=global.fetch;global.fetch=async url=>{calls.push(String(url));return new Response(JSON.stringify({capacity:{maxActive:1,activeJobId:null},jobs:[]}),{status:200,headers:{"content-type":"application/json"}})};global.IS_REACT_ACT_ENVIRONMENT=true;let tree;await renderer.act(async()=>{tree=renderer.create(React.createElement(CodexRunnerOperationalStatus,{connection:{state:"unavailable",label:"Unavailable"},expectedDigest:"a".repeat(64),runnerControl:{current:null}}))});await renderer.act(async()=>{await new Promise(resolve=>setTimeout(resolve,20))});assert.deepEqual(calls,["/api/workflow-connections/codex-runner/jobs"]);assert.match(JSON.stringify(tree.toJSON()),/No matching Runner record/);renderer.act(()=>tree.unmount());global.fetch=previous});
test("Runner maintenance actions retain pending grammar and safe categorized guidance",async()=>{const source=await readFile(new URL("../components/CodexRunnerOperationalStatus.tsx",import.meta.url),"utf8");for(const token of ["Stopping…","Resuming…","Backing up…","Restoring…","aria-busy","runner_busy","backup_not_found","invalid_backup","sqlite_backup_insufficient_space","app_server_shutdown_unconfirmed","restore_failed_rolled_back","restore_rollback_failed","storage_operation_result_unknown","sqlite_home_not_configured"])assert.match(source,new RegExp(token))});

test("Workflow attempt guidance follows the frozen provider identity",()=>{
 const React=require('react'),{renderToStaticMarkup}=require('react-dom/server');
 const {WorkflowAttemptTroubleshooting,WorkflowProviderDiagnostics}=require('../components/WorkflowProviderDiagnostics.tsx');
 const attempt={runId:'run-1',stepId:'agent-step',iteration:2,attempt:3,connectionKey:'frozen',failureCategory:'provider_start_ambiguous'};
 const render=(adapter,current=attempt)=>renderToStaticMarkup(React.createElement(WorkflowAttemptTroubleshooting,{
  run:{connectionSnapshots:adapter?{frozen:{adapter},other:{adapter:'codex-runner'}}:{}},attempt:current,
 }));
 assert.match(render('codex-runner'),/codex-runner\/status\?runId=run-1.*stepId=agent-step.*iteration=2.*attempt=3/);
 for(const adapter of ['openai-agents','anthropic-messages','ollama-chat','work-iq-rest']){
  const markup=render(adapter);
  assert.match(markup,/href="\/diagnostics#adt-runtime"/);
  assert.doesNotMatch(markup,/Codex|codex-runner/);
 }
 for(const adapter of ['openai-responses','deterministic-test',undefined]){
  const markup=render(adapter);
  assert.match(markup,/Check the configured provider/);
  assert.doesNotMatch(markup,/href=|Codex|ADT Runtime/);
 }
 const rejected={...attempt,failureCategory:'configuration_invalid',agentOperationDiagnostics:{
  operation:'model_progression',stage:'response',clientRequestId:'64c84940-f6df-4ee6-aa17-5aa999689193',outcome:'response_received',
  runtimeCode:'execution_failed',httpStatus:422,elapsedMs:78,providerExecutionEntered:false,
 }};
 assert.match(render('openai-agents',rejected),/correlate the failure with Runtime logs/);
 const diagnostics=renderToStaticMarkup(React.createElement(WorkflowProviderDiagnostics,{attempt:rejected}));
 assert.match(diagnostics,/Model progression.*Runtime response.*64c84940-f6df-4ee6-aa17-5aa999689193.*78 ms.*422.*execution_failed.*Runtime reported no entry/);
 const uncertain={...attempt,agentOperationDiagnostics:{...rejected.agentOperationDiagnostics,stage:'dispatch',outcome:'network_error',reason:'fetch_type_error',runtimeErrorName:'TypeError',providerExecutionEntered:undefined}};
 assert.match(renderToStaticMarkup(React.createElement(WorkflowProviderDiagnostics,{attempt:uncertain})),/Network error.*Fetch type error.*TypeError.*Unconfirmed/);
 const legacy={...attempt,providerTransportDiagnostics:{clientRequestId:'legacy-request',requestId:'provider-request',outcome:'response_received',elapsedMs:210,processingMs:199,httpStatus:422}};
 assert.match(renderToStaticMarkup(React.createElement(WorkflowProviderDiagnostics,{attempt:legacy})),/Provider diagnostics.*legacy-request.*Response received.*210 ms.*422.*provider-request.*199 ms/);
});
test("Runner routes preserve rollback and control evidence while rejecting malformed requests before dispatch", async () => {
 const Module = require("node:module"), load = Module._load;
 const { CodexRunnerError } = require("../lib/codex-runner-client.ts");
 const { apiErrorMessage, readApiFailure } = require("../lib/api-request.ts");
 const incidentId = "8f405bc6-a1e4-46f8-bef1-51418ea45535";
 const calls = [];
 const client = {
  async restoreSqliteBackup(backupId) {
   calls.push(backupId);
   throw new CodexRunnerError("runner_unavailable", undefined, "restore_rollback_failed", {
    origin: "executor", failureCause: "sqlite_restore_readiness_failed",
    secondaryCause: "sqlite_rollback_shutdown_failed", incidentId,
   });
  },
  async resume() {
   calls.push("resume");
   throw new CodexRunnerError("runner_unavailable", undefined, "unsafe_resume", {
    origin: "executor", failureCause: "executor_request_timeout", incidentId,
   });
  },
 };
 Module._load = function(name, ...args) {
  if (name === "@/lib/auth") return { requireApiRepositoryAccess: async () => ({ access: { repositoryId: 42 } }) };
  if (name === "@/lib/workflow-services") return { getRuntimeCodexRunnerClient: async repositoryId => {
   assert.equal(repositoryId, 42);
   return client;
  } };
  return load.call(this, name, ...args);
 };
 let storage, control;
 try {
  storage = require("../app/api/workflow-connections/codex-runner/sqlite-storage/route.ts");
  control = require("../app/api/workflow-connections/codex-runner/control/route.ts");
 } finally {
  Module._load = load;
 }
 const post = body => new Request("https://adt.example", { method: "POST", body: JSON.stringify(body) });
 const rejected = await readApiFailure(await storage.POST(post({ action: "restore", backupId: "bad" })), true);
 assert.equal(rejected.outcome, "rejected");
 assert.deepEqual(calls, []);

 const rollback = await readApiFailure(await storage.POST(post({ action: "restore", backupId: "latest" })), true);
 assert.equal(rollback.outcome, "definitive_failure");
 assert.equal(rollback.runnerEvidence.origin, "executor");
 assert.match(apiErrorMessage(rollback, "fallback"), /readiness failed.*rollback shutdown failed.*8f405bc6/);

 const resume = await readApiFailure(await control.POST(post({ action: "resume" })), true);
 assert.equal(resume.status, 409);
 assert.equal(resume.outcome, "unconfirmed");
 assert.equal(resume.runnerEvidence.failureCause, "executor_request_timeout");
 assert.deepEqual(calls, ["latest", "resume"]);
});

test("Runner buttons send same-origin JSON mutations to their matching handlers", async t => {
  const React = require("react");
  const { act, create } = require("react-test-renderer");
  const { CodexRunnerConnection } = require("../components/CodexRunnerConnection.tsx");
  const { CodexRunnerTestDiagnostic } = require("../components/CodexRunnerTestDiagnostic.tsx");
  const Module = require("node:module");
  const { browserMutationRejection } = require("../lib/request-origin.ts");
  const origin = "https://adt.example";
  const cases = [
    { route: "test", method: "testCodex", element: React.createElement(CodexRunnerTestDiagnostic),
      result: { ok: true, durationMs: 100 }, feedback: /Codex test passed/ },
    { route: "device", method: "startDeviceAuth", result: { loginId: "login", userCode: "TEST-CODE", verificationUrl: "https://auth.openai.com/device" },
      element: React.createElement(CodexRunnerConnection, { initialStatus: { state: "disconnected", label: "Disconnected" } }),
      feedback: /TEST-CODE/ },
    { route: "logout", method: "logout", result: { connected: false },
      element: React.createElement(CodexRunnerConnection, { initialStatus: { state: "connected", label: "Connected" } }),
      feedback: /Disconnected/ },
  ];
  const calls = [];
  const runner = Object.fromEntries(cases.map(({ method, result }) => [method, async () => {
    calls.push(method);
    return result;
  }]));
  const originalLoad = Module._load;
  const handlers = new Map();
  try {
    Module._load = function (request, ...args) {
      if (request === "@/lib/auth") return { requireApiRepositoryAccess: async request => browserMutationRejection(request) ?? { access: { repositoryId: 1 } } };
      if (request === "@/lib/workflow-services") return { getRuntimeCodexRunnerClient: async () => runner };
      return originalLoad.call(this, request, ...args);
    };
    for (const { route } of cases) {
      handlers.set(route, require(`../app/api/workflow-connections/codex-runner/${route}/route.ts`).POST);
    }
  } finally {
    Module._load = originalLoad;
  }

  const previousActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const previousWindow = globalThis.window, previousSelf = globalThis.self;
  globalThis.window = { location: { origin } };
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.self = globalThis;
  t.after(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    globalThis.self = previousSelf;
    globalThis.window = previousWindow;
  });

  for (const { route, method, element, feedback } of cases) {
    await t.test(route, async t => {
      const url = new URL(`/api/workflow-connections/codex-runner/${route}`, origin);
      const handler = handlers.get(route);
      const callCount = calls.length;
      for (const rejectedOrigin of [undefined, "https://other.example"]) {
        const headers = { "content-type": "application/json" };
        if (rejectedOrigin) headers.origin = rejectedOrigin;
        const response = await handler(new Request(url, { method: "POST", headers, body: "{}" }));
        assert.equal(response.status, 403);
      }
      const wrongType = await handler(new Request(url, { method: "POST", headers: { origin }, body: "{}" }));
      assert.equal(wrongType.status, 415);
      assert.equal(calls.length, callCount);

      const mutations = [];
      t.mock.method(globalThis, "fetch", async (path, init) => {
        const request = new Request(new URL(path, origin), init);
        if (request.method === "GET" && new URL(request.url).pathname.endsWith("/status")) {
          return Response.json({ state: "disconnected", label: "Disconnected" });
        }
        request.headers.set("origin", origin);
        mutations.push(request.clone());
        return handlers.get(new URL(request.url).pathname.split("/").at(-1))(request);
      });
      let view;
      await act(async () => { view = create(element); });
      try {
        await act(async () => view.root.findByType("button").props.onClick());
        assert.equal(mutations.length, 1);
        assert.equal(mutations[0].url, url.href);
        assert.equal(mutations[0].method, "POST");
        assert.equal(mutations[0].headers.get("content-type"), "application/json");
        assert.deepEqual(await mutations[0].json(), {});
        assert.deepEqual(calls.slice(callCount), [method]);
        assert.match(JSON.stringify(view.toJSON()), feedback);
      } finally {
        await act(async () => view.unmount());
      }
    });
  }
});

test("Workspace route reads repository configuration only for authorised managed environments", async () => {
  const Module = require("node:module");
  const originalLoad = Module._load;
  const ordinary = { key: "ordinary", name: "Ordinary", enabled: true, ready: true, sandbox: "workspace-write" };
  const environments = [ordinary, { ...ordinary, key: "managed", managedRepository: true },
    { ...ordinary, key: "unavailable", managedRepository: true, ready: false }];
  const repositoryCalls = [];
  const clientCalls = [];
  let authorised = false;
  let route;
  try {
    Module._load = function (request, ...args) {
      if (request === "@/lib/auth") return {
        requireApiRepositoryAccess: async () => authorised ? { access: { repositoryId: 5 } } : Response.json({}, { status: 403 }),
      };
      if (request === "@/lib/workflow-services") return {
        async getRuntimeCodexRunnerClient(repositoryId) {
          clientCalls.push(repositoryId);
          return {
            environments: async () => environments,
            workspaceDiagnostics: async environmentKey => ({
              environmentKey, filesystemReady: true, gitAvailable: true, gitRepository: false, headCommit: null, dirty: null,
            }),
            sandboxDiagnostics: async () => null,
            async managedRepository(key) {
              repositoryCalls.push(key);
              if (key === "unavailable") throw new Error("private upstream detail");
              return { environmentKey: key, managed: true, owner: "team", repository: "project", baseBranch: "release/stable", cwd: "/private" };
            },
          };
        },
      };
      return originalLoad.call(this, request, ...args);
    };
    route = require("../app/api/workflow-connections/codex-runner/workspaces/route.ts");
  } finally {
    Module._load = originalLoad;
  }

  const request = new Request("https://adt.example/api/workflow-connections/codex-runner/workspaces");
  assert.equal((await route.GET(request)).status, 403);
  assert.deepEqual(clientCalls, []);
  authorised = true;

  const response = await route.GET(request);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control"), /no-store/);
  const { workspaces } = await response.json();
  assert.deepEqual(clientCalls, [5]);
  assert.deepEqual(repositoryCalls, ["managed", "unavailable"]);
  assert.equal(Object.hasOwn(workspaces[0], "managedRepository"), false);
  assert.deepEqual(workspaces[1].managedRepository, { owner: "team", repository: "project", baseBranch: "release/stable" });
  assert.equal(workspaces[2].managedRepository, null);
  assert.equal(workspaces[2].diagnostics.filesystemReady, true);
  assert.deepEqual(workspaces[2].sandboxDiagnostic, { state: "unsupported" });
  assert.doesNotMatch(JSON.stringify(workspaces), /private/);
});
