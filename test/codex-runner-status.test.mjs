import test from "node:test";
import assert from "node:assert/strict";
import {installTsxHook} from "./render-tsx.mjs";

const require=installTsxHook();
const {CodexRunnerClient,RUNNER_CAPABILITIES_TIMEOUT_MS,parseRunnerControlStatus}=require("../lib/codex-runner-client.ts");
const {getSafeCodexConnectionStatus}=require("../lib/codex-runner-status.ts");
const {runnerActionFailure}=require("../lib/codex-runner-actions.ts");
const {EXPECTED_RUNNER_RELEASE}=require("../lib/codex-runner-release.ts");

const secrets=["access-client-id-sentinel","access-client-secret-sentinel","runner-shared-secret-sentinel","response-body-sentinel","thrown-error-sentinel","redirect-location-sentinel"];
const configuration={baseUrl:"https://runner.example.test",accessClientId:secrets[0],accessClientSecret:secrets[1],sharedSecret:secrets[2],production:true};
const capabilities={protocolVersion:1,runnerRevision:EXPECTED_RUNNER_RELEASE.runnerRevision,runnerVersion:"a".repeat(40),codexVersion:EXPECTED_RUNNER_RELEASE.codexVersion,codexAvailable:true,deviceAuth:true,jobExecution:true};

async function probe(fetcher){
 const logs=[];
 const status=await getSafeCodexConnectionStatus({clientFactory:()=>new CodexRunnerClient(configuration,fetcher),logger:value=>logs.push(value)});
 assert.equal(logs.length,1);
 const serialized=logs[0];
 for(const secret of secrets){
  assert.doesNotMatch(serialized,new RegExp(secret));
  assert.doesNotMatch(JSON.stringify(status),new RegExp(secret));
 }
 return{status,log:JSON.parse(serialized)};
}

test("Runner clients agree on the endpoint and Access header boundary", async () => {
 const { CodexRunnerWorkflowGateway } = await import("../lib/codex-runner-workflow-gateway.ts");
 const endpoint = "http://codex-runner-controller:8789";
 const internal = { ...configuration, baseUrl: endpoint, transport: "swarm-internal" };
 const observed = [];
 const fetcher = async (url, options) => {
  observed.push({ url: String(url), redirect: options.redirect, headers: new Headers(options.headers) });
  return Response.json({ connected: true });
 };
 await new CodexRunnerClient(internal, fetcher).authStatus();
 await new CodexRunnerWorkflowGateway(internal, fetcher).publish({ environmentKey: "repo", taskId: "task", credential: "git-fixture",
  message: "Test", expectedRepository: { owner: "owner", repo: "repo", baseBranch: "main" } });
 assert.deepEqual(observed.map(item => item.url), [endpoint + "/v1/auth/status", endpoint + "/v1/repositories/publish"]);
 for (const request of observed) {
  assert.equal(request.redirect, "manual");
  assert.equal(request.headers.get("x-codex-runner-secret"), configuration.sharedSecret);
  assert.equal(request.headers.has("cf-access-client-id"), false);
  assert.equal(request.headers.has("cf-access-client-secret"), false);
 }
 for (const unsafe of [
  { ...internal, transport: undefined },
  { ...internal, transport: "invalid" },
  { ...internal, sharedSecret: "" },
  { ...internal, baseUrl: "https://codex-runner-controller:8789" },
  { ...internal, baseUrl: "http://127.0.0.1:8789" },
  { ...internal, baseUrl: "http://codex-runner-controller.evil.test:8789" },
  { ...internal, baseUrl: "http://user@codex-runner-controller:8789" },
  { ...internal, baseUrl: "http://codex-runner-controller:9999" },
  ...["?", "#", "/v1", "/%2e", "/x/..", "/?a=1"].map(suffix => ({ ...internal, baseUrl: endpoint + suffix })),
  { ...configuration, accessClientSecret: undefined },
 ]) {
  assert.throws(() => new CodexRunnerClient(unsafe, fetcher), { category: "configuration_missing" });
  await assert.rejects(new CodexRunnerWorkflowGateway(unsafe, fetcher).get("a".repeat(48)), { code: "connection_unavailable" });
 }
 assert.equal(observed.length, 2);
 const redirection = [];
 const redirect = async (url, options) => {
  redirection.push({ url: String(url), method: options.method });
  return new Response(null, { status: 307, headers: { location: "https://other.example/secret" } });
 };
 await assert.rejects(new CodexRunnerClient(internal, redirect).authStatus(), { category: "invalid_response" });
 await assert.rejects(new CodexRunnerWorkflowGateway(internal, redirect).publish({ environmentKey: "repo", taskId: "task",
  credential: "git-fixture", message: "Test", expectedRepository: { owner: "owner", repo: "repo", baseBranch: "main" } }),
 { code: "invalid_response", ambiguous: true });
 assert.deepEqual(redirection.map(item => item.url), [endpoint + "/v1/auth/status", endpoint + "/v1/repositories/publish"]);
});

test("logs a safe category for an access rejection of unverified origin",async()=>{
 const {status,log}=await probe(async()=>new Response("response-body-sentinel",{status:403,headers:{"cf-ray":"ray-id"}}));
 assert.deepEqual(log,{event:"codex_runner_status_failed",stage:"capabilities",category:"access_denied"});
 assert.deepEqual(status,{state:"unavailable",label:"Runner unavailable",issue:{stage:"capabilities",
  cause:{failureCause:"runner_response_json_invalid",upstreamHttpStatus:403},transport:undefined}});
});

test("logs a safe auth-stage category for Runner shared-secret rejection",async()=>{
 let call=0;
 const {status,log}=await probe(async()=>++call===1?Response.json(capabilities):Response.json({error:"unauthorized",private:"response-body-sentinel"},{status:401}));
 assert.deepEqual(log,{event:"codex_runner_status_failed",stage:"auth_status",category:"runner_unauthorized"});
 assert.equal(status.state,"unavailable");
 assert.equal(status.label,"Runner authentication status unavailable");
 assert.equal(status.capabilities.codexAvailable,true);
 assert.equal(status.auth,undefined);
 assert.equal(call,2);
});

test("logs a safe fetch transport reason without a sensitive raw fetch error",async()=>{
 const {status,log}=await probe(async()=>{throw new Error("thrown-error-sentinel")});
 assert.deepEqual(log,{event:"codex_runner_status_failed",stage:"capabilities",category:"runner_unavailable",transport:"fetch_error"});
 assert.deepEqual(status,{state:"unavailable",label:"Runner unavailable",issue:{stage:"capabilities",cause:{},transport:"fetch_error"}});
});

test("logs a safe timeout transport reason",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const logs=[];
 const {promise:started,resolve:markStarted}=Promise.withResolvers();
 const fetcher=async(_url,{signal})=>new Promise((resolve,reject)=>{
  signal.addEventListener("abort",()=>reject(new Error("thrown-error-sentinel")),{once:true});
  markStarted();
 });
 const pending=getSafeCodexConnectionStatus({clientFactory:()=>new CodexRunnerClient(configuration,fetcher),logger:value=>logs.push(value)});
 await started;
 t.mock.timers.tick(RUNNER_CAPABILITIES_TIMEOUT_MS);
 const status=await pending;
 assert.deepEqual(JSON.parse(logs[0]),{event:"codex_runner_status_failed",stage:"capabilities",category:"runner_unavailable",transport:"timeout"});
 assert.deepEqual(status,{state:"unavailable",label:"Runner unavailable",issue:{stage:"capabilities",cause:{},transport:"timeout"}});
 for(const secret of secrets)assert.doesNotMatch(logs[0],new RegExp(secret));
});

for(const statusCode of [301,302,303,307,308])test(`does not follow or expose a Cloudflare Access ${statusCode} redirect`,async()=>{
 let calls=0;
 const {status,log}=await probe(async(_url,options)=>{
  calls++;
  assert.equal(options.redirect,"manual");
  return new Response("response-body-sentinel",{status:statusCode,headers:{"cf-ray":"ray-id",location:"https://access.cloudflareaccess.com/cdn-cgi/access/login?marker=redirect-location-sentinel"}});
 });
 assert.equal(calls,1);
 assert.deepEqual(log,{event:"codex_runner_status_failed",stage:"capabilities",category:"access_denied"});
 assert.deepEqual(status,{state:"unavailable",label:"Runner unavailable"});
});

test("generic edge metadata alone leaves the redirect unverified",async()=>{
 const {log}=await probe(async()=>new Response(null,{status:302,headers:{"cf-access-domain":"access.example.test"}}));
 assert.equal(log.category,"invalid_response");
});

test("rejects an unexpected redirect as an invalid response",async()=>{
 const {status,log}=await probe(async()=>new Response("response-body-sentinel",{status:302,headers:{location:"https://redirect-location-sentinel.example.test"}}));
 assert.deepEqual(log,{event:"codex_runner_status_failed",stage:"capabilities",category:"invalid_response"});
 assert.deepEqual(status,{state:"unavailable",label:"Runner unavailable"});
});

test("preserves successful capabilities and auth status behavior",async()=>{
 let call=0;
 const logs=[];
 const status=await getSafeCodexConnectionStatus({clientFactory:()=>new CodexRunnerClient(configuration,async(_url,options)=>{assert.equal(options.redirect,"manual");return ++call===1?Response.json(capabilities):Response.json({connected:true,authMode:"chatgpt",planType:"plus"})}),logger:value=>logs.push(value)});
 assert.equal(call,2);
 assert.deepEqual(logs,[]);
 assert.deepEqual(status,{state:"connected",label:"Connected to ChatGPT",capabilities:{...capabilities,releaseMetadata:"current"},compatibility:{protocol:"compatible",runnerRevision:"current",codexVersion:"current"},auth:{connected:true,authMode:"chatgpt",planType:"plus"}});
});

test("legacy protocol-v1 capabilities remain compatible and usable during rollout",async()=>{
 const legacy={protocolVersion:1,runnerVersion:"b".repeat(40),codexAvailable:true,deviceAuth:true,jobExecution:true};let call=0;
 const client=new CodexRunnerClient(configuration,async()=>Response.json(++call===1?legacy:{connected:true,authMode:"chatgpt"}));
 assert.deepEqual(await client.capabilities(),{...legacy,releaseMetadata:"legacy"});call=0;
 const status=await getSafeCodexConnectionStatus({clientFactory:()=>client,logger:()=>{}});
 assert.equal(status.state,"connected");assert.equal(status.capabilities.releaseMetadata,"legacy");assert.deepEqual(status.compatibility,{protocol:"compatible",runnerRevision:"unknown",codexVersion:"unknown"});assert.equal(status.capabilities.jobExecution,true);
});

test("build provenance validation distinguishes production and development ADT",async()=>{
 const response=runnerVersion=>Response.json({...capabilities,runnerVersion});
 const make=(production,runnerVersion)=>new CodexRunnerClient({...configuration,production},async()=>response(runnerVersion));
 assert.equal((await make(true,"a".repeat(40)).capabilities()).runnerVersion,"a".repeat(40));
 await assert.rejects(make(true,"development").capabilities(),error=>error.category==="invalid_response");
 assert.equal((await make(false,"a".repeat(40)).capabilities()).runnerVersion,"a".repeat(40));
 assert.equal((await make(false,"development").capabilities()).runnerVersion,"development");
 await assert.rejects(make(false,"dev-build").capabilities(),error=>error.category==="invalid_response");
});

test("capabilities parser rejects malformed release metadata and unsupported protocol",async()=>{
 const client=value=>new CodexRunnerClient(configuration,async()=>Response.json(value));
 for(const value of [{...capabilities,runnerRevision:undefined},{...capabilities,runnerRevision:0},{...capabilities,runnerVersion:"abc123"},{...capabilities,codexVersion:"0.153"},{...capabilities,privateConfiguration:"secret"}])await assert.rejects(client(value).capabilities(),error=>error.category==="invalid_response");
 await assert.rejects(client({...capabilities,protocolVersion:2}).capabilities(),error=>error.category==="runner_update_required");
});

test("logs invalid_response without including the malformed response body",async()=>{
 const {status,log}=await probe(async()=>new Response("response-body-sentinel",{status:200}));
 assert.deepEqual(log,{event:"codex_runner_status_failed",stage:"capabilities",category:"invalid_response"});
 assert.deepEqual(status,{state:"unavailable",label:"Runner unavailable",issue:{stage:"capabilities",
  cause:{origin:"runner",failureCause:"runner_response_json_invalid",upstreamHttpStatus:200},transport:undefined}});
});

test("preserves an invalid response category during auth_status",async()=>{
 let call=0;
 const {status,log}=await probe(async()=>++call===1?Response.json(capabilities):Response.json({connected:"response-body-sentinel"}));
 assert.deepEqual(log,{event:"codex_runner_status_failed",stage:"auth_status",category:"invalid_response"});
 assert.equal(status.state,"unavailable");
 assert.equal(status.label,"Runner authentication status unavailable");
 assert.equal(status.capabilities.codexAvailable,true);
 assert.equal(status.auth,undefined);
});

test("logs configuration failures while preserving the safe missing state",async()=>{
 const logs=[];
 const status=await getSafeCodexConnectionStatus({clientFactory:()=>{throw new (require("../lib/codex-runner-client.ts").CodexRunnerError)("configuration_missing")},logger:value=>logs.push(value)});
 assert.deepEqual(JSON.parse(logs[0]),{event:"codex_runner_status_failed",stage:"configuration",category:"configuration_missing"});
 assert.deepEqual(status,{state:"configuration-missing",label:"Runner configuration missing"});
});

test("device proxy preserves only an allowlisted bounded Runner failure",async()=>{
 const client=new CodexRunnerClient(configuration,async()=>Response.json({error:"device_auth_start_failed",deviceAuthReason:"device_auth_rate_limited",upstreamHttpStatus:429,jsonRpcCode:-32000,accessToken:"response-body-sentinel"},{status:503}));
 let error;try{await client.startDeviceAuth()}catch(caught){error=caught}
 const logs=[];assert.deepEqual(runnerActionFailure("device_auth_start",error,value=>logs.push(value)),{error:"runner_unavailable",runnerCode:"device_auth_start_failed",deviceAuthReason:"device_auth_rate_limited",upstreamHttpStatus:429,jsonRpcCode:-32000});
 assert.deepEqual(JSON.parse(logs[0]),{event:"codex_runner_action_failed",stage:"device_auth_start",category:"runner_unavailable",runnerCode:"device_auth_start_failed",deviceAuthReason:"device_auth_rate_limited",upstreamHttpStatus:429,jsonRpcCode:-32000});
 for(const secret of secrets)assert.doesNotMatch(logs[0],new RegExp(secret));
});

test("device proxy rejects unallowlisted diagnostic fields",async()=>{const client=new CodexRunnerClient(configuration,async()=>Response.json({error:"device_auth_start_failed",deviceAuthReason:"response-body-sentinel",upstreamHttpStatus:"403 response-body-sentinel",jsonRpcCode:1.5,url:"https://response-body-sentinel.invalid"},{status:503}));let error;try{await client.startDeviceAuth()}catch(caught){error=caught}const logs=[];assert.deepEqual(runnerActionFailure("device_auth_start",error,value=>logs.push(value)),{error:"runner_unavailable",runnerCode:"device_auth_start_failed"});assert.doesNotMatch(logs[0],/response-body-sentinel|url|403/)});

test("unknown, malformed, and oversized Runner failures remain generic",async()=>{
 for(const response of [new Response("response-body-sentinel",{status:503}),Response.json({error:"arbitrary_remote_code"},{status:503}),new Response("x".repeat(32_769),{status:503})]){
  const client=new CodexRunnerClient(configuration,async()=>response);await assert.rejects(client.logout(),error=>error.category==="runner_unavailable"&&error.runnerCode===undefined);
 }
});

test("successful device proxy accepts only the OpenAI ceremony URL",async()=>{
 const ceremony={loginId:"login",verificationUrl:"https://auth.openai.com/device",userCode:"SAFE-CODE"};
 assert.deepEqual(await new CodexRunnerClient(configuration,async()=>Response.json(ceremony)).startDeviceAuth(),ceremony);
 await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json({...ceremony,verificationUrl:"https://redirect-location-sentinel.example"})).startDeviceAuth(),error=>error.category==="invalid_response");
});

test("auth diagnostic proxy accepts only the operational bounded shape",async()=>{
 const diagnostic={runnerReachable:true,codexAppServerReady:true,codexVersion:"0.159.3",codexVersionMatchesExpected:true,codexNativeLibc:"glibc",codexAddressPolicyApplies:true,customCaSource:"none",systemCaBundlePresent:true,systemCaBundleReadable:true,systemCaBundleNonEmpty:true,httpProxyConfigured:false,httpsProxyConfigured:false,allProxyConfigured:false,noProxyConfigured:false,dnsResolution:"ok",ipv4Available:true,ipv6Available:false,systemResolverFirstFamily:"ipv4",runnerAddressPolicy:"ipv4_preferred",runnerAddressPolicyEffective:false,kernelIpv6Disabled:false,ipv4TcpConnectivity:"ok",ipv6TcpConnectivity:"unavailable",ipv4TlsConnectivity:"ok",ipv6TlsConnectivity:"unavailable",deviceAuthRoute:{responseReceived:true,status:405},codexHomeReadable:true,codexHomeWritable:true,summary:[]};let request;
 const client=new CodexRunnerClient(configuration,async(url,options)=>{request={url:String(url),options};return Response.json(diagnostic)});assert.deepEqual(await client.authEnvironmentDiagnostics(),diagnostic);assert.equal(new URL(request.url).pathname,"/v1/diagnostics/auth-environment");
 await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json({...diagnostic,rawOutput:"secret"})).authEnvironmentDiagnostics(),error=>error.category==="invalid_response");
});

test("Runner timeout remains short for device start while readiness and active diagnostics use narrow overrides",async()=>{
 const source=await import("node:fs/promises").then(fs=>fs.readFile(new URL("../lib/codex-runner-client.ts",import.meta.url),"utf8"));
 assert.equal(RUNNER_CAPABILITIES_TIMEOUT_MS,12_000);assert.match(source,/DEFAULT_RUNNER_TIMEOUT_MS=8_000/);assert.match(source,/AUTH_DIAGNOSTICS_TIMEOUT_MS=40_000/);assert.match(source,/auth-environment\",\"GET\",AUTH_DIAGNOSTICS_TIMEOUT_MS/);assert.doesNotMatch(source,/auth\/device\/start\",\"POST\",AUTH_DIAGNOSTICS_TIMEOUT_MS/);
 const client=new CodexRunnerClient({...configuration,timeoutMs:5},async(_url,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener("abort",()=>reject(new Error("aborted")))));
 await assert.rejects(client.startDeviceAuth(),error=>error.category==="runner_unavailable"&&error.transport==="timeout");
});

test("capabilities can finish after eight seconds but remain bounded by their readiness deadline",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const delayed=new CodexRunnerClient(configuration,async()=>new Promise(resolve=>setTimeout(()=>resolve(Response.json(capabilities)),8_200)));
 const inside=delayed.capabilities();t.mock.timers.tick(8_200);
 assert.deepEqual(await inside,{...capabilities,releaseMetadata:"current"});
 const bounded=new CodexRunnerClient(configuration,async(_url,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener("abort",()=>reject(new Error("aborted")))));
 const outside=bounded.capabilities();t.mock.timers.tick(RUNNER_CAPABILITIES_TIMEOUT_MS);
 await assert.rejects(outside,error=>error.category==="runner_unavailable"&&error.transport==="timeout");
});

test("capabilities accepts a caller deadline without changing its normal timeout",async()=>{
 const caller=new AbortController();let requestSignal;
 const client=new CodexRunnerClient(configuration,async(_url,options)=>{requestSignal=options.signal;return new Promise((_resolve,reject)=>options.signal.addEventListener("abort",()=>reject(new Error("aborted")),{once:true}))});
 const result=client.capabilities(caller.signal);await Promise.resolve();
 assert.equal(requestSignal.aborted,false);caller.abort();assert.equal(requestSignal.aborted,true);
 await assert.rejects(result,error=>error.category==="runner_unavailable"&&error.transport==="aborted");
});

test("capabilities caller deadline remains active while the response body is pending",async()=>{
 const caller=new AbortController();let bodyAborted=false;
 const client=new CodexRunnerClient(configuration,async(_url,options)=>new Response(new ReadableStream({start(stream){options.signal.addEventListener("abort",()=>{bodyAborted=true;stream.error(new Error("aborted"))},{once:true})}}),{status:200,headers:{"content-type":"application/json"}}));
 const result=client.capabilities(caller.signal);await Promise.resolve();
 caller.abort();
 await assert.rejects(result,error=>error.category==="runner_unavailable"&&error.transport==="aborted");
 assert.equal(bodyAborted,true);
});

test("diagnostics can outlive eight seconds but fail closed at forty seconds without real waiting",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const delayed=new CodexRunnerClient(configuration,async()=>new Promise(resolve=>setTimeout(()=>resolve(Response.json({})),9_000)));
 const inside=delayed.authEnvironmentDiagnostics();t.mock.timers.tick(9_000);
 await assert.rejects(inside,error=>error.category==="invalid_response"&&error.transport===undefined);
 const bounded=new CodexRunnerClient(configuration,async(_url,options)=>new Promise((_resolve,reject)=>options.signal.addEventListener("abort",()=>reject(new Error("aborted")))));
 const outside=bounded.authEnvironmentDiagnostics();t.mock.timers.tick(40_000);
 await assert.rejects(outside,error=>error.category==="runner_unavailable"&&error.transport==="timeout");
});

test("reduced diagnostics reject every non-finite or malformed field",async()=>{const valid={runnerReachable:true,codexAppServerReady:true,codexVersion:"0.159.3",codexVersionMatchesExpected:true,codexNativeLibc:"glibc",codexAddressPolicyApplies:true,customCaSource:"none",systemCaBundlePresent:true,systemCaBundleReadable:true,systemCaBundleNonEmpty:true,httpProxyConfigured:false,httpsProxyConfigured:false,allProxyConfigured:false,noProxyConfigured:false,dnsResolution:"ok",ipv4Available:true,ipv6Available:false,systemResolverFirstFamily:"ipv4",runnerAddressPolicy:"ipv4_preferred",runnerAddressPolicyEffective:false,kernelIpv6Disabled:false,ipv4TcpConnectivity:"ok",ipv6TcpConnectivity:"unavailable",ipv4TlsConnectivity:"ok",ipv6TlsConnectivity:"unavailable",deviceAuthRoute:{responseReceived:true,status:405},codexHomeReadable:true,codexHomeWritable:true,summary:[]};for(const patch of [{ipv4TlsConnectivity:"raw"},{ipv4TcpFailureReason:"raw"},{systemResolverFirstFamily:"raw"},{runnerAddressPolicy:"raw"},{codexNativeLibc:"raw"},{customCaSource:"raw"},{customCaFileReadable:true},{codexVersion:"0.153"},{summary:["ok",42]},{deviceAuthRoute:{responseReceived:true,status:99}},{deviceAuthRoute:{responseReceived:true,status:405,body:"secret"}},{systemCaBundlePresent:"yes"}])await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json({...valid,...patch})).authEnvironmentDiagnostics(),error=>error.category==="invalid_response")});
test("Test Codex client accepts only bounded exact shapes",async()=>{assert.deepEqual(await new CodexRunnerClient(configuration,async()=>Response.json({ok:false,reason:"test_in_progress"})).testCodex(),{ok:false,reason:"test_in_progress"});for(const value of [{ok:true,durationMs:1,output:"secret"},{ok:false,reason:"raw"},{ok:false,reason:"timeout",threadId:"secret"}])await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json(value)).testCodex(),error=>error.category==="invalid_response")});
test("operational job list client accepts only bounded exact safe summaries",async()=>{const id='a'.repeat(48),digest='b'.repeat(64),now='2026-08-18T00:00:00.000Z',valid={capacity:{maxActive:1,activeJobId:id},jobs:[{jobId:id,idempotencyDigest:digest,environmentKey:'dev',state:'running',createdAt:now,updatedAt:now}]};assert.deepEqual(await new CodexRunnerClient(configuration,async()=>Response.json(valid)).jobs(25),valid);for(const value of [{...valid,secret:'x'},{...valid,jobs:[{...valid.jobs[0],outputText:'private'}]},{...valid,jobs:Array(101).fill(valid.jobs[0])},{...valid,capacity:{maxActive:2,activeJobId:null}},{...valid,jobs:[{...valid.jobs[0],state:'unknown'}]}])await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json(value)).jobs(100),error=>error.category==='invalid_response')});
test("operational job list accepts a near-worst-case 100-record response within its dedicated bound",async()=>{const now='2026-08-18T00:00:00.000Z',jobs=Array.from({length:100},(_,index)=>({jobId:index.toString(16).padStart(48,'0'),idempotencyDigest:index.toString(16).padStart(64,'0'),environmentKey:'a'.repeat(80),state:'failed',reason:'interaction_required',createdAt:now,updatedAt:now})),body=JSON.stringify({capacity:{maxActive:1,activeJobId:null},jobs});assert.ok(Buffer.byteLength(body)>32768);assert.ok(Buffer.byteLength(body)<65536);assert.equal((await new CodexRunnerClient(configuration,async()=>new Response(body)).jobs(100)).jobs.length,100);await assert.rejects(new CodexRunnerClient(configuration,async()=>new Response(' '.repeat(65537))).jobs(100),error=>error.category==='invalid_response');await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json({capacity:{maxActive:1,activeJobId:null},jobs:[...jobs,jobs[0]]})).jobs(100),error=>error.category==='invalid_response')});
test('workspace diagnostics client accepts only the exact bounded safe shape',async()=>{const good={environmentKey:'artifact-dev-toolkit',filesystemReady:true,gitAvailable:true,gitRepository:true,headCommit:'a'.repeat(40),dirty:false};const client=new CodexRunnerClient(configuration,async()=>Response.json(good));assert.deepEqual(await client.workspaceDiagnostics('artifact-dev-toolkit'),good);for(const bad of [{...good,cwd:'/private'}, {...good,headCommit:'ABC'}, {...good,dirty:'clean'}, {...good,environmentKey:'other'}]){const invalid=new CodexRunnerClient(configuration,async()=>Response.json(bad));await assert.rejects(invalid.workspaceDiagnostics('artifact-dev-toolkit'),error=>error.category==='invalid_response')}});
test('sandbox diagnostics parser is strict, bounded, and supports an old Runner 404',async()=>{const good={environmentKey:'artifact-dev-toolkit',status:'unavailable',backend:'bubblewrap',reason:'user_namespace_unavailable'};assert.deepEqual(await new CodexRunnerClient(configuration,async()=>Response.json(good)).sandboxDiagnostics(good.environmentKey),good);assert.equal(await new CodexRunnerClient(configuration,async()=>Response.json({error:'not_found'},{status:404})).sandboxDiagnostics(good.environmentKey),null);for(const bad of [{...good,raw:'secret'},{...good,status:'broken'},{...good,backend:'private'},{...good,reason:'arbitrary diagnostic'},{...good,environmentKey:'Other Key'},{...good,status:'available'}])await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json(bad)).sandboxDiagnostics(good.environmentKey),error=>error.category==='invalid_response');await assert.rejects(new CodexRunnerClient(configuration,async()=>new Response('x'.repeat(1025))).sandboxDiagnostics(good.environmentKey),error=>error.category==='invalid_response')});
test('Workspace status renders advisory Git states and never calls unknown clean',()=>{const React=require('react'),{renderToStaticMarkup}=require('react-dom/server'),{WorkspaceSection}=require('../components/CodexRunnerOperationalStatus.tsx'),environment={key:'artifact-dev-toolkit',name:'Artifact Dev Toolkit',enabled:true,ready:true,sandbox:'workspace-write'};const unavailable=renderToStaticMarkup(React.createElement(WorkspaceSection,{items:[{environment,diagnostics:null,sandboxDiagnostic:{state:"unsupported"}}]}));assert.match(unavailable,/require a newer Runner/);const diagnosticUnavailable=renderToStaticMarkup(React.createElement(WorkspaceSection,{items:[{environment,diagnostics:null,sandboxDiagnostic:{state:"unavailable"}}]}));assert.match(diagnosticUnavailable,/currently unavailable/);const nonGit=renderToStaticMarkup(React.createElement(WorkspaceSection,{items:[{environment,diagnostics:{environmentKey:environment.key,filesystemReady:true,gitAvailable:true,gitRepository:false,headCommit:null,dirty:null},sandboxDiagnostic:{state:"unavailable"}}]}));assert.match(nonGit,/Not a Git checkout/);assert.match(nonGit,/repository-aware operations are unavailable/i);assert.match(nonGit,/State unavailable/);assert.doesNotMatch(nonGit,/>Clean</)});

test("control status parser is exact and enforces safe hard-restart combinations",()=>{const valid={emergencyStopped:true,stoppedGeneration:"generation-a",updatedAt:"2026-08-22T00:00:00.000Z",hardRestart:{attempted:true,succeeded:false,reason:"request_failed"},role:"controller",executor:{healthy:true,generation:"generation-b",activeExecutionId:null,activity:null,boundary:"container"}};assert.deepEqual(parseRunnerControlStatus(valid),valid);for(const bad of [{...valid,webhook:"secret"},{...valid,hardRestart:{attempted:true,succeeded:true,reason:"request_failed"}},{...valid,hardRestart:{attempted:false,succeeded:true}},{...valid,hardRestart:{attempted:true,succeeded:false,reason:"raw"}},{...valid,executor:{...valid.executor,privateState:"secret"}}])assert.throws(()=>parseRunnerControlStatus(bad),error=>error.category==="invalid_response")});

test("SQLite storage client strictly validates nested status and backup metadata",async()=>{const backup={backupId:"b-20260909T010203Z-abcdef123456",createdAt:"2026-09-09T01:02:03.000Z",runnerVersion:"a".repeat(40),codexVersion:"0.159.3",databases:[{filename:"state.sqlite",size:42,sha256:"b".repeat(64)}]},status={separateSqliteHomeConfigured:true,sqliteFilesystemClass:"local",sqliteHomeReadable:true,sqliteHomeWritable:true,codexHomeFilesystemClass:"network",backupDirectoryAvailable:true,backupDirectoryWritable:true,lastSuccessfulBackupAt:backup.createdAt,latestBackupId:backup.backupId,retainedBackupCount:1,retention:14,operation:"idle"};assert.deepEqual(await new CodexRunnerClient(configuration,async()=>Response.json({status,backups:[backup]})).sqliteStorage(),{status,backups:[backup]});for(const body of [{status:{...status,privatePath:"/secret"},backups:[backup]},{status:{...status,sqliteFilesystemClass:"nfs"},backups:[backup]},{status,backups:[{...backup,databases:[{...backup.databases[0],filename:"../auth.json"}]}]},{status,backups:[{...backup,databases:[{...backup.databases[0],contents:"secret"}]}]}])await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json(body)).sqliteStorage(),error=>error.category==="invalid_response")});

test("explicit diagnostics strictly validate startup and storage nested objects",async()=>{const base={runnerReachable:true,codexAppServerReady:false,codexVersion:"0.159.3",codexVersionMatchesExpected:true,codexNativeLibc:"glibc",codexAddressPolicyApplies:true,customCaSource:"none",systemCaBundlePresent:true,systemCaBundleReadable:true,systemCaBundleNonEmpty:true,httpProxyConfigured:false,httpsProxyConfigured:false,allProxyConfigured:false,noProxyConfigured:false,dnsResolution:"ok",ipv4Available:true,ipv6Available:false,systemResolverFirstFamily:"ipv4",runnerAddressPolicy:"ipv4_preferred",runnerAddressPolicyEffective:false,kernelIpv6Disabled:false,ipv4TcpConnectivity:"ok",ipv6TcpConnectivity:"unavailable",ipv4TlsConnectivity:"ok",ipv6TlsConnectivity:"unavailable",deviceAuthRoute:{responseReceived:true,status:405},codexHomeReadable:true,codexHomeWritable:true,storage:{codexHomeFilesystemClass:"network",sqliteHomeConfigured:true,sqliteHomeFilesystemClass:"local",sqliteHomeReadable:true,sqliteHomeWritable:true,tmpWritable:true,runMounted:true,backupDirectoryReadable:true,backupDirectoryWritable:true},appServerStartup:{category:"initialize_timeout",elapsedMs:8000,stderrTail:["safe"]},summary:[]};assert.deepEqual(await new CodexRunnerClient(configuration,async()=>Response.json(base)).authEnvironmentDiagnostics(),base);for(const patch of [{appServerStartup:{...base.appServerStartup,stderrTail:Array(13).fill("safe")}},{appServerStartup:{...base.appServerStartup,raw:"secret"}},{storage:{...base.storage,mountPath:"/private"}},{storage:{...base.storage,sqliteHomeFilesystemClass:"nfs"}}])await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json({...base,...patch})).authEnvironmentDiagnostics(),error=>error.category==="invalid_response")});

test("allowlisted storage operation failures remain bounded",async()=>{for(const [code,status] of [["runner_busy",409],["backup_not_found",404],["invalid_backup",409],["sqlite_backup_failed",503],["sqlite_backup_insufficient_space",503],["app_server_shutdown_unconfirmed",503],["restore_failed_rolled_back",503],["restore_rollback_failed",503],["storage_operation_result_unknown",503],["sqlite_home_not_configured",409]])await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json({error:code},{status})).restoreSqliteBackup("b-20260909T010203Z-abcdef123456"),error=>error.runnerCode===code);await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json({error:"raw_private_error",private:"secret"},{status:503})).restoreSqliteBackup("b-20260909T010203Z-abcdef123456"),error=>error.runnerCode===undefined&&error.category==="runner_unavailable")});
test("operational job list accepts conversation_unavailable without relaxing unknown failures",async()=>{const id='c'.repeat(48),digest='d'.repeat(64),now='2026-09-19T00:00:00.000Z',body={capacity:{maxActive:1,activeJobId:null},jobs:[{jobId:id,idempotencyDigest:digest,environmentKey:'dev',state:'failed',reason:'conversation_unavailable',createdAt:now,updatedAt:now}]};assert.deepEqual((await new CodexRunnerClient(configuration,async()=>Response.json(body)).jobs()).jobs[0].reason,'conversation_unavailable');await assert.rejects(new CodexRunnerClient(configuration,async()=>Response.json({...body,jobs:[{...body.jobs[0],reason:'unknown_private_reason'}]})).jobs(),error=>error.category==='invalid_response')});

test("Workspace diagnostics distinguish configured repositories from managed root Git state", () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const { WorkspaceSection } = require("../components/CodexRunnerOperationalStatus.tsx");
  const environment = { key: "dev", name: "Development", enabled: true, ready: true, sandbox: "workspace-write" };
  const diagnostics = { environmentKey: "dev", filesystemReady: true, gitAvailable: true, gitRepository: false, headCommit: null, dirty: null };
  const sandboxDiagnostic = { state: "available", value: { environmentKey: "dev", status: "available", backend: "bubblewrap", reason: "ok" } };
  const render = (workspace = {}) => renderToStaticMarkup(React.createElement(WorkspaceSection, {
    items: [{ environment, diagnostics, sandboxDiagnostic, ...workspace }],
  }));

  const checkout = render({ diagnostics: { ...diagnostics, gitRepository: true, headCommit: "a".repeat(40), dirty: true } });
  assert.match(checkout, />Git checkout<.*>aaaaaaaa…<.*>Modified</);
  const unknown = render({ diagnostics: { ...diagnostics, gitAvailable: false } });
  assert.match(unknown, /Checkout status unavailable/);
  assert.doesNotMatch(unknown, /Not a Git checkout/);

  const managed = { ...environment, managedRepository: true };
  const managedRepository = { owner: "team", repository: "project", baseBranch: "release/stable" };
  const managedRoot = render({ environment: managed, managedRepository });
  assert.match(managedRoot, /Repository configuration.*Repository Manager.*Environment readiness<\/dt><dd>Ready/);
  assert.match(managedRoot, /team\/project.*Base branch.*release\/stable/);
  assert.match(managedRoot, /Local workspace diagnostics.*>Filesystem<.*>Ready<.*>Git executable<.*>Available</);
  assert.match(managedRoot, /Root checkout.*No checkout.*expected for managed roots/);
  assert.match(managedRoot, /prepares task worktrees on demand.*describe only the workspace root/i);
  assert.match(managedRoot, /Local execution sandbox.*Bubblewrap/);
  assert.doesNotMatch(managedRoot, /repository-aware operations are unavailable|Task HEAD|Task working tree/i);

  const managedCheckout = render({
    environment: managed,
    managedRepository,
    diagnostics: { ...diagnostics, gitRepository: true, headCommit: "b".repeat(40), dirty: true },
  });
  assert.match(managedCheckout, /Root checkout<\/dt><dd>Git checkout.*Root HEAD.*bbbbbbbb….*Root working tree<\/dt><dd>Modified/);
  assert.doesNotMatch(managedCheckout, /No checkout/);

  const partial = render({ environment: { ...managed, ready: false }, managedRepository: null });
  assert.match(partial, /Environment readiness<\/dt><dd>Not ready/);
  assert.match(partial, /Configured repository<\/dt><dd>Unavailable.*Base branch<\/dt><dd>Unavailable/);
  assert.match(partial, /Root checkout.*No checkout/);

  const unsupported = render({ environment: { ...managed, enabled: false, ready: false }, managedRepository, diagnostics: null });
  assert.match(unsupported, /Environment readiness<\/dt><dd>Disabled/);
  assert.match(unsupported, /team\/project.*require a newer Runner/);
  assert.doesNotMatch(unsupported, /<dt>Root checkout/);
});
