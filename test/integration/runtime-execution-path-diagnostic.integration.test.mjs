import test from 'node:test';import assert from 'node:assert/strict';import {createServer} from 'node:http';import {generateKeyPairSync} from 'node:crypto';
import {createRuntimeServer} from '../../adt-runtime/dist/server.js';import {RemoteOpenAIAgentsRuntime} from '../../lib/adt-runtime-client.ts';
import {postgresOperationFailure} from '../../adt-runtime/src/provider-execution.ts';
import {issueRuntimeDiagnosticAuthority} from '../../lib/langgraph-checkpoints.ts';
import {runtimeExecutionPathGateway} from '../../lib/runtime-execution-path-gateway.ts';
const auth='integration-runtime-auth-secret-000000000000';
const privateKey=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}}).privateKey;
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address())));

test('authenticated callback failure retains its PostgreSQL cause through the negotiated Runtime diagnostic', async t => {
 const secret='diagnostic-signing-secret-long-enough', privateDetail='private SQL and credentials';
 const authority=await issueRuntimeDiagnosticAuthority('checkpoint',secret);
 const db={prepare:()=>({first:async()=>{throw Object.assign(Error(privateDetail),{code:'postgres_timeout',[postgresOperationFailure]:true})}})};
 const callback=createServer(async(req,res)=>{
  let body='';
  for await(const chunk of req)body+=chunk;
  const request=new Request('http://localhost/checkpoint',{headers:{authorization:req.headers.authorization}});
  const response=await runtimeExecutionPathGateway(request,JSON.parse(body),'checkpoint',secret,db);
  res.writeHead(response.status,{'content-type':'application/json'});
  res.end(await response.text());
 });
 const {port}=await listen(callback);
 t.after(()=>new Promise(resolve=>callback.close(resolve)));
 const runtime=await createRuntimeServer({host:'127.0.0.1',port:0,authSecret:auth,privateKeyPem:privateKey,revision:'integration'});
 await runtime.listen();
 t.after(()=>runtime.close());
 const client=new RemoteOpenAIAgentsRuntime({baseUrl:`http://127.0.0.1:${runtime.server.address().port}`,authSecret:auth,
  diagnosticTargets:{checkpoint:`http://127.0.0.1:${port}/checkpoint`},diagnosticAuthority:async()=>authority});
 const result=await client.diagnoseExecutionPath();
 assert.equal(result.state,'available');
 assert.equal(result.results[0].failureCode,'backend_unavailable');
 assert.equal(result.results[0].cause,'postgres_timeout');
 assert.equal(result.results[0].backendAvailable,false);
 assert.equal(result.results[0].httpStatus,503);
 assert.ok(result.diagnostic.requestId);
 assert.ok(!JSON.stringify(result).includes(authority));
 assert.ok(!JSON.stringify(result).includes(privateDetail));
});
test('Worker client authenticates to the real Runtime endpoint and validates its callback result',async t=>{let providerEntered=false,callbackAuthority;const callback=createServer(async(req,res)=>{callbackAuthority=req.headers.authorization;let raw='';for await(const chunk of req)raw+=chunk;assert.deepEqual(JSON.parse(raw),{operation:'execution-path-diagnostic',target:'checkpoint'});res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({ok:true,authorityAccepted:true,backendAvailable:true}))}),callbackAddress=await listen(callback);t.after(()=>new Promise(resolve=>callback.close(resolve)));const runtime=await createRuntimeServer({host:'127.0.0.1',port:0,authSecret:auth,privateKeyPem:privateKey,revision:'integration',factories:{client:()=>{providerEntered=true;throw Error('must not enter provider')}}});await runtime.listen();t.after(()=>runtime.close());const runtimeAddress=runtime.server.address(),client=new RemoteOpenAIAgentsRuntime({baseUrl:`http://127.0.0.1:${runtimeAddress.port}`,authSecret:auth,diagnosticTargets:{checkpoint:`http://127.0.0.1:${callbackAddress.port}/actual-checkpoint`},diagnosticAuthority:async()=> 'integration-target-authority'}),result=await client.diagnoseExecutionPath();assert.equal(result.state,'available');assert.equal(result.results[0].backendAvailable,true);assert.equal(callbackAuthority,'Bearer integration-target-authority');assert.equal(providerEntered,false);assert.doesNotMatch(JSON.stringify(result),/integration-target-authority|authorization/i)});
