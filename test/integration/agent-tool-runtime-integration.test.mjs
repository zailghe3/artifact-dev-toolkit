import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {fixture} from '../helpers/agent-tool-fixture.mjs';
import {createRuntimeServer} from '../../adt-runtime/dist/server.js';
import {RemoteOpenAIAgentsRuntime} from '../../lib/adt-runtime-client.ts';
import {AgentJournal} from '../../lib/agent-journal.ts';
const keys=generateKeyPairSync('rsa',{modulusLength:2048,publicKeyEncoding:{type:'spki',format:'pem'},privateKeyEncoding:{type:'pkcs8',format:'pem'}}),auth='integration-secret-'.repeat(4),modelSecret='model-only-credential',toolSecret='mcp-only-credential';
for(const provider of ['openai-agents','anthropic-messages','ollama-chat'])test(`${provider}: authenticated Runtime replacement resumes D1 approval, rechecks Adrian, and executes MCP once`,async t=>{
 const f=await fixture(t),wireRequests=[],sessions=[],seenCalls=[];let modelTurns=0,externalCalls=0,remote,runtime;
 const start=async()=>{
  const verdict={eventId:'e',sessionId:'s',madCode:'',policy:{mode:3,policyM0:false,policyM2:false,policyM3:false,policyM4:false},hitl:null};
  const handler={handleChatModelStart:async()=>{},handleLLMEnd:async data=>{seenCalls.push(data.toolCalls[0].id)},handleToolStart:async()=>{},handleToolError:async()=>{}};
  runtime=await createRuntimeServer({host:'127.0.0.1',port:0,authSecret:auth,privateKeyPem:keys.privateKey,revision:'integration',logger:()=>{},ollamaAllowedBaseUrls:'http://ollama:11434',mcpResolver:async()=>[{address:'8.8.8.8',family:4}],adrianRuntime:{init:async settings=>sessions.push(settings.sessionId),shutdown:async()=>{},getHandler:()=>handler,getWebSocketClient:()=>({waitForPolicyReady:async()=>true,loginAcked:()=>true,policyActive:()=>true,blockTimeout:()=>0.25,waitForToolCallVerdict:async()=>verdict})},providerHttp:{fetcher:async(url,init)=>{
   assert.doesNotMatch(JSON.stringify(init),/mcp-only-credential/);const input=JSON.parse(init.body);if(String(url).endsWith('/api/show'))return Response.json({capabilities:['tools']});const first=++modelTurns===1;
   if(!first)assert.match(JSON.stringify(input),/tool|tool_result/);
   if(provider==='openai-agents')return Response.json({id:`chat-${modelTurns}`,object:'chat.completion',created:1,model:'gpt-4.1',choices:[{index:0,finish_reason:first?'tool_calls':'stop',message:first?{role:'assistant',content:null,tool_calls:[{id:'original-call',type:'function',function:{name:'change',arguments:'{"repo":"safe"}'}}]}:{role:'assistant',content:'finished'}}]});
   if(provider==='anthropic-messages')return Response.json({type:'message',stop_reason:first?'tool_use':'end_turn',content:first?[{type:'tool_use',id:'original-call',name:'change',input:{repo:'safe'}}]:[{type:'text',text:'finished'}]});
   return Response.json({done:true,message:{role:'assistant',content:first?'':'finished',...(first?{tool_calls:[{function:{name:'change',arguments:{repo:'safe'}}}]}:{})}})
  }},mcpFetcher:async(_url,init)=>{assert.equal(new Headers(init.headers).get('authorization'),`Bearer ${toolSecret}`);const message=JSON.parse(init.body);if(message.method==='initialize')return Response.json({jsonrpc:'2.0',id:message.id,result:{protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'test',version:'1'}}});if(message.method==='notifications/initialized')return new Response(null,{status:202});assert.equal(message.method,'tools/call');externalCalls++;assert.deepEqual(message.params.arguments,{repo:'safe'});return Response.json({jsonrpc:'2.0',id:message.id,result:{content:[{type:'text',text:'verified result'}]}})}});
  await runtime.listen();const baseUrl=`http://127.0.0.1:${runtime.server.address().port}`;remote=new RemoteOpenAIAgentsRuntime({baseUrl,authSecret:auth,wrappingPublicKey:keys.publicKey},async(url,init)=>{if(init.body){wireRequests.push(JSON.parse(init.body));assert.doesNotMatch(init.body,/mcp-only-credential|model-only-credential/)}return fetch(url,init)});
 };
 await start();t.after(()=>runtime.close());f.advance(Date.now()-f.journal.now());
 Object.assign(f.options,{provider,model:provider==='openai-agents'?'gpt-4.1':provider==='anthropic-messages'?'claude-sonnet-4-5':'qwen3',...(provider==='ollama-chat'?{configuration:{baseUrl:'http://ollama:11434',authMode:'none'}}:{}),progress:request=>remote.agentOperation('/v1/agents/progress',{request},provider==='ollama-chat'?undefined:modelSecret),security:(conversation,call,id)=>remote.agentOperation('/v1/agents/security',{profile:{profileId:'security',endpointUrl:'wss://security.example',decisionTimeoutMs:250},context:{id,model:f.options.model,instructions:'prompt',conversation,call}},'adrian-only-credential'),execute:(_tool,call,admissionId)=>remote.agentOperation('/v1/agents/tool',{admissionId,executionDeadlineAt:call.execution_deadline_at,invocationId:call.id,fingerprint:call.fingerprint,server:{url:'https://tools.example/mcp',transport:'streamable-http'},tool:{name:'change',inputSchema:f.tool.schema},arguments:JSON.parse(call.arguments_json)},toolSecret)});
 await f.step();await f.step();assert.equal(externalCalls,0);assert.equal((await f.journal.get(f.options.id)).state,'waiting');await runtime.close();f.options.journal=new AgentJournal(f.db,f.journal.now,f.environment);await f.decide('approved');await start();await f.step();assert.equal(externalCalls,1);await f.step();await f.step();assert.equal((await f.step()).outputText,'finished');assert.equal(modelTurns,2);assert.equal(externalCalls,1);assert.equal(sessions.length,2);assert.notEqual(sessions[0],sessions[1]);assert.equal(seenCalls[0],seenCalls[1]);const modelRequests=wireRequests.filter(w=>w.request);assert.equal(modelRequests.length,2);for(const request of modelRequests)assert.equal('server' in request,false);
 const saved=(await f.journal.calls(f.options.id))[0];await assert.rejects(remote.agentOperation('/v1/agents/tool',{admissionId:saved.admission_id,executionDeadlineAt:Date.now()-1,invocationId:saved.id,fingerprint:saved.fingerprint,server:{url:'https://tools.example/mcp',transport:'streamable-http'},tool:{name:'change',inputSchema:f.tool.schema},arguments:JSON.parse(saved.arguments_json)},toolSecret),error=>error.ambiguous===false);assert.equal(externalCalls,1);
});

for (const decision of ["approved", "rejected"]) test(`Codex external proposal uses the durable exact-call journal and returns ${decision}`, async t => {
 const f = await fixture(t);
 f.options.provider = "codex-runner";
 f.options.progress = () => { throw new Error("A Codex turn must never be recreated by the native provider path"); };
 f.options.externalProposal = { id: "job-thread-turn-call", name: "change", arguments: { repo: "safe" } };
 f.options.codexInvocation = { jobId: "fixture-job", threadId: "fixture-thread", turnId: "fixture-turn", callId: "fixture-call" };
 assert.equal((await f.step()).state,"pending");
 assert.equal((await f.step()).waiting,true);
 const {call,approval} = await f.approval();
 assert.equal(call.provider_call_id,"job-thread-turn-call");
 const evidence = await f.db.prepare("SELECT evidence_json FROM agent_execution_events WHERE invocation_id=? AND kind='proposed_call'")
  .bind(call.id).first();
 assert.deepEqual(JSON.parse(evidence.evidence_json).codex,f.options.codexInvocation);
 assert.equal(approval.status,"pending");
 assert.equal(f.executions,0);
 await f.decide(decision);
 f.options.journal = new AgentJournal(f.db,f.journal.now,f.environment);
 await f.step();
 const result = await f.step();
 assert.equal(result.state,"tool_result");
 assert.equal(result.success,decision==="approved");
 assert.deepEqual(await f.step(),result);
 assert.equal(f.executions,decision==="approved"?1:0);
 const stored=JSON.parse(result.text);
 if(decision==="rejected")assert.equal(stored.code,"human_rejected");
});
