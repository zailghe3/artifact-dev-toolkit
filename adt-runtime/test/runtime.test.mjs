import expectedRelease from '../release.json' with {type:'json'};
import {AGENT_SECURITY_PATH} from "../dist/agent-contract.js";
import {RUNTIME_CONTROL_PATH} from "../dist/runtime-control-contract.js";
import {PostgresOperationError} from "../dist/postgres.js";
import test from 'node:test';import {createServer as createHttpServer} from 'node:http';import assert from 'node:assert/strict';import {generateKeyPairSync,createPublicKey,webcrypto} from 'node:crypto';
import {access} from 'node:fs/promises';import {isAbsolute} from 'node:path';
import {Agent,ModelRefusalError,ModelTimeoutError,Runner} from '@openai/agents';import {ScriptedModel,assistantMessage,functionCall} from '@openai/agents/testing';import OpenAI from 'openai';
import {createRuntimeServer,runtimeBuildRevision,RUNTIME_INBOUND_REQUEST_TIMEOUT_MS,RUNTIME_HEADERS_TIMEOUT_MS,RUNTIME_EXECUTION_RESPONSE_TIMEOUT_MS} from '../dist/server.js';import {executeOpenAIAgents,MAX_TURNS,MODEL_TIMEOUT_MS} from '../dist/openai-agents.js';import {LANGGRAPH_EXECUTE_PATH} from '../dist/langgraph.js';import {AUTH_WINDOW_MS,EXECUTE_PATH,MAX_NONCES,PROTOCOL_VERSION,READINESS_PATH,SECURITY_TEST_PATH,ReplayCache,sha256,signature} from '../dist/protocol.js';import {REDEPLOY_PATH} from '../dist/redeploy.js';
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048,publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}),publicDer=createPublicKey(publicKey).export({type:'spki',format:'der'}),keyId=sha256(publicDer),auth='a'.repeat(48);
const request={protocolVersion:PROTOCOL_VERSION,capability:'openai-agents',requestId:'request-identifier-1',idempotencyKey:'run:step:1:1',agentName:'Agent',instructions:'Exact prompt',input:'Exact input',model:'gpt-5',options:{reasoningEffort:'high',verbosity:'low',maxOutputTokens:321}};
async function wrap(credential='provider-secret',id=keyId,aadValue=`${PROTOCOL_VERSION}:openai-agents:${request.idempotencyKey}`){const key=await webcrypto.subtle.importKey('spki',publicDer,{name:'RSA-OAEP',hash:'SHA-256'},false,['encrypt']),content=await webcrypto.subtle.generateKey({name:'AES-GCM',length:256},true,['encrypt']),raw=await webcrypto.subtle.exportKey('raw',content),iv=webcrypto.getRandomValues(new Uint8Array(12)),aad=new TextEncoder().encode(aadValue),cipher=await webcrypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:aad,tagLength:128},content,new TextEncoder().encode(credential)),wrapped=await webcrypto.subtle.encrypt({name:'RSA-OAEP'},key,raw),b=x=>Buffer.from(x).toString('base64url');return{version:1,keyId:id,algorithm:'RSA-OAEP-256+A256GCM',wrappedKey:b(wrapped),nonce:b(iv),ciphertext:b(cipher)}}
function headers(method,path,body,nonce='abcdefghijklmnop'){const timestamp=String(Date.now()),digest=sha256(body);return{'x-adt-protocol':PROTOCOL_VERSION,'x-adt-timestamp':timestamp,'x-adt-nonce':nonce,'x-adt-content-sha256':digest,'x-adt-signature':signature(auth,method,path,timestamp,nonce,digest),'content-type':'application/json'}}
async function fixtureWith(extra={}){const observed={},model=new ScriptedModel([[assistantMessage('bounded output')]]),runtime=await createRuntimeServer({host:'127.0.0.1',port:0,authSecret:auth,privateKeyPem:privateKey,revision:'revision-test',...extra,factories:{client:c=>{observed.client=c;return new OpenAI(c)},provider:c=>{observed.provider=c;return{getModel:async()=>model,close:async()=>{observed.closed=true}}},runner:c=>{observed.runner=c;return new Runner(c)},agent:c=>{observed.agent=c;return new Agent(c)},...extra.factories}});await runtime.listen();const address=runtime.server.address(),base=`http://127.0.0.1:${address.port}`;return{runtime,base,observed,model}}
async function fixture(){return fixtureWith()}
test('signed readiness preserves the PostgreSQL probe cause and a derived reference',async t=>{
 const events=[];
 let probe=()=>false;
 const f=await fixtureWith({operationalDatabaseReady:async()=>probe(),logger:event=>events.push(event)});
 t.after(()=>f.runtime.close());
 const health=await fetch(f.base+'/healthz');
 assert.equal(health.status,503);
 assert.deepEqual(await health.json(),{ok:false});
 for(const cause of ['postgres_installation_invalid','postgres_permission_denied']){
  if(cause==='postgres_permission_denied')probe=()=>{throw new PostgresOperationError(cause,Error('private schema text'))};
  const requestNonce=crypto.randomUUID();
  const response=await fetch(f.base+READINESS_PATH,{headers:headers('GET',READINESS_PATH,'',requestNonce)});
  assert.equal(response.status,503);
  const wire=await response.json();
  assert.deepEqual(wire.error.evidence,{component:'adt_runtime',operation:'runtime_readiness',cause,outcome:'not_started'});
  assert.equal(wire.error.providerExecutionEntered,false);
  assert.equal(events.at(-1).cause,cause);
  assert.equal(events.at(-1).requestId,sha256(requestNonce).slice(0,32));
  assert.doesNotMatch(JSON.stringify([wire,events]),/private schema text/);
  assert.ok(!JSON.stringify([wire,events]).includes(requestNonce));
 }
});
test('response stream storage failure records a bounded cause independently of successful execution',async t=>{
 const events=[];
 const f=await fixtureWith({logger:event=>events.push(event),responseStreams:{writer:async()=>{
  throw new PostgresOperationError('postgres_permission_denied',Error('private stream SQL'));
 }}});
 t.after(()=>f.runtime.close());
 const body=JSON.stringify({...request,credential:await wrap()});
 const response=await fetch(f.base+EXECUTE_PATH,{method:'POST',headers:headers('POST',EXECUTE_PATH,body),body});
 assert.equal(response.status,200);
 assert.equal((await response.json()).result.outputText,'bounded output');
 const diagnostic=events.find(event=>event.event==='runtime_response_stream_unavailable');
 assert.equal(diagnostic.stage,'admission');
 assert.equal(diagnostic.cause,'postgres_permission_denied');
 assert.equal(diagnostic.requestId,request.requestId);
 assert.doesNotMatch(JSON.stringify(events),/private stream SQL|provider-secret/);
});
test('image-owned build revision takes precedence while local development retains an explicit fallback',()=>{assert.equal(runtimeBuildRevision({ADT_RUNTIME_REVISION:'operator-stale-secret'},()=> 'built-sha\n'),'built-sha');assert.equal(runtimeBuildRevision({ADT_RUNTIME_REVISION:'local-revision'},()=>{throw new Error('no image file')}),'local-revision');assert.equal(runtimeBuildRevision({},()=>{throw new Error('no image file')}),'development')});
test('official SDK boundary preserves isolated hardened invocation settings',async()=>{const observed={},model=new ScriptedModel([[assistantMessage('  exact SDK output  ')]]);const output=await executeOpenAIAgents({...request,credential:await wrap()},'one-secret',{client:c=>{observed.client=c;return new OpenAI(c)},provider:c=>({getModel:async()=>model,close:async()=>{observed.closed=true}}),runner:c=>{observed.runner=c;return new Runner(c)},agent:c=>{observed.agent=c;return new Agent(c)}});assert.equal(output,'  exact SDK output  ');assert.deepEqual(observed.client,{apiKey:'one-secret',maxRetries:0});assert.equal(observed.runner.tracingDisabled,true);assert.deepEqual(observed.agent.modelSettings,{store:false,parallelToolCalls:false,timeoutMs:30000,maxTokens:321,reasoning:{effort:'high'},text:{verbosity:'low'}});assert.equal(MAX_TURNS,6);assert.equal(MODEL_TIMEOUT_MS,30000);const custom={};await executeOpenAIAgents({...request,executionTimeoutMs:120000,credential:await wrap()},'one-secret',{client:c=>new OpenAI(c),provider:()=>({}),runner:()=>({run:async()=>({finalOutput:'ok'})}),agent:c=>{custom.settings=c.modelSettings;return {}}});assert.equal(custom.settings.timeoutMs,120000);assert.equal(observed.closed,true)});
test('authenticated encrypted HTTP execution succeeds without plaintext credential transport',async t=>{const f=await fixture();t.after(()=>f.runtime.close());const empty='',ready=await fetch(f.base+READINESS_PATH,{method:'GET',headers:headers('GET',READINESS_PATH,empty,'readiness-nonce-1')}),readiness=await ready.json();assert.equal(readiness.protocolVersion,PROTOCOL_VERSION);assert.equal(readiness.runtimeRevision,'revision-test');assert.equal(readiness.runtimeReleaseRevision,expectedRelease.releaseRevision);assert.ok(readiness.capabilities.includes('mcp:streamable-http:discover'));assert.ok(readiness.capabilities.includes('mcp:streamable-http:call'));assert.equal(readiness.credentialWrappingKeyId,keyId);const payload={...request,credential:await wrap()},body=JSON.stringify(payload);assert.doesNotMatch(body,/provider-secret/);const response=await fetch(f.base+EXECUTE_PATH,{method:'POST',headers:headers('POST',EXECUTE_PATH,body,'execution-nonce-1'),body});assert.equal(response.status,200);assert.equal((await response.json()).result.outputText,'bounded output');assert.equal(f.observed.client.apiKey,'provider-secret');assert.equal(f.observed.client.maxRetries,0)});
test('retired linear LangGraph capability is rejected before checkpoint or node work',async t=>{const f=await fixture();t.after(()=>f.runtime.close());const payload={protocolVersion:PROTOCOL_VERSION,capability:'langgraph:linear',requestId:'retired-linear',runId:crypto.randomUUID(),initialInput:'input',plan:{nodes:[{id:'a',agentId:'agent-a'}],edges:[],entryNodeId:'a',terminalNodeId:'a',maxStepExecutions:1},checkpointGateway:{url:'https://unreachable.invalid/checkpoints',authority:'c'.repeat(32)},nodeGateway:{url:'https://unreachable.invalid/nodes'}},body=JSON.stringify(payload),response=await fetch(f.base+LANGGRAPH_EXECUTE_PATH,{method:'POST',headers:headers('POST',LANGGRAPH_EXECUTE_PATH,body,'retired-linear-nonce'),body}),wire=await response.json();assert.equal(response.status,400);assert.equal(wire.error.code,'invalid_request');assert.equal(wire.error.providerExecutionEntered,false)});
test('authentication binds body, method, path and rejects missing, stale, invalid, and replayed metadata',async t=>{const f=await fixture();t.after(()=>f.runtime.close());const body=JSON.stringify({...request,credential:await wrap()});for(const [name,init] of [['missing',{}],['tampered',{headers:headers('POST',EXECUTE_PATH,body),body:body+' '}],['path',{headers:headers('POST','/wrong',body),body}],['method',{method:'PUT',headers:headers('POST',EXECUTE_PATH,body),body}]]){const response=await fetch(f.base+EXECUTE_PATH,{method:'POST',body,...init});assert.equal(response.status,401,name)}const stale=headers('POST',EXECUTE_PATH,body,'stale-nonce-value');stale['x-adt-timestamp']=String(Date.now()-AUTH_WINDOW_MS-1);stale['x-adt-signature']=signature(auth,'POST',EXECUTE_PATH,stale['x-adt-timestamp'],stale['x-adt-nonce'],stale['x-adt-content-sha256']);assert.equal((await fetch(f.base+EXECUTE_PATH,{method:'POST',headers:stale,body})).status,401);const replay=headers('POST',EXECUTE_PATH,body,'replay-nonce-value');assert.equal((await fetch(f.base+EXECUTE_PATH,{method:'POST',headers:replay,body})).status,200);assert.equal((await fetch(f.base+EXECUTE_PATH,{method:'POST',headers:replay,body})).status,401)});
test('readiness exposes only bounded configured redeploy targets without secret details',async t=>{const complete={runtime:'http://portainer.local/runtime',executor:'http://portainer.local/executor','repository-manager':'http://portainer.local/repository',controller:'http://portainer.local/controller'};for(const [configuration,targets] of [[{},[]],[{runtime:complete.runtime},['runtime']],[{...complete,controller:undefined},['runtime']],[complete,['runtime','runner']]]){const f=await fixtureWith({redeploy:configuration});t.after(()=>f.runtime.close());const response=await fetch(f.base+READINESS_PATH,{method:'GET',headers:headers('GET',READINESS_PATH,'',`readiness-redeploy-${targets.length}-${configuration.controller?'full':'partial'}`)}),text=await response.text(),wire=JSON.parse(text);assert.deepEqual(wire.redeployTargets,targets);assert.doesNotMatch(text,/portainer\.local|webhook|secret|\/run\/secrets/i)}});

test('redeploy endpoint authenticates, validates fixed targets, and rejects exact replay without redispatch',async t=>{let dispatches=0;const events=[],configuration={runtime:'http://portainer.local/runtime',executor:'http://portainer.local/executor','repository-manager':'http://portainer.local/repository',controller:'http://portainer.local/controller'},f=await fixtureWith({redeploy:configuration,redeployFetcher:async()=>{dispatches++;return new Response(null,{status:202})},logger:event=>events.push(event)});t.after(()=>f.runtime.close());const valid=JSON.stringify({target:'runtime',requestId:'redeploy-request'});assert.equal((await fetch(f.base+REDEPLOY_PATH,{method:'POST',body:valid})).status,401);const invalid=JSON.stringify({target:'app',requestId:'invalid-target'});assert.equal((await fetch(f.base+REDEPLOY_PATH,{method:'POST',headers:headers('POST',REDEPLOY_PATH,invalid,'invalid-redeploy-nonce'),body:invalid})).status,400);const signed=headers('POST',REDEPLOY_PATH,valid,'redeploy-replay-nonce'),accepted=await fetch(f.base+REDEPLOY_PATH,{method:'POST',headers:signed,body:valid}),text=await accepted.text();assert.equal(accepted.status,202);assert.equal(dispatches,1);assert.equal((await fetch(f.base+REDEPLOY_PATH,{method:'POST',headers:signed,body:valid})).status,401);assert.equal(dispatches,1);assert.doesNotMatch(text+JSON.stringify(events),/portainer\.local/)});

test('missing redeploy configuration fails without dispatch or secret exposure',async t=>{let dispatches=0;const f=await fixtureWith({redeployFetcher:async()=>{dispatches++;return new Response(null,{status:202})}});t.after(()=>f.runtime.close());const body=JSON.stringify({target:'runner',requestId:'missing-runner'}),response=await fetch(f.base+REDEPLOY_PATH,{method:'POST',headers:headers('POST',REDEPLOY_PATH,body,'missing-runner-nonce'),body}),text=await response.text();assert.equal(response.status,503);assert.equal(dispatches,0);assert.match(text,/not configured/);assert.doesNotMatch(text,/webhook|https?:/i)});

test('redeploy logs each dispatch before fetch and preserves safe completion and response semantics',async t=>{
 const configuration={runtime:'http://10.0.0.2/api/webhooks/private-runtime-token',executor:'http://10.0.0.2/api/webhooks/private-executor-token','repository-manager':'http://10.0.0.2/api/webhooks/private-repository-token',controller:'http://10.0.0.2/api/webhooks/private-controller-token'};
 for(const target of ['runtime','runner'])for(const outcome of ['accepted','rejected','ambiguous']){
  const events=[],timeline=[],roles=target==='runtime'?['runtime']:['executor','repository-manager','controller'];
  let calls=0,now=Date.now();
  const f=await fixtureWith({redeploy:configuration,now:()=>now,logger:event=>{events.push(event);timeline.push(`log:${event.event}:${event.role}`)},redeployFetcher:async(url,init)=>{
   const role=roles[calls++];timeline.push(`fetch:${role}`);
   assert.equal(url,configuration[role]);assert.equal(init.method,'POST');assert.equal(init.redirect,'manual');
   now+=25;
   if(outcome==='ambiguous')throw new TypeError(`private exception ${url} Authorization: Bearer private-credential`);
   return new Response('private response body',{status:outcome==='accepted'?202:403});
  }});
  t.after(()=>f.runtime.close());
  const requestId=`redeploy-${target}-${outcome}`,body=JSON.stringify({target,requestId}),signed=headers('POST',REDEPLOY_PATH,body,requestId);
  const response=await fetch(f.base+REDEPLOY_PATH,{method:'POST',headers:signed,body}),responseText=await response.text(),wire=JSON.parse(responseText);
  assert.equal(response.status,outcome==='accepted'?202:502);
  const attempted=outcome==='accepted'?roles:roles.slice(0,1);
  assert.equal(calls,attempted.length,'ambiguous or rejected requests never retry or dispatch later roles');
  assert.deepEqual(timeline,[...attempted.flatMap(role=>[`log:runtime_redeploy_role_dispatching:${role}`,`fetch:${role}`]),...attempted.map(role=>`log:runtime_redeploy_role_completed:${role}`)]);
  assert.deepEqual(events.filter(event=>event.event==='runtime_redeploy_role_dispatching'),attempted.map(role=>({event:'runtime_redeploy_role_dispatching',protocolVersion:PROTOCOL_VERSION,runtimeRevision:'revision-test',operation:'infrastructure_redeploy',requestId,target,role,stage:'webhook_dispatch',providerExecutionEntered:false})));
  const completions=events.filter(event=>event.event==='runtime_redeploy_role_completed');
  assert.equal(completions.length,attempted.length);
  for(const event of completions){assert.equal(event.result,outcome);assert.equal(event.requestId,requestId);assert.equal(event.target,target);assert.equal(event.elapsedMs,25);assert.equal(event.httpStatus,outcome==='ambiguous'?undefined:outcome==='accepted'?202:403)}
  if(outcome==='accepted')assert.equal(wire.result.state,'accepted');
  else{assert.equal(wire.error.ambiguous,outcome==='ambiguous');assert.equal(wire.error.retryable,false);assert.equal(wire.error.category,outcome==='ambiguous'?'provider_start_ambiguous':'provider_rejected');assert.match(wire.error.safeMessage,outcome==='ambiguous'?/outcome is uncertain/:/request rejected/)}
  const combined=responseText+JSON.stringify(events);
  for(const secret of [auth,signed['x-adt-signature'],...Object.values(configuration),'private-credential','private response body','private exception','10.0.0.2'])assert.equal(combined.includes(secret),false,`must not expose ${secret===auth?'authentication secret':'private upstream material'}`);
  assert.doesNotMatch(combined,/Authorization|x-adt-signature/);
 }
});

test('replay cache is bounded and credential envelope rejects the wrong key identity',async t=>{const cache=new ReplayCache(3);for(let i=0;i<20;i++)assert.equal(cache.accept(`nonce-${i}`),true);assert.equal(cache.size,3);assert.equal(MAX_NONCES,10000);const f=await fixture();t.after(()=>f.runtime.close());const body=JSON.stringify({...request,credential:await wrap('private-provider-text','wrong-key')});const response=await fetch(f.base+EXECUTE_PATH,{method:'POST',headers:headers('POST',EXECUTE_PATH,body,'wrong-key-nonce-1'),body}),text=await response.text();assert.equal(response.status,400);assert.doesNotMatch(text,/private-provider-text|provider-secret/)});
test('SDK failures are safe, trusted classifications and provider retry is disabled',async()=>{for(const [error,category,cause] of [[new ModelTimeoutError({timeoutMs:30000}),'provider_timeout','timeout'],[new ModelRefusalError('private refusal'),'provider_rejected','provider_refusal'],[Object.assign(new Error('private'),{status:401}),'authentication_failed','http_rejected'],[Object.assign(new Error('private'),{status:403}),'permission_denied','http_rejected'],[Object.assign(new Error('private'),{status:429}),'rate_limited','http_rejected'],[Object.assign(new Error('private'),{status:503}),'provider_unavailable','http_rejected'],[Object.assign(new Error('private'),{category:'authentication_failed'}),'internal_error','unexpected_model_failure']])await assert.rejects(executeOpenAIAgents({...request,credential:await wrap()},'secret',{provider:()=>({getModel:async()=>new ScriptedModel([{type:'error',error}])})}),e=>e.category===category&&e.evidence?.cause===cause&&e.retryable===false&&!e.safeMessage.includes('private'));let calls=0;await assert.rejects(executeOpenAIAgents({...request,credential:await wrap()},'secret',{client:c=>new OpenAI({...c,fetch:async()=>{calls++;return Response.json({error:{message:'private'}},{status:429})}})}));assert.equal(calls,1)});
test('wrapping fingerprint is derived from the loaded private key and logs stay structured and secret free',async t=>{const events=[],f=await fixtureWith({logger:event=>events.push(event)});t.after(()=>f.runtime.close());assert.equal(f.runtime.keyId,keyId);const body=JSON.stringify({...request,instructions:'sensitive-prompt-fixture',input:'sensitive-input-fixture',credential:await wrap('sensitive-credential-fixture','wrong-key')});const response=await fetch(f.base+EXECUTE_PATH,{method:'POST',headers:headers('POST',EXECUTE_PATH,body,'logging-nonce-value'),body});assert.equal(response.status,400);assert.ok(events.some(event=>event.event==='runtime_request_rejected'&&event.result==='credential_invalid'&&event.providerExecutionEntered===false));const logged=JSON.stringify(events);assert.doesNotMatch(logged,/sensitive-prompt-fixture|sensitive-input-fixture|sensitive-credential-fixture|wrong-key|wrappedKey|ciphertext|x-adt-signature/)});
test('UTF-8 output bounds accept the byte limit and reject multibyte overflow safely',async()=>{for(const [output,category] of [['é'.repeat(131072),undefined],['é'.repeat(131073),'output_too_large']]){const model=new ScriptedModel([[assistantMessage(output)]]),call=executeOpenAIAgents({...request,credential:await wrap()},'secret',{provider:()=>({getModel:async()=>model}),runner:c=>new Runner(c),agent:c=>new Agent(c)});if(category)await assert.rejects(call,error=>error.category===category&&error.retryable===false);else assert.equal(Buffer.byteLength(await call,'utf8'),262144)}});

test('Agents SDK tool call receives bounded gateway content and continues to final text',async()=>{let gateway;const model=new ScriptedModel([[functionCall('artifact_search',{query:'design'},{callId:'call-safe-1'})],[assistantMessage('Used bounded artifact content.')]]),output=await executeOpenAIAgents({...request,tools:['artifact_search'],toolGateway:{url:'https://adt.example/tool',authority:'signed-authority'},credential:await wrap()},'secret',{provider:()=>({getModel:async()=>model}),runner:c=>new Runner(c),agent:c=>new Agent(c),fetcher:async(url,init)=>{gateway={url,headers:init.headers,body:JSON.parse(init.body)};return Response.json({results:[{id:'design',body:'bounded content'}],truncated:false})}});assert.equal(output,'Used bounded artifact content.');assert.equal(gateway.url,'https://adt.example/tool');assert.equal(gateway.headers.authorization,'Bearer signed-authority');assert.deepEqual(gateway.body.arguments,{query:'design'});assert.equal(gateway.body.callId,'call-safe-1');assert.equal(JSON.stringify(gateway).includes('provider-secret'),false)});

test('generic tool security gate preserves the provider call ID around Artifact Search execution',async()=>{const order=[],model=new ScriptedModel([[functionCall('artifact_search',{query:'design'},{callId:'call-gated'})],[assistantMessage('done')]]);await executeOpenAIAgents({...request,tools:['artifact_search'],toolGateway:{url:'https://adt.example/tool',authority:'authority'},credential:await wrap()},'secret',{provider:()=>({getModel:async()=>model}),runner:c=>new Runner(c),agent:c=>new Agent(c),securityGate:{authorize:async value=>{order.push(`gate:${value.name}:${value.callId}`)},completed:async(value,result)=>order.push(`complete:${value.callId}:${result}`)},fetcher:async()=>{order.push('execute');return Response.json({results:[]})}});assert.deepEqual(order,['gate:artifact_search:call-gated','execute','complete:call-gated:{"results":[]}'])});

test('execution-path diagnostic is authenticated, probes every callback, and never enters provider execution',async t=>{const events=[],f=await fixtureWith({logger:event=>events.push(event)});t.after(()=>f.runtime.close());const {EXECUTION_PATH_DIAGNOSTIC_PATH,EXECUTION_PATH_DIAGNOSTIC_CAPABILITY}=await import('../dist/execution-path-diagnostic.js'),gateway=await new Promise(resolve=>{const server=createHttpServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;assert.deepEqual(Object.keys(JSON.parse(raw)).sort(),['operation','target']);assert.equal(req.headers.authorization,'Bearer narrow-token');res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ok:true,authorityAccepted:true,backendAvailable:true}))}).listen(0,'127.0.0.1',()=>resolve(server))});t.after(()=>new Promise(resolve=>gateway.close(resolve)));const address=gateway.address(),payload={protocolVersion:PROTOCOL_VERSION,capability:EXECUTION_PATH_DIAGNOSTIC_CAPABILITY,requestId:'diagnostic-request',targets:{checkpoint:{url:`http://127.0.0.1:${address.port}/actual-checkpoint`,authority:'narrow-token'},'graph-node':{url:`http://127.0.0.1:${address.port}/actual-graph-node`,authority:'narrow-token'}}},body=JSON.stringify(payload);assert.equal((await fetch(f.base+EXECUTION_PATH_DIAGNOSTIC_PATH,{method:'POST',body})).status,401);const response=await fetch(f.base+EXECUTION_PATH_DIAGNOSTIC_PATH,{method:'POST',headers:headers('POST',EXECUTION_PATH_DIAGNOSTIC_PATH,body,'diagnostic-nonce'),body}),wire=await response.json();assert.equal(response.status,200);assert.equal(wire.results[0].backendAvailable,true);assert.equal(f.observed.client,undefined);assert.ok(events.every(event=>event.providerExecutionEntered!==true));assert.doesNotMatch(JSON.stringify(events),/narrow-token|authorization|actual-checkpoint/)});

test('Runtime keeps inbound protections narrow and applies a fixed response-lifecycle socket ceiling',async t=>{const f=await fixture();t.after(()=>f.runtime.close());assert.equal(f.runtime.server.requestTimeout,RUNTIME_INBOUND_REQUEST_TIMEOUT_MS);assert.equal(f.runtime.server.headersTimeout,RUNTIME_HEADERS_TIMEOUT_MS);assert.equal(f.runtime.server.timeout,RUNTIME_EXECUTION_RESPONSE_TIMEOUT_MS);assert.equal(RUNTIME_INBOUND_REQUEST_TIMEOUT_MS,60000);assert.equal(RUNTIME_HEADERS_TIMEOUT_MS,10000);assert.equal(RUNTIME_EXECUTION_RESPONSE_TIMEOUT_MS,150000);assert.ok(RUNTIME_EXECUTION_RESPONSE_TIMEOUT_MS>126000)});

test('socket response timeout governs active execution independently of inbound request parsing',async t=>{const slow=await fixtureWith({factories:{runner:()=>({run:async()=>{await new Promise(resolve=>setTimeout(resolve,40));return{finalOutput:'slow'}}}),agent:()=>({})}});t.after(()=>slow.runtime.close());slow.runtime.server.timeout=10;const payload={...request,executionTimeoutMs:120000,credential:await wrap()},body=JSON.stringify(payload);await assert.rejects(fetch(slow.base+EXECUTE_PATH,{method:'POST',headers:headers('POST',EXECUTE_PATH,body,'slow-timeout-nonce'),body}));assert.equal(slow.runtime.server.requestTimeout,60000);const allowed=await fixtureWith({factories:{runner:()=>({run:async()=>{await new Promise(resolve=>setTimeout(resolve,20));return{finalOutput:'allowed'}}}),agent:()=>({})}});t.after(()=>allowed.runtime.close());const allowedBody=JSON.stringify({...request,executionTimeoutMs:120000,credential:await wrap()});const response=await fetch(allowed.base+EXECUTE_PATH,{method:'POST',headers:headers('POST',EXECUTE_PATH,allowedBody,'allowed-timeout-nonce'),body:allowedBody});assert.equal(response.status,200);assert.equal((await response.json()).result.outputText,'allowed');assert.equal(allowed.runtime.server.timeout,150000)});

function securityLifecycle(outcome,{readiness=true,shutdown=async()=>{}}={}){const events=[],state={inits:0,shutdowns:0,events};const verdict={eventId:'event',sessionId:'session',madCode:outcome==='deny'?'M0':'',policy:{mode:3,policyM0:outcome==='deny',policyM2:false,policyM3:false,policyM4:false},hitl:null},handler={handleChatModelStart:async(_model,input,turn)=>events.push(['model-start',turn,input]),handleLLMEnd:async(data,turn)=>events.push(['model-end',turn,data]),handleLLMError:async()=>{},handleToolStart:async(_tool,_args,_run,_parent,metadata)=>events.push(['tool-start',metadata.tool_call_id]),handleToolEnd:async()=>events.push(['tool-end']),handleToolError:async()=>events.push(['tool-error'])},client={waitForPolicyReady:async()=>typeof readiness==='function'?readiness():readiness,loginAcked:()=>true,policyActive:()=>true,blockTimeout:value=>value,waitForToolCallVerdict:async callId=>{events.push(['verdict',callId]);return outcome==='unavailable'?null:verdict}};return{state,runtime:{init:async options=>{state.inits++;state.init=options},shutdown:async()=>{state.shutdowns++;await shutdown()},getHandler:()=>handler,getWebSocketClient:()=>client}}}
async function securedBody(){const requestId=crypto.randomUUID();return JSON.stringify({protocolVersion:PROTOCOL_VERSION,capability:'agent:progress-v1',requestId,profile:{profileId:'production',endpointUrl:'wss://security.example/events',decisionTimeoutMs:250},context:{id:'invocation',model:'gpt-4.1',instructions:'prompt',conversation:[{role:'user',text:'request'}],call:{id:'provider-call-secure',name:'artifact_search',arguments:{query:'design'}}},credential:await wrap('adrian-secret',keyId,`${PROTOCOL_VERSION}:agent:progress-v1:${requestId}`)})}
async function postSecurity(f,id=crypto.randomUUID()){const body=await securedBody();return fetch(f.base+AGENT_SECURITY_PATH,{method:'POST',headers:headers('POST',AGENT_SECURITY_PATH,body,id),body})}


async function securityTestBody(id="security-profile-test"){return JSON.stringify({protocolVersion:PROTOCOL_VERSION,capability:"security:adrian:test",requestId:id,profileId:"production",endpointUrl:"wss://security.example/events",decisionTimeoutMs:250,credential:await wrap("adrian-secret",keyId,`${PROTOCOL_VERSION}:security:adrian:test:${id}`)})}

test("Security Profile Test requires the same handler, client, and positive policy readiness as secured execution",async t=>{
 const cases=[
  {name:"ready",handler:true,client:true,policy:true,status:200},
  {name:"missing-handler",handler:false,client:true,policy:true,status:503,code:"adrian_sdk_readiness_failed"},
  {name:"missing-client",handler:true,client:false,policy:true,status:503,code:"adrian_sdk_readiness_failed"},
  {name:"policy-unavailable",handler:true,client:true,policy:false,status:503,code:"adrian_sdk_readiness_failed"},
 ];
 for(const item of cases)await t.test(item.name,async()=>{let providers=0,tools=0;const runtime={init:async()=>{},shutdown:async()=>{},getHandler:()=>item.handler?{}:null,getWebSocketClient:()=>item.client?{waitForPolicyReady:async()=>item.policy,loginAcked:()=>item.policy,policyActive:()=>item.policy,blockTimeout:value=>value}:null},f=await fixtureWith({adrianRuntime:runtime,adrianProbe:async()=>({ok:true,stage:"policy",safeCode:"ready",policyMode:"block",elapsedMs:1}),factories:{provider:()=>{providers++;return{}},fetcher:async()=>{tools++;return Response.json({})}}});t.after(()=>f.runtime.close());const body=await securityTestBody(`test-${item.name}`),response=await fetch(f.base+SECURITY_TEST_PATH,{method:"POST",headers:headers("POST",SECURITY_TEST_PATH,body,`${item.name}-nonce-value`),body}),wire=await response.json();assert.equal(response.status,item.status);if(item.status===200)assert.equal(wire.result.state,"ready");else{assert.equal(wire.error.category,"security_unavailable");assert.equal(wire.error.code,item.code);assert.equal(wire.error.providerExecutionEntered,false)}assert.equal(providers,0);assert.equal(tools,0);assert.doesNotMatch(JSON.stringify(wire),/adrian-secret|wrappedKey|ciphertext|private/)});
});

test('Security Profile commissioning supplies and removes a writable absolute Adrian log',async t=>{const lifecycle=securityLifecycle('allow'),events=[],f=await fixtureWith({logger:event=>events.push(event),adrianRuntime:lifecycle.runtime,adrianProbe:async()=>({ok:true,stage:'policy',safeCode:'ready',policyMode:'block',elapsedMs:1})});t.after(()=>f.runtime.close());const body=await securityTestBody('temp-log-ready'),response=await fetch(f.base+SECURITY_TEST_PATH,{method:'POST',headers:headers('POST',SECURITY_TEST_PATH,body,'temp-log-ready-nonce'),body}),wire=await response.json();assert.equal(response.status,200);assert.equal(wire.result.state,'ready');assert.equal(isAbsolute(lifecycle.state.init.logFile),true);assert.match(lifecycle.state.init.logFile,/adt-adrian-[^/]+\/events\.jsonl$/);assert.doesNotMatch(lifecycle.state.init.logFile,/adrian-secret|temp-log-ready/);await assert.rejects(access(lifecycle.state.init.logFile));assert.equal(lifecycle.state.shutdowns,1);assert.ok(events.some(event=>event.event==='runtime_security_test_sdk_ready'))});

test('Security Profile SDK init failure is bounded at sdk stage and cleans up before lease reuse',async t=>{const events=[],paths=[],runtime={init:async options=>{paths.push(options.logFile);throw Error(`EACCES ${options.logFile}`)},shutdown:async()=>{},getHandler:()=>null,getWebSocketClient:()=>null},f=await fixtureWith({logger:event=>events.push(event),adrianRuntime:runtime,adrianProbe:async()=>({ok:true,stage:'policy',safeCode:'ready',policyMode:'block',elapsedMs:1})});t.after(()=>f.runtime.close());for(const id of ['sdk-init-a','sdk-init-b']){const body=await securityTestBody(id),response=await fetch(f.base+SECURITY_TEST_PATH,{method:'POST',headers:headers('POST',SECURITY_TEST_PATH,body,`${id}-nonce`),body}),text=await response.text(),wire=JSON.parse(text);assert.equal(response.status,503);assert.equal(wire.error.code,'adrian_sdk_readiness_failed');assert.equal(wire.error.diagnostic.stage,'sdk');assert.doesNotMatch(text,/EACCES|adt-adrian|events\.jsonl/)}for(const path of paths)await assert.rejects(access(path));assert.equal(paths.length,2);assert.ok(events.some(event=>event.event==='runtime_security_test_failed'&&event.stage==='sdk'&&event.safeCode==='adrian_sdk_readiness_failed'));assert.ok(events.some(event=>event.event==='runtime_security_test_local_initialization_failed'&&event.reason==='sdk_init_failed'));assert.doesNotMatch(JSON.stringify(events),/EACCES|events\.jsonl|adrian-secret/)});
test('durable security HTTP path reconstructs model context and exact verdict without executing model or tool',async t=>{for(const outcome of ['allow','deny','unavailable'])await t.test(outcome,async()=>{let sideEffects=0;const lifecycle=securityLifecycle(outcome),f=await fixtureWith({adrianRuntime:lifecycle.runtime,providerHttp:{fetcher:async()=>{sideEffects++;throw Error('must not execute')}},mcpFetcher:async()=>{sideEffects++;throw Error('must not execute')}});t.after(()=>f.runtime.close());const response=await postSecurity(f),wire=await response.json();assert.equal(lifecycle.state.inits,1);assert.equal(lifecycle.state.shutdowns,1);assert.equal(sideEffects,0);assert.equal(lifecycle.state.events.find(x=>x[0]==='model-end')[2].toolCalls[0].id,'provider-call-secure');assert.ok(lifecycle.state.events.some(x=>x[0]==='verdict'&&x[1]==='provider-call-secure'));if(outcome==='allow'){assert.equal(response.status,200);assert.equal(wire.result.outcome,'allow')}else assert.equal(wire.error.category,outcome==='deny'?'security_denied':'security_unavailable');assert.doesNotMatch(JSON.stringify(wire),/adrian-secret|wrappedKey|ciphertext/)})});

test('durable security removes its temporary log and releases the lease on allow and deny',async t=>{for(const outcome of ['allow','deny'])await t.test(outcome,async()=>{const order=[],lifecycle=securityLifecycle(outcome,{shutdown:async()=>order.push('shutdown')}),f=await fixtureWith({adrianRuntime:lifecycle.runtime});t.after(()=>f.runtime.close());for(let n=0;n<2;n++){const response=await postSecurity(f);assert.equal(response.status,outcome==='allow'?200:422);assert.equal(isAbsolute(lifecycle.state.init.logFile),true);await assert.rejects(access(lifecycle.state.init.logFile))}assert.equal(lifecycle.state.shutdowns,2);assert.deepEqual(order,['shutdown','shutdown'])})});

test('durable security readiness failure fails closed before model or tool execution',async t=>{for(const readiness of [false,()=>{throw Error('disconnect')}])await t.test(typeof readiness,async()=>{const lifecycle=securityLifecycle('allow',{readiness}),f=await fixtureWith({adrianRuntime:lifecycle.runtime});t.after(()=>f.runtime.close());const response=await postSecurity(f),wire=await response.json();assert.equal(wire.error.category,'security_unavailable');assert.equal(lifecycle.state.shutdowns,1)})});

test('concurrent durable security requests fail closed without queueing and release the lease',async t=>{let releaseReady;const hold=new Promise(resolve=>releaseReady=resolve),lifecycle=securityLifecycle('allow',{readiness:async()=>{await hold;return true}}),f=await fixtureWith({adrianRuntime:lifecycle.runtime});t.after(()=>f.runtime.close());const first=postSecurity(f);for(let n=0;lifecycle.state.inits<1&&n<1000;n++)await new Promise(resolve=>setTimeout(resolve,1));assert.equal(lifecycle.state.inits,1);const second=await postSecurity(f);assert.equal((await second.json()).error.category,'security_unavailable');assert.equal(lifecycle.state.inits,1);releaseReady();assert.equal((await first).status,200);assert.equal((await postSecurity(f)).status,200);assert.equal(lifecycle.state.inits,2)});

test('durable security lease releases after initialization and shutdown failures',async t=>{for(const failure of ['init','shutdown'])await t.test(failure,async()=>{const lifecycle=securityLifecycle('allow',{shutdown:async()=>{if(failure==='shutdown')throw Error('private shutdown')}});if(failure==='init')lifecycle.runtime.init=async()=>{lifecycle.state.inits++;throw Error('private init')};const f=await fixtureWith({adrianRuntime:lifecycle.runtime});t.after(()=>f.runtime.close());for(let n=0;n<2;n++){const response=await postSecurity(f),wire=await response.json();assert.equal(response.status,failure==='init'?422:200);if(failure==='init')assert.equal(wire.error.category,'security_unavailable');assert.doesNotMatch(JSON.stringify(wire),/private init|private shutdown/)}assert.equal(lifecycle.state.inits,2);assert.equal(lifecycle.state.shutdowns,2)})});

test('legacy tool execution envelope is retired before any provider or tool dispatch',async t=>{let starts=0;const f=await fixtureWith({factories:{runner:()=>({run:async()=>{starts++;return{finalOutput:'forbidden'}}})}});t.after(()=>f.runtime.close());const body=JSON.stringify({...request,tools:['artifact_search'],toolGateway:{url:'https://adt.example/tool',authority:'authority'},credential:await wrap()}),response=await fetch(f.base+EXECUTE_PATH,{method:'POST',headers:headers('POST',EXECUTE_PATH,body,'legacy-retired-nonce'),body});assert.equal(response.status,409);assert.equal(starts,0)});

test('raw Security Profile probing does not hold the SDK lease, while its SDK phase remains exclusive',async t=>{let releaseProbe,releaseSdk;const probeHold=new Promise(resolve=>releaseProbe=resolve),sdkHold=new Promise(resolve=>releaseSdk=resolve),lifecycle=securityLifecycle('allow',{readiness:async()=>{if(lifecycle.state.inits>=2)await sdkHold;return true}}),f=await fixtureWith({adrianRuntime:lifecycle.runtime,adrianProbe:async()=>{await probeHold;return{ok:true,stage:'policy',safeCode:'ready',policyMode:'block',elapsedMs:1}},factories:{provider:()=>({getModel:async()=>new ScriptedModel([[assistantMessage('done')]])})}});t.after(()=>f.runtime.close());const testBody=await securityTestBody('probe-concurrency'),testRequest=fetch(f.base+SECURITY_TEST_PATH,{method:'POST',headers:headers('POST',SECURITY_TEST_PATH,testBody,'probe-concurrency-nonce'),body:testBody});await new Promise(resolve=>setTimeout(resolve,10));const first={...request,requestId:'during-raw',idempotencyKey:'run:during-raw:1:1'},firstBody=await securedBody(first),duringRaw=await fetch(f.base+AGENT_SECURITY_PATH,{method:'POST',headers:headers('POST',AGENT_SECURITY_PATH,firstBody,'during-raw-nonce'),body:firstBody});assert.equal(duringRaw.status,200);releaseProbe();while(lifecycle.state.inits<2)await new Promise(resolve=>setTimeout(resolve,1));const second={...request,requestId:'during-sdk',idempotencyKey:'run:during-sdk:1:1'},secondBody=await securedBody(second),duringSdk=await fetch(f.base+AGENT_SECURITY_PATH,{method:'POST',headers:headers('POST',AGENT_SECURITY_PATH,secondBody,'during-sdk-nonce'),body:secondBody}),wire=await duringSdk.json();assert.equal(wire.error.category,'security_unavailable');releaseSdk();assert.equal((await testRequest).status,200)});

test('Security Profile SDK failure elapsed time covers both commissioning stages',async t=>{const runtime={init:async()=>{},shutdown:async()=>{},getHandler:()=>({}),getWebSocketClient:()=>({waitForPolicyReady:async()=>{await new Promise(resolve=>setTimeout(resolve,30));return false},loginAcked:()=>false,policyActive:()=>false,blockTimeout:()=>0})},f=await fixtureWith({adrianRuntime:runtime,adrianProbe:async()=>({ok:true,stage:'policy',safeCode:'ready',policyMode:'block',elapsedMs:1})});t.after(()=>f.runtime.close());const body=await securityTestBody('elapsed-sdk'),response=await fetch(f.base+SECURITY_TEST_PATH,{method:'POST',headers:headers('POST',SECURITY_TEST_PATH,body,'elapsed-sdk-nonce'),body}),wire=await response.json();assert.equal(wire.error.code,'adrian_sdk_readiness_failed');assert.ok(wire.error.diagnostic.elapsedMs>=25);assert.notEqual(wire.error.diagnostic.elapsedMs,1)});

test('Alert and HITL SDK modes never enter secured provider execution',async t=>{for(const [mode,blockTimeout] of [['alert',()=>0],['hitl',()=>null]])await t.test(mode,async()=>{let providers=0;const lifecycle=securityLifecycle('allow');lifecycle.runtime.getWebSocketClient().blockTimeout=blockTimeout;const f=await fixtureWith({adrianRuntime:lifecycle.runtime,factories:{provider:()=>{providers++;return{getModel:async()=>new ScriptedModel([[assistantMessage('must not run')]])}}}});t.after(()=>f.runtime.close());const body=await securedBody({...request,requestId:`mode-${mode}`,idempotencyKey:`run:mode-${mode}:1:1`}),response=await fetch(f.base+AGENT_SECURITY_PATH,{method:'POST',headers:headers('POST',AGENT_SECURITY_PATH,body,`mode-${mode}-nonce-value`),body}),wire=await response.json();assert.equal(wire.error.category,'security_unavailable');assert.notEqual(wire.result?.outcome,'allow');assert.equal(providers,0)})});

test('commissioning cleanup failures expose neither credentials nor raw upstream material',async t=>{const events=[],f=await fixtureWith({logger:event=>events.push(event),adrianProbe:async()=>({ok:false,stage:'upgrade',safeCode:'adrian_ws_upgrade_rejected',httpStatus:503,elapsedMs:1})});t.after(()=>f.runtime.close());const body=await securityTestBody('secret-safety-cleanup'),response=await fetch(f.base+SECURITY_TEST_PATH,{method:'POST',headers:headers('POST',SECURITY_TEST_PATH,body,'secret-safety-nonce'),body}),text=await response.text(),combined=text+JSON.stringify(events);assert.equal(response.status,503);assert.doesNotMatch(combined,/adrian-secret|Authorization|wrappedKey|ciphertext|raw payload|private close reason|private exception/)});

test('Runtime management preserves known operation codes and keeps internal failures generic', async t => {
  const vault = { operation: 'vault', repositoryId: 1, method: 'hasCredential', arguments: ['private-credential-reference'] };
  const models = { operation: 'provider', repositoryId: 1, request: {
    action: 'models', connectionType: 'openai-responses', credentials: { source: 'input' },
  } };
  const run = { repositoryId: 1, runId: crypto.randomUUID() };
  const tools = { operation: 'runs.tools', ...run, actor: 'reviewer' };
  const publish = { operation: 'runs.publish', ...run, stepId: 'agent', title: 'Review', body: 'private workflow input', draft: true };
  const release = { operation: 'runner.release' };
  const cases = [
    [vault, 'vault_secret_id_invalid', 400],
    [models, 'provider_configuration_invalid', 422],
    [models, 'ollama_configuration_invalid', 422],
    [tools, 'definition_repository_unavailable', 503],
    [publish, 'invalid_managed_continuation', 409],
    [publish, 'conversation_unavailable', 409],
    [publish, 'github_pull_request_permission_denied', 502],
    [publish, 'github_pull_request_not_found', 404],
    [publish, 'github_pull_request_conflict', 409],
    [publish, 'github_pull_request_rate_limited', 429],
    [publish, 'github_pull_request_temporarily_unavailable', 503],
    [publish, 'github_pull_request_malformed_response', 502],
    [release, 'configuration_missing', 503],
    [release, 'runner_unavailable', 503],
    [release, 'access_denied', 502],
    [release, 'runner_unauthorized', 502],
    [release, 'runner_update_required', 409],
    [release, 'invalid_response', 502],
    [publish, 'runner_unauthorized', 502],
    [publish, 'access_denied', 502],
    [publish, 'operation_unavailable', 409],
    [publish, 'request_too_large', 413],
    [publish, 'not_found', 404],
    [publish, 'managed_environment_unavailable', 409],
    [publish, 'managed_task_not_found', 404],
    [publish, 'managed_repository_identity_mismatch', 409],
    [publish, 'repository_state_invalid', 409],
    [publish, 'workspace_outside_root', 400],
    [publish, 'repository_operation_failed', 409],
    [publish, 'repository_operation_timeout', 503],
    [publish, 'repository_manager_unavailable', 503],
    [publish, 'repository_manager_invalid_response', 502],
    [publish, 'repository_publish_result_unknown', 503],
    [tools, 'permission_denied', 403],
    [tools, 'run_not_found', 404],
    [publish, 'vault_decryption_failed', 503],
  ];
  let failure;
  const logs = [];
  const f = await fixtureWith({
    control: async () => { throw new Error(failure); },
    recordManagementNonce: async () => true,
    logger: event => logs.push(event),
  });
  t.after(() => f.runtime.close());
  async function check(command, expected, status, classification) {
    const body = JSON.stringify(command);
    const nonce = crypto.randomUUID();
    const signed = headers('POST', RUNTIME_CONTROL_PATH, body, nonce);
    const response = await fetch(f.base + RUNTIME_CONTROL_PATH, { method: 'POST', headers: signed, body });
    assert.equal(response.status, status, failure);
    const wire = await response.json();
    assert.equal(wire.code, expected, failure);
    assert.equal(wire.ok, false);
    assert.equal(wire.management.stage, 'dispatch');
    assert.equal(wire.management.result, classification);
    assert.equal(wire.management.dispatched, true);
    assert.equal(wire.management.requestId, sha256(nonce).slice(0, 32));
    assert.doesNotMatch(JSON.stringify(wire), /private-credential-reference|private workflow input|SELECT|internal_provider_marker/);
  }
  for (const [command, code, status] of cases) {
    failure = code;
    await check(command, code, status, 'operation_rejected');
  }
  for (failure of ['internal_provider_marker', 'SELECT private data with credential',
    'conversation_source_conflict', 'provider_task_conflict', 'diagnostic_mutation_conflict', 'agent_activation_conflict', 'agent_tool_budget_exceeded']) {
    await check(publish, 'runtime_unavailable', 503, 'management_unavailable');
  }
  assert.doesNotMatch(JSON.stringify(logs), /private-credential-reference|private workflow input|SELECT|internal_provider_marker/);
});

test('Runtime key reads distinguish unavailable storage from invalid protected key data', async () => {
  const { mkdtemp, rm, symlink, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { loadRuntimeRootKey, loadRuntimeWrappingPrivateKey } = await import('../dist/runtime-key.js');
  const directory = await mkdtemp(join(tmpdir(), 'adt-runtime-key-observation-'));
  const key = join(directory, 'root.key');
  try {
    await assert.rejects(loadRuntimeRootKey(key, false), { code: 'root_key_missing' });
    await assert.rejects(loadRuntimeRootKey(join(directory, 'x'.repeat(300)), false), { code: 'root_key_storage_unavailable' });
    await writeFile(join(directory, 'invalid'), 'synthetic-private-key-data', { mode: 0o600 });
    await symlink(join(directory, 'invalid'), key);
    await assert.rejects(loadRuntimeRootKey(key, false), { code: 'root_key_invalid' });
    await writeFile(join(directory, 'wrapping.pem'), 'synthetic-private-key-data', { mode: 0o600 });
    await assert.rejects(loadRuntimeWrappingPrivateKey(key), error => {
      assert.equal(error.message, 'private_key_invalid');
      assert.doesNotMatch(String(error.stack), /synthetic-private-key-data/);
      return true;
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
