import {networkInterfaces} from 'node:os';
import test from 'node:test';
import { nativeFixture } from '../support/native-adt-fixture.mjs';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createServer as createHttpServer} from 'node:http';
import {generateKeyPairSync} from 'node:crypto';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {AgentRuntimeRegistry,createAgentRuntimeRegistry} from '../../lib/agent-runtime.ts';
import {D1LangGraphCheckpointStore,issueCheckpointAuthority,issueGraphNodeAuthority,parseCheckpointOperation,verifyGraphNodeAuthority} from '../../lib/langgraph-checkpoints.ts';
import {D1WorkflowRunStorage} from '../../lib/workflow-d1-storage.ts';
import {executeDurableGraphNodeTurn} from '../../lib/workflow-durable-driver.ts';
import {agentDefinitionSchema,compileWorkflowV2ExecutionPlan,composeVersionedWorkflowV2,validateAgentForConnection,workflowDefinitionV2Schema} from '../../lib/workflow-definitions.ts';
import {executeLangGraphWorkflow,waitForApprovalWake} from '../../lib/workflow-worker-runtime.ts';
import {D1WorkflowApprovalStore} from '../../lib/workflow-approvals.ts';
import {MAX_WORKFLOW_RUN_MS} from '../../lib/workflow-durable-driver.ts';
import {newLangGraphWorkflowRun} from '../../lib/workflow-storage.ts';
import {advanceGenericGraph} from '../../adt-runtime/dist/langgraph.js';
import {createRuntimeServer} from '../../adt-runtime/dist/server.js';
import {RemoteOpenAIAgentsRuntime} from '../../lib/adt-runtime-client.ts';

const secret='pass-c-integrated-authority-secret-000000000',connection={key:'deterministic-test',name:'Integrated test',adapter:'deterministic-test',enabled:true,capabilities:{asynchronous:false,cancellation:false}};
const agent=id=>agentDefinitionSchema.parse({schemaVersion:2,id:`agent-${id}`,name:id,description:'',status:'draft',prompt:{source:'custom',text:id},connectionKey:connection.key});
const edge=(source,target,sourcePort)=>({id:`${source}-${sourcePort??'out'}-${target}`,source,...(sourcePort?{sourcePort}:{}),target});
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(`http://127.0.0.1:${server.address().port}`)));

async function database(t){const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("ok")}}',d1Databases:{DB:crypto.randomUUID()}})),db=await mf.getD1Database('DB');t.after(()=>mf.dispose());for(const name of ['0003_create_workflow_runs.sql','0005_create_workflow_codex_environments.sql','0007_add_provider_transport_diagnostics.sql','0008_add_provider_transport_reason.sql','0010_add_workflow_run_repository_context.sql','0011_add_langgraph_workflow_runs.sql','0022_add_checkpoint_write_task_paths.sql','0012_add_graph_activation_identity.sql','0013_add_workflow_approvals.sql','0014_add_workflow_composition_snapshot.sql','0015_add_workflow_orchestration_diagnostics.sql','0017_add_managed_code_repository_contexts.sql','0018_add_workflow_conversation_lineage.sql','0020_add_workflow_run_mcp_snapshots.sql','0021_add_security_profile_authority.sql','0023_add_agent_tool_journal.sql','0026_add_journaled_agent_failure.sql','0024_add_advisor.sql']){const sql=await readFile(new URL(`../../test-fixtures/legacy-operational-migrations/${name}`,import.meta.url),'utf8');await db.batch(sql.split(';').map(value=>value.trim()).filter(Boolean).map(value=>db.prepare(value)))}return db}

async function harness(t,{definition,authoredDefinition=definition,compositionSnapshot,agents,initialInput,provider,connection:testConnection=connection,connections:testConnections=[testConnection],runtimeRegistry,resolveConnection}){
 const db=await database(t),storage=new D1WorkflowRunStorage(db),plan=compileWorkflowV2ExecutionPlan(definition,agents),run=newLangGraphWorkflowRun({id:crypto.randomUUID(),workflow:authoredDefinition,compositionSnapshot,executionPlan:plan,revision:'immutable-sha',agents,connections:testConnections,initialInput});await storage.createRun(run);
 const checkpoints=new D1LangGraphCheckpointStore(db),runtimes=runtimeRegistry??new AgentRuntimeRegistry([{kind:'deterministic-test',start:provider.start,check:provider.check??(async()=>{throw Error('unused')}),cancel:async()=> 'unsupported'}]),scopes=[],checkpointRequestBytes=[],sleeps=[];
 const checkpointAuthority=()=>issueCheckpointAuthority(run.id,secret),nodeAuthority=async scope=>{const authority=await issueGraphNodeAuthority(scope,secret);scopes.push({...scope,authority});return authority};
 async function fetcher(url,init){const raw=String(init.body),body=JSON.parse(raw);if(String(url).includes('checkpoints')){checkpointRequestBytes.push(Buffer.byteLength(raw));try{return Response.json({ok:true,result:await checkpoints.execute(run.id,parseCheckpointOperation(body))})}catch(error){return Response.json({ok:false,error:error.message},{status:422})}}const authority=String(init.headers.authorization??'').replace(/^Bearer /,'');const scope={runId:body.runId,nodeId:body.nodeId,activationId:body.activationId,workflowGeneration:body.workflowGeneration,iteration:body.iteration,attempt:body.attempt};if(!await verifyGraphNodeAuthority(authority,scope,secret))return Response.json({state:'failed',safeMessage:'invalid'},{status:401});const result=await executeDurableGraphNodeTurn({runId:run.id,nodeId:body.nodeId,activationId:body.activationId,inputText:body.inputText,storage,runtimes,resolveConnection:resolveConnection??(async()=>({...testConnection,credential:'secret'}))});return Response.json(result,{status:result.state==='failed'?422:200})}
 const stepConfigs=[];let runtimeConstructions=0,runtimeInterceptor;const remote={advanceLangGraph:request=>{runtimeConstructions++;const advance=()=>advanceGenericGraph({protocolVersion:'adt-runtime-v1',capability:'langgraph:graph',requestId:`pass-c-${runtimeConstructions}`,...request},fetcher);return runtimeInterceptor?runtimeInterceptor(request,advance):advance()}},step={do:async(_name,...args)=>{if(args.length>1)stepConfigs.push(args[0]);return args.at(-1)()},sleep:async(name)=>{sleeps.push(name)}};
 const clock={value:Date.parse(run.createdAt)},approvals=new D1WorkflowApprovalStore(db,()=>new Date(clock.value).toISOString());return{run,plan,storage,checkpoints,approvals,clock,scopes,sleeps,checkpointRequestBytes,stepConfigs,get runtimeConstructions(){return runtimeConstructions},setRuntimeInterceptor:value=>{runtimeInterceptor=value},executeWithApproval:(approval)=>executeLangGraphWorkflow({runId:run.id,storage,remote,step,checkpointUrl:'https://adt.example/checkpoints',nodeUrl:'https://adt.example/nodes',checkpointAuthority,nodeAuthority,now:()=>clock.value,suspendedMs:()=>approvals.suspendedMs(run.id),...(approval?{approval}: {})}),execute:(waitForEvent)=>executeLangGraphWorkflow({runId:run.id,storage,remote,step,checkpointUrl:'https://adt.example/checkpoints',nodeUrl:'https://adt.example/nodes',checkpointAuthority,nodeAuthority,now:()=>clock.value,suspendedMs:()=>approvals.suspendedMs(run.id),...(waitForEvent?{approval:{wait:(result,generation)=>waitForApprovalWake({runId:run.id,generation,result,storage,approvals,waitForEvent})}}:{})}),fetcher};
}

test('control plane preserves a real Runtime checkpoint failure across a serialized durable step',async t=>{const db=await database(t),storage=new D1WorkflowRunStorage(db),one=agent('checkpoint'),definition=workflowDefinitionV2Schema.parse({schemaVersion:2,id:'runtime-checkpoint-failure',name:'Runtime checkpoint failure',description:'',status:'draft',nodes:[{id:'checkpoint',blockType:'agent',blockVersion:1,config:{agentId:one.id}}],edges:[],limits:{maxStepExecutions:1}}),run=newLangGraphWorkflowRun({id:crypto.randomUUID(),workflow:definition,executionPlan:compileWorkflowV2ExecutionPlan(definition,[one]),revision:'immutable-sha',agents:[one],connections:[connection],initialInput:'private input'});await storage.createRun(run);const gateway=createHttpServer((_req,res)=>{res.writeHead(503,{'content-type':'application/json'});res.end(JSON.stringify({raw:'private callback body'}))}),checkpointUrl=await listen(gateway);t.after(()=>new Promise(resolve=>gateway.close(resolve)));const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}}),authSecret='runtime-integration-auth-secret-0000000000000000',runtime=await createRuntimeServer({host:'127.0.0.1',port:0,authSecret,privateKeyPem:privateKey,revision:'integration-revision',logger:()=>{}});await runtime.listen();t.after(()=>runtime.close());const baseUrl=`http://127.0.0.1:${runtime.server.address().port}`,fetchCalls=[],factoryContexts=[];let inStep=false;const remoteFactory=()=>{factoryContexts.push(inStep);return new RemoteOpenAIAgentsRuntime({baseUrl,authSecret,wrappingPublicKey:publicKey},async(...args)=>{fetchCalls.push(String(args[0]));return fetch(...args)})},step={do:async(_name,...args)=>{inStep=true;try{return JSON.parse(JSON.stringify(await args.at(-1)()))}finally{inStep=false}},sleep:async()=>{}};const result=await executeLangGraphWorkflow({runId:run.id,storage,remoteFactory,step,checkpointUrl,nodeUrl:'http://127.0.0.1:1/nodes',checkpointAuthority:async()=> 'c'.repeat(32),nodeAuthority:async()=> 'n'.repeat(32)}),detail=await storage.getRun(run.id),diagnostic=detail.run.orchestrationDiagnostics;assert.equal(result.status,'failed');assert.equal(detail.attempts.length,0);assert.equal(diagnostic.stage,'checkpoint_gateway');assert.equal(diagnostic.orchestrationCode,'checkpoint_backend_unavailable');assert.equal(diagnostic.runtimeCode,'execution_failed');assert.equal(diagnostic.runtimeTransport.outcome,'response_received');assert.equal(diagnostic.runtimeTransport.httpStatus,503);assert.equal(diagnostic.gatewayTransport.outcome,'response_received');assert.equal(diagnostic.gatewayTransport.httpStatus,503);assert.equal(factoryContexts.length,8);assert.equal(factoryContexts.every(Boolean),true);assert.equal(fetchCalls.filter(url=>url.endsWith('/v1/readiness')).length,1);assert.equal(fetchCalls.filter(url=>url.endsWith('/v1/executions/langgraph-linear')).length,7);assert.doesNotMatch(JSON.stringify(diagnostic),/private callback body|private input/)});

const conditionDefinition=()=>workflowDefinitionV2Schema.parse({schemaVersion:2,id:'integrated-condition',name:'Integrated Condition',description:'',status:'draft',nodes:[{id:'entry',blockType:'agent',blockVersion:1,config:{agentId:'agent-entry'}},{id:'condition',blockType:'condition',blockVersion:1,config:{operator:'contains',value:'approved',caseSensitive:false}},{id:'true-agent',blockType:'agent',blockVersion:1,config:{agentId:'agent-true'}},{id:'false-agent',blockType:'agent',blockVersion:1,config:{agentId:'agent-false'}},{id:'finish',blockType:'agent',blockVersion:1,config:{agentId:'agent-finish'}}],edges:[edge('entry','condition'),edge('condition','true-agent','true'),edge('condition','false-agent','false'),edge('true-agent','finish'),edge('false-agent','finish')],limits:{maxStepExecutions:8}});

test('combined production boundary executes only the immutable selected Condition route and resumes checkpoints',async t=>{for(const [label,entryOutput,selected,unselected] of [['true','exact APPROVED text\n','true-agent','false-agent'],['false','exact revision text\n','false-agent','true-agent']])await t.test(label,async t=>{const definition=conditionDefinition(),agents=['entry','true','false','finish'].map(agent),starts=[],inputs=new Map(),fixture=await harness(t,{definition,agents,initialInput:'run input',provider:{start:async call=>{starts.push(call.stepId);inputs.set(call.stepId,call.inputText);return{state:'completed',outputText:call.stepId==='entry'?entryOutput:call.inputText}}}});definition.nodes.find(node=>node.id==='condition').config.value=label==='true'?'never-match':'revision';const result=await fixture.execute(),detail=await fixture.storage.getRun(fixture.run.id);assert.equal(result.status,'succeeded');assert.deepEqual(starts,['entry',selected,'finish']);assert.equal(inputs.get(selected),entryOutput);assert.equal(starts.includes(unselected),false);assert.equal(detail.attempts.some(value=>value.stepId===unselected),false);assert.equal(detail.attempts.some(value=>value.stepId==='condition'),false);assert.ok(fixture.runtimeConstructions>3);assert.equal(detail.attempts.every(value=>value.attempt===1),true)})});

const loopDefinition=maxStepExecutions=>workflowDefinitionV2Schema.parse({schemaVersion:2,id:'integrated-loop',name:'Integrated loop',description:'',status:'draft',nodes:[{id:'draft',blockType:'agent',blockVersion:1,config:{agentId:'agent-draft'}},{id:'review',blockType:'agent',blockVersion:1,config:{agentId:'agent-review'}},{id:'condition',blockType:'condition',blockVersion:1,config:{operator:'contains',value:'approved',caseSensitive:false}},{id:'finish',blockType:'agent',blockVersion:1,config:{agentId:'agent-finish'}}],edges:[edge('draft','review'),edge('review','condition'),edge('condition','finish','true'),edge('condition','draft','false')],limits:{maxStepExecutions}});

test('combined production boundary preserves loop visits, provider retries, and exact activation authority',async t=>{const starts=[],fixture=await harness(t,{definition:loopDefinition(12),agents:['draft','review','finish'].map(agent),initialInput:'start',provider:{start:async call=>{starts.push([call.stepId,call.iteration,call.attempt]);if(call.stepId==='review'&&call.iteration===1&&call.attempt===1)throw Object.assign(Error('temporary'),{category:'provider_unavailable',safeMessage:'Temporary.',retryable:true});if(call.stepId==='review')return{state:'completed',outputText:call.iteration===1?'revise':'approved'};return{state:'completed',outputText:call.stepId==='draft'?`draft-${call.iteration}`:call.inputText}}}}),result=await fixture.execute(),detail=await fixture.storage.getRun(fixture.run.id),drafts=detail.attempts.filter(value=>value.stepId==='draft'),reviews=detail.attempts.filter(value=>value.stepId==='review');assert.equal(result.status,'succeeded');assert.deepEqual(drafts.map(value=>[value.iteration,value.attempt]),[[1,1],[2,1]]);assert.notEqual(drafts[0].graphActivationId,drafts[1].graphActivationId);assert.deepEqual(reviews.map(value=>[value.iteration,value.attempt]),[[1,1],[1,2],[2,1]]);assert.equal(starts.filter(([node])=>node==='draft').length,2);assert.ok(fixture.runtimeConstructions>6);const early=fixture.scopes.find(value=>value.nodeId==='draft'&&value.iteration===1),later=fixture.scopes.find(value=>value.nodeId==='draft'&&value.iteration===2),response=await fixture.fetcher('https://adt.example/nodes',{headers:{authorization:`Bearer ${early.authority}`},body:JSON.stringify({...later,inputText:'draft-1'})});assert.equal(response.status,401);assert.equal((await fixture.storage.getRun(fixture.run.id)).attempts.filter(value=>value.stepId==='draft').length,2)});

test('combined production boundary enforces the semantic execution limit before further admission',async t=>{const starts=[],fixture=await harness(t,{definition:loopDefinition(3),agents:['draft','review','finish'].map(agent),initialInput:'start',provider:{start:async call=>{starts.push(call.stepId);return{state:'completed',outputText:call.stepId==='review'?'revise':call.inputText}}}}),result=await fixture.execute(),detail=await fixture.storage.getRun(fixture.run.id);assert.equal(result.status,'failed');assert.equal(detail.run.failureCode,'internal_error');assert.equal(detail.run.failureMessage,'The workflow execution limit was reached.');assert.deepEqual(starts,['draft','review']);assert.deepEqual(detail.attempts.map(value=>value.stepId),['draft','review']);assert.equal(fixture.scopes.length,2);assert.equal(fixture.sleeps.length,0)});

test('real checkpoint transport remains bounded across consecutive large parallel regions',async t=>{const largeA='a'.repeat(120_000),largeB='b'.repeat(120_000),nodes=['seed','one-a','one-b','bridge','two-a','two-b','finish'].map(id=>({id,blockType:'agent',blockVersion:1,config:{agentId:`agent-${id}`}})),definition=workflowDefinitionV2Schema.parse({schemaVersion:2,id:'integrated-parallel',name:'Integrated parallel',description:'',status:'draft',nodes:[...nodes.slice(0,3),{id:'join-one',blockType:'join',blockVersion:1,config:{}},nodes[3],...nodes.slice(4,6),{id:'join-two',blockType:'join',blockVersion:1,config:{}},nodes[6]],edges:[edge('seed','one-a'),edge('seed','one-b'),edge('one-a','join-one'),edge('one-b','join-one'),edge('join-one','bridge'),edge('bridge','two-a'),edge('bridge','two-b'),edge('two-a','join-two'),edge('two-b','join-two'),edge('join-two','finish')],limits:{maxStepExecutions:13}}),inputs=new Map(),fixture=await harness(t,{definition,agents:['seed','one-a','one-b','bridge','two-a','two-b','finish'].map(agent),initialInput:'start',provider:{start:async call=>{inputs.set(call.stepId,call.inputText);if(call.stepId==='seed')return{state:'completed',outputText:'seed'};if(call.stepId==='one-a')return{state:'completed',outputText:largeA};if(call.stepId==='one-b')return{state:'completed',outputText:largeB};if(call.stepId==='bridge')return{state:'completed',outputText:call.inputText};if(call.stepId==='two-a')return{state:'completed',outputText:`${largeA.slice(0,-1)}2`};if(call.stepId==='two-b')return{state:'completed',outputText:`${largeB.slice(0,-1)}2`};return{state:'completed',outputText:call.inputText}}}}),result=await fixture.execute(),expectedOne=JSON.stringify({inputs:[{sourceNodeId:'one-a',output:largeA},{sourceNodeId:'one-b',output:largeB}]}),expectedTwo=JSON.stringify({inputs:[{sourceNodeId:'two-a',output:`${largeA.slice(0,-1)}2`},{sourceNodeId:'two-b',output:`${largeB.slice(0,-1)}2`}]}),latest=await fixture.checkpoints.execute(fixture.run.id,{operation:'get',threadId:fixture.run.id,payload:{config:{configurable:{thread_id:fixture.run.id}}}});assert.equal(result.status,'succeeded');assert.equal(inputs.get('two-a'),expectedOne);assert.equal(inputs.get('two-b'),expectedOne);assert.equal(inputs.get('finish'),expectedTwo);assert.doesNotMatch(inputs.get('finish'),/one-a|one-b/);assert.ok(Math.max(...fixture.checkpointRequestBytes)<1_000_000);assert.equal(inputs.get('finish').length,expectedTwo.length);assert.deepEqual(latest.checkpoint.channel_values.outputs.map(value=>value.nodeId),['finish']);assert.ok(fixture.runtimeConstructions>8)});

const approvalDefinition=()=>workflowDefinitionV2Schema.parse({schemaVersion:2,id:'integrated-approval',name:'Integrated approval',description:'',status:'draft',nodes:[{id:'agent-a',blockType:'agent',blockVersion:1,config:{agentId:'agent-a'}},{id:'review',blockType:'approval',blockVersion:1,config:{message:'Approve exact A output?'}},{id:'agent-b',blockType:'agent',blockVersion:1,config:{agentId:'agent-b'}}],edges:[edge('agent-a','review'),edge('review','agent-b')],limits:{maxStepExecutions:3}});
test('Approval survives replacement and a long human wait without replaying Agent A',async t=>{const starts=[],inputs=new Map(),fixture=await harness(t,{definition:approvalDefinition(),agents:['a','b'].map(agent),initialInput:'initial bytes\n',provider:{start:async call=>{starts.push(call.stepId);inputs.set(call.stepId,call.inputText);return{state:'completed',outputText:call.stepId==='agent-a'?'A exact output\n\0':call.inputText}}}});let wake,waitEntered;const entered=new Promise(resolve=>waitEntered=resolve),event=new Promise(resolve=>wake=resolve),execution=fixture.execute(async()=>{waitEntered();return event});await entered;let detail=await fixture.storage.getRun(fixture.run.id),approval=await fixture.approvals.active(fixture.run.id);assert.equal(detail.run.status,'waiting_approval');assert.equal(approval.message,'Approve exact A output?');assert.equal(approval.reviewText,'A exact output\n\0');assert.deepEqual(starts,['agent-a']);assert.equal(detail.attempts.some(x=>x.stepId==='review'),false);assert.equal(detail.attempts.some(x=>x.stepId==='agent-b'),false);assert.ok((await fixture.checkpoints.execute(fixture.run.id,{operation:'get',threadId:fixture.run.id,payload:{config:{configurable:{thread_id:fixture.run.id}}}})).checkpoint);fixture.clock.value+=MAX_WORKFLOW_RUN_MS+86_400_000;await fixture.approvals.approve(fixture.run.id,approval.requestId);wake({requestId:approval.requestId});const result=await execution;detail=await fixture.storage.getRun(fixture.run.id);assert.equal(result.status,'succeeded');assert.equal(detail.run.status,'succeeded');assert.deepEqual(starts,['agent-a','agent-b']);assert.equal(inputs.get('agent-b'),'A exact output\n\0');assert.equal(detail.attempts.filter(x=>x.stepId==='agent-a').length,1);assert.equal(detail.attempts.filter(x=>x.stepId==='agent-b').length,1);assert.equal(detail.attempts.some(x=>x.stepId==='review'),false);assert.ok(fixture.runtimeConstructions>=4)});
test('cancellation wakes Approval and never admits Agent B',async t=>{const starts=[],fixture=await harness(t,{definition:approvalDefinition(),agents:['a','b'].map(agent),initialInput:'cancel input',provider:{start:async call=>{starts.push(call.stepId);return{state:'completed',outputText:'A output'}}}});let wake,waitEntered;const entered=new Promise(resolve=>waitEntered=resolve),event=new Promise(resolve=>wake=resolve),execution=fixture.execute(async()=>{waitEntered();return event});await entered;const approval=await fixture.approvals.active(fixture.run.id);assert.deepEqual(starts,['agent-a']);await fixture.storage.requestCancellation(fixture.run.id);wake({requestId:approval.requestId});const result=await execution,detail=await fixture.storage.getRun(fixture.run.id);assert.equal(result.status,'cancelled');assert.equal(detail.run.status,'cancelled');assert.deepEqual(starts,['agent-a']);assert.equal(detail.attempts.some(x=>x.stepId==='agent-b'),false);await assert.rejects(fixture.approvals.approve(fixture.run.id,approval.requestId),/approval_not_pending/)});
test('consumed resume identity is reconstructed after outer Workflow invocation loss',async t=>{const starts=[],fixture=await harness(t,{definition:approvalDefinition(),agents:['a','b'].map(agent),initialInput:'outer restart',provider:{start:async call=>{starts.push(call.stepId);return{state:'completed',outputText:call.stepId==='agent-a'?'durable A':call.inputText}}}});let observed;const first=fixture.executeWithApproval({wait:async(result,generation)=>{const decision=await waitForApprovalWake({runId:fixture.run.id,generation,result,storage:fixture.storage,approvals:fixture.approvals,waitForEvent:async()=>{const approval=await fixture.approvals.active(fixture.run.id);await fixture.approvals.approve(fixture.run.id,approval.requestId)}});observed=decision;throw new Error('simulated outer invocation loss')}});await assert.rejects(first,/simulated outer invocation loss/);const consumed=await fixture.approvals.get(observed.requestId),pausedCheckpoint=await fixture.checkpoints.execute(fixture.run.id,{operation:'get',threadId:fixture.run.id,payload:{config:{configurable:{thread_id:fixture.run.id}}}});assert.ok(consumed.consumedAt);assert.equal(consumed.interruptId,observed.interruptId);assert.ok(pausedCheckpoint.checkpoint);assert.deepEqual(starts,['agent-a']);const result=await fixture.execute(async()=>{throw new Error('already consumed decision must not wait')});assert.equal(result.status,'succeeded');assert.deepEqual(starts,['agent-a','agent-b']);assert.equal((await fixture.storage.getRun(fixture.run.id)).attempts.filter(x=>x.stepId==='agent-b').length,1)});
test('stale resume observes a later Approval visit after response loss',async t=>{const definition=workflowDefinitionV2Schema.parse({schemaVersion:2,id:'approval-cycle',name:'Approval cycle',description:'',status:'draft',nodes:[{id:'draft',blockType:'agent',blockVersion:1,config:{agentId:'agent-draft'}},{id:'approval',blockType:'approval',blockVersion:1,config:{message:'Approve draft?' }},{id:'condition',blockType:'condition',blockVersion:1,config:{operator:'contains',value:'approved',caseSensitive:false}},{id:'finish',blockType:'agent',blockVersion:1,config:{agentId:'agent-finish'}}],edges:[edge('draft','approval'),edge('approval','condition'),edge('condition','finish','true'),edge('condition','draft','false')],limits:{maxStepExecutions:8}}),starts=[],fixture=await harness(t,{definition,agents:['draft','finish'].map(agent),initialInput:'start',provider:{start:async call=>{starts.push([call.stepId,call.iteration]);return{state:'completed',outputText:call.stepId==='draft'?(call.iteration===1?'revise':'approved'):call.inputText}}}});const interrupts=[],requests=[];let lost=false;fixture.setRuntimeInterceptor(async(_request,advance)=>{const result=await advance();if(result.state==='approval_required'&&!interrupts.includes(result.interruptId)){interrupts.push(result.interruptId);if(interrupts.length===2&&!lost){lost=true;throw new Error('lost visit-two response')}}return result});const result=await fixture.execute(async()=>{const approval=await fixture.approvals.active(fixture.run.id);requests.push(approval.requestId);if(requests.length===2){const replay=await fixture.approvals.approve(fixture.run.id,requests[0]);assert.equal(replay.wakeRequired,false);assert.equal((await fixture.approvals.active(fixture.run.id)).requestId,approval.requestId)}await fixture.approvals.approve(fixture.run.id,approval.requestId)}),detail=await fixture.storage.getRun(fixture.run.id),approvals=await Promise.all(requests.map(id=>fixture.approvals.get(id)));assert.equal(result.status,'succeeded');assert.equal(lost,true);assert.equal(new Set(interrupts).size,2);assert.equal(new Set(requests).size,2);assert.notEqual(approvals[0].activationId,approvals[1].activationId);assert.notEqual(approvals[0].interruptId,approvals[1].interruptId);assert.deepEqual(starts,[['draft',1],['draft',2],['finish',1]]);assert.equal(detail.attempts.filter(x=>x.stepId==='draft').length,2);assert.equal(detail.attempts.filter(x=>x.stepId==='finish').length,1);assert.equal(detail.run.failureCode,undefined)});

const subworkflow=(id,name,nodes,edges,limit=32)=>workflowDefinitionV2Schema.parse({schemaVersion:2,id,name,description:'frozen child',status:'draft',exposableAsBlock:true,nodes,edges,limits:{maxStepExecutions:limit}});
const agentNode=(id,agentId=id)=>({id,blockType:'agent',blockVersion:1,config:{agentId:`agent-${agentId}`}});

test('terminal reusable blocks return the frozen child terminal output without wrapper execution',async t=>{const child=subworkflow('terminal-child','Terminal Child',[agentNode('child-a'),agentNode('child-b')],[edge('child-a','child-b')]);for(const onlyChild of [false,true])await t.test(onlyChild?'only reusable block':'Agent then reusable block',async t=>{const parent=workflowDefinitionV2Schema.parse({schemaVersion:2,id:onlyChild?'only-child-parent':'terminal-child-parent',name:'Terminal Parent',description:'',status:'draft',nodes:[...(onlyChild?[]:[agentNode('parent-a')]),{id:'child-call',blockType:'subworkflow',blockVersion:1,config:{workflowId:child.id}}],edges:onlyChild?[]:[edge('parent-a','child-call')],limits:{maxStepExecutions:6}}),versions=[{definition:parent,fileSha:'terminal-parent-sha'},{definition:child,fileSha:'terminal-child-sha'}],composed=composeVersionedWorkflowV2(versions[0],versions),childNodes=composed.composition.nodes.filter(item=>item.workflowId===child.id),childA=childNodes.find(item=>item.semanticNodeId==='child-a').executionNodeId,childB=childNodes.find(item=>item.semanticNodeId==='child-b').executionNodeId,starts=[],fixture=await harness(t,{definition:composed.workflow,authoredDefinition:parent,compositionSnapshot:composed.composition,agents:[...(!onlyChild?[agent('parent-a')]:[]),agent('child-a'),agent('child-b')],initialInput:'terminal input',provider:{start:async call=>{starts.push(call.stepId);if(call.stepId===childB)return{state:'completed',outputText:'exact child B output'};return{state:'completed',outputText:call.inputText}}}}),result=await fixture.execute(),detail=await fixture.storage.getRun(fixture.run.id);assert.equal(fixture.plan.nodes.some(node=>node.blockType==='subworkflow'),false);assert.equal(fixture.plan.entryNodeId,onlyChild?childA:'parent-a');assert.equal(fixture.plan.terminalNodeId,childB);assert.deepEqual(starts,onlyChild?[childA,childB]:['parent-a',childA,childB]);assert.equal(detail.attempts.some(item=>item.stepId==='child-call'),false);assert.equal(detail.run.finalOutput,'exact child B output');assert.equal(result.status,'succeeded');assert.equal((await fixture.storage.listRuns(10)).length,1)})});

test('composite loop executes through one durable parent run without wrapper attempts or replay',async t=>{const child=subworkflow('research-child','Research and Critique',[agentNode('draft'),agentNode('review'),{id:'decision',blockType:'condition',blockVersion:1,config:{operator:'contains',value:'approved',caseSensitive:false}},agentNode('finish')],[edge('draft','review'),edge('review','decision'),edge('decision','finish','true'),edge('decision','draft','false')]),parent=workflowDefinitionV2Schema.parse({schemaVersion:2,id:'assessment-parent',name:'Assessment',description:'',status:'draft',nodes:[agentNode('parent-a'),{id:'research',blockType:'subworkflow',blockVersion:1,config:{workflowId:child.id}},agentNode('parent-b')],edges:[edge('parent-a','research'),edge('research','parent-b')],limits:{maxStepExecutions:12}}),versions=[{definition:parent,fileSha:'parent-sha'},{definition:child,fileSha:'child-sha-a'}],composed=composeVersionedWorkflowV2(versions[0],versions),bySemantic=id=>composed.composition.nodes.find(value=>value.semanticNodeId===id).executionNodeId,starts=[],inputs=new Map(),fixture=await harness(t,{definition:composed.workflow,authoredDefinition:parent,compositionSnapshot:composed.composition,agents:['parent-a','draft','review','finish','parent-b'].map(agent),initialInput:'initial',provider:{start:async call=>{starts.push([call.stepId,call.iteration,call.attempt]);inputs.set(`${call.stepId}:${call.iteration}`,call.inputText);if(call.stepId===bySemantic('review'))return{state:'completed',outputText:call.iteration===1?'revise':'approved'};return{state:'completed',outputText:`${call.inputText}|${call.stepId}:${call.iteration}`}}}});const result=await fixture.execute(),detail=await fixture.storage.getRun(fixture.run.id),drafts=detail.attempts.filter(value=>value.stepId===bySemantic('draft'));assert.equal(result.status,'succeeded');assert.equal((await fixture.storage.listRuns(10)).length,1);assert.equal(detail.run.semanticWorkflowSnapshot.nodes.some(node=>node.blockType==='subworkflow'),true);assert.deepEqual(detail.run.compositionSnapshot.dependencies.map(value=>value.revision),['child-sha-a']);assert.equal(detail.attempts.some(value=>value.stepId==='research'),false);assert.deepEqual(drafts.map(value=>[value.iteration,value.attempt]),[[1,1],[2,1]]);assert.equal(starts.filter(([id])=>id==='parent-a').length,1);assert.equal(starts.filter(([id])=>id===bySemantic('draft')).length,2);assert.equal(starts.filter(([id])=>id==='parent-b').length,1);assert.equal(detail.attempts.every(value=>value.attempt===1),true);assert.equal(inputs.get('parent-b:1').includes(bySemantic('finish')),true);assert.equal(detail.run.status,'succeeded');assert.equal(detail.run.executionPlan.maxStepExecutions,12)});

test('repeated child invocations retain separate checkpoints and attempt histories under adversarial authored IDs',async t=>{const child=subworkflow('repeat-child','Repeat Child',[agentNode('bar')],[]),parent=workflowDefinitionV2Schema.parse({schemaVersion:2,id:'repeat-parent',name:'Repeat Parent',description:'',status:'draft',nodes:[agentNode('foo-bar','parent-a'),{id:'foo',blockType:'subworkflow',blockVersion:1,config:{workflowId:child.id}},{id:'foo-two',blockType:'subworkflow',blockVersion:1,config:{workflowId:child.id}},agentNode('finish','parent-b')],edges:[edge('foo-bar','foo'),edge('foo','foo-two'),edge('foo-two','finish')],limits:{maxStepExecutions:8}}),versions=[{definition:parent,fileSha:'parent-repeat'},{definition:child,fileSha:'child-repeat'}],one=composeVersionedWorkflowV2(versions[0],versions),two=composeVersionedWorkflowV2(versions[0],versions),childIds=one.composition.nodes.filter(value=>value.semanticNodeId==='bar').map(value=>value.executionNodeId),starts=[],fixture=await harness(t,{definition:one.workflow,authoredDefinition:parent,compositionSnapshot:one.composition,agents:['parent-a','bar','parent-b'].map(agent),initialInput:'seed',provider:{start:async call=>{starts.push(call.stepId);return{state:'completed',outputText:`${call.inputText}|${call.stepId}`}}}}),result=await fixture.execute(),detail=await fixture.storage.getRun(fixture.run.id);assert.deepEqual(one,two);assert.equal(new Set(childIds).size,2);assert.equal(childIds.includes('foo-bar'),false);assert.deepEqual(detail.attempts.filter(value=>childIds.includes(value.stepId)).map(value=>value.stepId),childIds);assert.equal(new Set(detail.attempts.filter(value=>childIds.includes(value.stepId)).map(value=>value.graphActivationId)).size,2);assert.deepEqual(starts,['foo-bar',...childIds,'finish']);assert.equal(result.status,'succeeded');assert.equal(detail.run.finalOutput,`seed|foo-bar|${childIds[0]}|${childIds[1]}|finish`)});

test('Approval inside a child pauses and resumes the same frozen parent run',async t=>{const child=subworkflow('approval-child','Approval Child',[agentNode('child-a'),{id:'approve-child',blockType:'approval',blockVersion:1,config:{message:'Frozen child approval message'}},agentNode('child-b')],[edge('child-a','approve-child'),edge('approve-child','child-b')]),parent=workflowDefinitionV2Schema.parse({schemaVersion:2,id:'approval-parent',name:'Approval Parent',description:'',status:'draft',nodes:[agentNode('parent-a'),{id:'approval-call',blockType:'subworkflow',blockVersion:1,config:{workflowId:child.id}},agentNode('parent-b')],edges:[edge('parent-a','approval-call'),edge('approval-call','parent-b')],limits:{maxStepExecutions:8}}),versions=[{definition:parent,fileSha:'approval-parent-sha'},{definition:child,fileSha:'approval-child-sha-a'}],composed=composeVersionedWorkflowV2(versions[0],versions),node=id=>composed.composition.nodes.find(value=>value.semanticNodeId===id).executionNodeId,starts=[],fixture=await harness(t,{definition:composed.workflow,authoredDefinition:parent,compositionSnapshot:composed.composition,agents:['parent-a','child-a','child-b','parent-b'].map(agent),initialInput:'approval input',provider:{start:async call=>{starts.push(call.stepId);return{state:'completed',outputText:`${call.inputText}|${call.stepId}`}}}});let wake,entered;const waiting=new Promise(resolve=>entered=resolve),event=new Promise(resolve=>wake=resolve),execution=fixture.execute(async()=>{entered();return event});await waiting;let detail=await fixture.storage.getRun(fixture.run.id),approval=await fixture.approvals.active(fixture.run.id);assert.equal((await fixture.storage.listRuns(10)).length,1);assert.equal(detail.run.status,'waiting_approval');assert.equal(approval.nodeId,node('approve-child'));assert.equal(approval.message,'Frozen child approval message');assert.equal(approval.reviewText,`approval input|parent-a|${node('child-a')}`);assert.equal(detail.run.compositionSnapshot.dependencies[0].revision,'approval-child-sha-a');assert.deepEqual(starts,['parent-a',node('child-a')]);await fixture.approvals.approve(fixture.run.id,approval.requestId);wake({requestId:approval.requestId});assert.equal((await execution).status,'succeeded');detail=await fixture.storage.getRun(fixture.run.id);assert.deepEqual(starts,['parent-a',node('child-a'),node('child-b'),'parent-b']);assert.equal(detail.attempts.filter(value=>value.stepId===node('child-a')).length,1);assert.equal(detail.attempts.some(value=>value.stepId===node('approve-child')),false);assert.equal(detail.run.status,'succeeded')});


test('durable Workflow Agents execute Anthropic and Work IQ through generic Runtime without credential persistence or replay',async t=>{
 for(const kind of ['anthropic-messages','work-iq-rest'])for(const ambiguous of [false,true])await t.test(`${kind}:${ambiguous?'ambiguous':'success'}`,async t=>{
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}}),requests=[],mutations=[];
  const runtime=await createRuntimeServer({host:'127.0.0.1',port:0,authSecret:secret,privateKeyPem:privateKey,revision:'provider-integration',logger:()=>{},providerHttp:{fetcher:async(url,init)=>{
   mutations.push({url,body:JSON.parse(init.body),authorization:init.headers.authorization});
   if(kind==='work-iq-rest'&&url.endsWith('/rest/conversations'))return Response.json({id:'fresh-conversation'},{status:201});
   if(ambiguous)throw new TypeError('private uncertain upstream');
   return kind==='anthropic-messages'?Response.json({type:'message',content:[{type:'text',text:'provider output'}]}):Response.json({messages:[{text:'provider output'}]});
  }}});await runtime.listen();t.after(()=>runtime.close());
  const testConnection={key:kind,name:kind,adapter:kind,enabled:true,endpoint:kind==='anthropic-messages'?'https://api.anthropic.com':'https://workiq.svc.cloud.microsoft',capabilities:{asynchronous:false,cancellation:false},...(kind==='anthropic-messages'?{defaultModel:'claude-model',providerConfiguration:{workspaceId:'wrkspc_integrated'}}:{management:'git',repositoryRevision:'immutable-provider-revision',credentialSource:'adt-vault',credentialSecretRef:`sec_${'a'.repeat(43)}`,authorizationContextId:'ctx_abcdefghijklmnopqrstuvwxyzABCDEFG1234567890_-',providerConfiguration:{tenantId:'11111111-1111-4111-8111-111111111111',clientId:'22222222-2222-4222-8222-222222222222'}})};
  const one=agentDefinitionSchema.parse({schemaVersion:2,id:'provider-agent',name:'Provider',description:'',status:'draft',prompt:{source:'custom',text:'provider instructions'},connectionKey:kind,...(kind==='work-iq-rest'?{adapterOptions:{timeZone:'Europe/London',webGroundingEnabled:false}}:{})}),definition=workflowDefinitionV2Schema.parse({schemaVersion:2,id:'provider-workflow',name:'Provider workflow',description:'',status:'draft',nodes:[{id:'provider',blockType:'agent',blockVersion:1,config:{agentId:one.id}}],edges:[],limits:{maxStepExecutions:1}});
  const registry=createAgentRuntimeRegistry(async()=>{throw Error('direct execution forbidden')},{baseUrl:`http://127.0.0.1:${runtime.server.address().port}`,authSecret:secret,wrappingPublicKey:publicKey},async(url,init)=>{requests.push({url,body:init.body});return fetch(url,init)});
  let stored,revision=1,redemptions=0;
  const {resolveWorkIqConnection,serializeWorkIqPrivateBundle,parseWorkIqPrivateBundle}=await import('../../lib/work-iq-auth.ts');
  if(kind==='work-iq-rest')stored=serializeWorkIqPrivateBundle({version:1,kind,clientSecret:'long-lived-client-secret',refreshToken:'long-lived-refresh-token',authorizationContextId:testConnection.authorizationContextId});
  const vault={resolveWithRevision:async()=>({value:stored,revision}),replaceIfRevision:async(_ref,expected,value)=>{assert.equal(expected,revision);stored=value;revision++;return true}};
  const resolver=kind==='work-iq-rest'?(key,snapshot)=>resolveWorkIqConnection(key,snapshot,vault,async()=>{redemptions++;return Response.json({token_type:'Bearer',access_token:'invocation-access-token',refresh_token:'rotated-refresh-token'})}):async()=>({...testConnection,credential:'invocation-api-key'});
  const h=await harness(t,{definition,agents:[one],initialInput:'workflow input',connection:testConnection,runtimeRegistry:registry,resolveConnection:resolver}),result=await h.execute(),detail=await h.storage.getRun(h.run.id);
  assert.equal(result.status,ambiguous?'failed':'succeeded');assert.equal(detail.attempts.length,1);assert.equal(detail.attempts[0].status,ambiguous?'failed':'succeeded');
  if(ambiguous){assert.equal(detail.attempts[0].failureCategory,'provider_start_ambiguous');assert.equal(detail.attempts[0].retryable,false)}else assert.equal(detail.attempts[0].outputText,'provider output');
  assert.ok(h.stepConfigs.some(config=>config.timeout>940000));assert.ok(h.stepConfigs.every(config=>config.retries.limit===0));
  assert.equal(requests.filter(request=>request.url.endsWith('/v1/executions/provider')).length,1);assert.equal(mutations.length,kind==='work-iq-rest'?2:1);
  assert.doesNotMatch(JSON.stringify(requests),/long-lived-client-secret|long-lived-refresh-token|rotated-refresh-token|invocation-access-token|invocation-api-key/);
  assert.doesNotMatch(JSON.stringify(detail),/long-lived-client-secret|long-lived-refresh-token|rotated-refresh-token|invocation-access-token|invocation-api-key|private uncertain upstream/);
  if(kind==='anthropic-messages'){const execution=JSON.parse(requests.find(request=>request.url.endsWith('/v1/executions/provider')).body);assert.deepEqual(execution.configuration,{workspaceId:'wrkspc_integrated'});const {durableInvocation}=await import('../../lib/workflow-durable-driver.ts'),repeated=await durableInvocation(detail,detail.attempts[0],resolver);await assert.rejects(registry.resolve(kind).start(repeated),error=>error.category==='authentication_failed');assert.equal(mutations.length,1)}
  if(kind==='work-iq-rest'){assert.equal(redemptions,1);assert.equal(parseWorkIqPrivateBundle(stored).refreshToken,'rotated-refresh-token');const execution=JSON.parse(requests.find(request=>request.url.endsWith('/v1/executions/provider')).body);assert.equal('configuration' in execution,false);assert.equal('model' in execution,false);assert.ok(mutations.every(request=>request.authorization==='Bearer invocation-access-token'))}
 });
});

test('Direct Ollama Workflows use a real LAN endpoint and never duplicate ambiguous dispatch',async t=>{
 const lan=Object.values(networkInterfaces()).flat().find(item=>item?.family==='IPv4'&&/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address))?.address;
 if(!lan)return t.skip('No RFC1918 interface available for the local Ollama fixture.');

 for(const authMode of ['none','bearer'])for(const ambiguous of [false,true])await t.test(`${authMode}:${ambiguous?'ambiguous':'success'}`,async t=>{
  const calls=[],requests=[],events=[],credential='ollama-invocation-sentinel',ollama=createHttpServer(async(req,res)=>{
   const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=Buffer.concat(chunks).toString('utf8');calls.push({path:req.url,method:req.method,authorization:req.headers.authorization,body:body?JSON.parse(body):undefined});
   if(req.url==='/api/tags'){res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({models:[{model:'selected:latest'},{model:'selected:latest'}]}));return}
   if(ambiguous){req.socket.destroy();return}
   res.writeHead(200,{'content-type':'application/json'});res.end(JSON.stringify({message:{content:'persisted Ollama output',thinking:'never expose reasoning'},total_duration:999}));
  });await new Promise(resolve=>ollama.listen(0,lan,resolve));const baseUrl=`http://${lan}:${ollama.address().port}`;t.after(()=>new Promise(resolve=>ollama.close(resolve)));
  const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}}),runtime=await createRuntimeServer({host:'127.0.0.1',port:0,authSecret:secret,privateKeyPem:privateKey,revision:'ollama-integration',logger:event=>events.push(event)});await runtime.listen();t.after(()=>runtime.close());
  const config={baseUrl:`http://127.0.0.1:${runtime.server.address().port}`,authSecret:secret,wrappingPublicKey:publicKey},runtimeFetch=async(url,init)=>{assert.ok(url.startsWith(config.baseUrl+'/v1/'));requests.push({url,body:init.body});return fetch(url,init)},commissioner=new RemoteOpenAIAgentsRuntime(config,runtimeFetch);
  assert.deepEqual(await commissioner.discoverProviderModels({baseUrl,authMode},authMode==='bearer'?credential:undefined),['selected:latest']);
  const provider={key:'ollama',name:'Ollama',adapter:'ollama-chat',defaultModel:'selected:latest',providerConfiguration:{baseUrl,authMode},enabled:true,management:'git',repositoryRevision:'frozen-ollama-revision',capabilities:{asynchronous:false,cancellation:false},...(authMode==='bearer'?{credentialSource:'adt-vault',credentialSecretRef:`sec_${'b'.repeat(43)}`}:{})};
  const one=agentDefinitionSchema.parse({schemaVersion:2,id:'ollama-agent',name:'Ollama Agent',description:'',status:'draft',prompt:{source:'custom',text:' exact Ollama instructions\n'},connectionKey:'ollama',adapterOptions:{maxOutputTokens:123,executionTimeoutSeconds:900}}),next=agent('after'),definition=workflowDefinitionV2Schema.parse({schemaVersion:2,id:'ollama-workflow',name:'Ollama Workflow',description:'',status:'draft',nodes:[{id:'ollama-node',blockType:'agent',blockVersion:1,config:{agentId:one.id}},{id:'after-node',blockType:'agent',blockVersion:1,config:{agentId:next.id}}],edges:[edge('ollama-node','after-node')],limits:{maxStepExecutions:2}});
  const runtimes=createAgentRuntimeRegistry(async()=>{throw Error('direct provider fetch forbidden')},config,runtimeFetch),h=await harness(t,{definition,agents:[one,next],initialInput:'',connection:provider,connections:[provider,connection],runtimeRegistry:runtimes,resolveConnection:async(key,snapshot)=>({...snapshot,...(key==='ollama'&&authMode==='bearer'?{credential}:{})})}),result=await h.execute(),detail=await h.storage.getRun(h.run.id);
  assert.equal(result.status,ambiguous?'failed':'succeeded');assert.equal(calls.filter(call=>call.path==='/api/chat').length,1);assert.equal(calls.filter(call=>call.path==='/api/tags').length,1);
  const chat=calls.find(call=>call.path==='/api/chat');assert.equal(chat.method,'POST');assert.equal(chat.authorization,authMode==='bearer'?`Bearer ${credential}`:undefined);assert.deepEqual(chat.body,{model:'selected:latest',messages:[{role:'system',content:' exact Ollama instructions\n'},{role:'user',content:''}],stream:false,options:{num_predict:123}});
  const execution=JSON.parse(requests.find(request=>request.url.endsWith('/v1/executions/provider')).body),discovery=JSON.parse(requests.find(request=>request.url.endsWith('/v1/providers/models')).body);assert.equal('credential' in execution,authMode==='bearer');assert.equal('credential' in discovery,authMode==='bearer');if(authMode==='bearer'){assert.ok(execution.credential.ciphertext);assert.ok(discovery.credential.ciphertext)}
  const snapshot=detail.run.connectionSnapshots.ollama;assert.deepEqual(snapshot.providerConfiguration,{baseUrl,authMode});assert.equal(snapshot.defaultModel,'selected:latest');assert.equal(snapshot.credentialSecretRef,authMode==='bearer'?provider.credentialSecretRef:undefined);
  assert.doesNotMatch(JSON.stringify(detail),/ollama-invocation-sentinel|ciphertext|wrappedKey|never expose reasoning/);assert.doesNotMatch(JSON.stringify(requests),/ollama-invocation-sentinel/);assert.doesNotMatch(JSON.stringify(events),new RegExp(credential+'|'+baseUrl));
  if(ambiguous){assert.equal(detail.attempts.length,1);assert.equal(detail.attempts[0].failureCategory,'provider_start_ambiguous');assert.equal(detail.attempts[0].retryable,false);await h.execute();assert.equal(calls.filter(call=>call.path==='/api/chat').length,1)}else{assert.equal(detail.attempts[0].outputText,'persisted Ollama output');assert.equal(detail.attempts[1].status,'succeeded');assert.match(detail.run.finalOutput,/persisted Ollama output/)}
 });
});

test('persisted Ollama run decoding fails closed for official Cloud without Bearer',async t=>{
 const db=await database(t),storage=new D1WorkflowRunStorage(db),one={...agent('cloud-contract'),connectionKey:'ollama'},workflow=workflowDefinitionV2Schema.parse({schemaVersion:2,id:'cloud-contract',name:'Cloud contract',description:'',status:'draft',nodes:[{id:'cloud',blockType:'agent',blockVersion:1,config:{agentId:one.id}}],edges:[],limits:{maxStepExecutions:1}}),connection={key:'ollama',name:'Local',adapter:'ollama-chat',defaultModel:'model:tag',providerConfiguration:{baseUrl:'http://ollama:11434',authMode:'none'},management:'git',repositoryRevision:'sha',enabled:true,capabilities:{asynchronous:false,cancellation:false}},run=newLangGraphWorkflowRun({id:crypto.randomUUID(),workflow,executionPlan:compileWorkflowV2ExecutionPlan(workflow,[one]),agents:[one],connections:[connection],revision:'sha',initialInput:''});
 await storage.createRun(run);assert.equal((await storage.getRun(run.id)).run.connectionSnapshots.ollama.providerConfiguration.authMode,'none');
 connection.providerConfiguration={baseUrl:'https://ollama.com',authMode:'none'};
 await db.prepare('UPDATE workflow_runs SET connection_snapshots_json = ? WHERE id = ?').bind(JSON.stringify({ollama:connection}),run.id).run();
 await assert.rejects(storage.getRun(run.id),/ollama_configuration_invalid/);
});

test('workerd and ADT Runtime preserve journaled failure evidence without replaying or following redirects',async t=>{
 const {build}=await import('esbuild'),{nativeFixture}=await import('../support/native-adt-fixture.mjs');
 const {ADT_DATA_TOOLS,isSensitiveAdtTool}=await import('../../lib/adt-data-contract.ts');
 const {AgentOperationFailure}=await import('../../lib/adt-runtime-client.ts');
 const {manualRetryEligibility}=await import('../../lib/workflow-storage.ts');
 const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
 const events=[];
 const providerRequests=[];
 const runtime=await createRuntimeServer({
  host:'127.0.0.1',port:0,authSecret:secret,privateKeyPem:privateKey,revision:'journal-integration',
  logger:event=>events.push(event),
  providerHttp:{fetcher:async(url,init)=>{
   assert.match(String(url),/\/chat\/completions$/);
   const body=JSON.parse(init.body);providerRequests.push(body);
   if(body.model==='vendor-unsupported-tools'){
    return Response.json({error:{type:'invalid_request_error',param:'tools',code:'unsupported_parameter',message:'SENSITIVE_PROVIDER_ERROR'}},{status:400});
   }
   const reply=(finish_reason,message)=>Response.json({id:'success',object:'chat.completion',created:1,model:body.model,
    choices:[{index:0,finish_reason,message}]});
   if(body.model!=='gpt-6-luna')return reply('stop',{role:'assistant',content:'SENSITIVE_PROVIDER_OUTPUT'});
   assert.equal(body.reasoning_effort,'none');assert.equal(body.verbosity,'low');
   assert.equal(body.max_completion_tokens,1600);assert.equal(body.max_tokens,undefined);
   const last=body.messages.at(-1);
   if(last.role==='tool'){
    assert.equal(last.tool_call_id,'assistant-call-1');
    const data=JSON.parse(last.content);assert.equal(data.ok,true);assert.equal(data.result.id,'review');
    return reply('stop',{role:'assistant',content:'Analysis grounded in review'});
   }
   assert.ok(body.tools.some(tool=>tool.function.name==='adt_workflow_read'));
   return reply('tool_calls',{role:'assistant',content:null,tool_calls:[{
    id:'assistant-call-1',type:'function',function:{name:'adt_workflow_read',arguments:JSON.stringify({workflowId:'review'})},
   }]});
  }},
 });
 await runtime.listen();
 t.after(()=>runtime.close());
 const runtimeUrl=`http://127.0.0.1:${runtime.server.address().port}`;
 let redirectPost=false,unintendedRequests=0;
 const redirectTrap=createHttpServer((_req,res)=>{unintendedRequests++;res.writeHead(500);res.end()});
 const redirectUrl=await listen(redirectTrap);
 t.after(()=>new Promise(resolve=>redirectTrap.close(resolve)));
 const proxy=createHttpServer(async(req,res)=>{
  if(redirectPost&&req.url==='/v1/agents/progress'){
   res.writeHead(307,{location:redirectUrl+'/SENSITIVE_REDIRECT_TARGET'});
   res.end();
   return;
  }
  const chunks=[];
  for await(const chunk of req)chunks.push(chunk);
  const headers=new Headers(req.headers);
  for(const header of ['connection','host','content-length','transfer-encoding'])headers.delete(header);
  const upstream=await fetch(runtimeUrl+req.url,{method:req.method,headers,...(chunks.length?{body:Buffer.concat(chunks)}:{})});
  const body=Buffer.from(await upstream.arrayBuffer());
  if(req.url==='/v1/agents/progress'){res.destroy();return}
  res.writeHead(upstream.status,{'content-type':'application/json'});
  res.end(body);
 });
 const proxyUrl=await listen(proxy);
 t.after(()=>new Promise(resolve=>proxy.close(resolve)));
 const worker=await build({stdin:{resolveDir:process.cwd(),contents:`
  import {AgentOperationFailure,RemoteOpenAIAgentsRuntime} from './lib/adt-runtime-client.ts';
  export default {async fetch(request,env) {
   const baseUrl = ['/rejected','/compatible'].includes(new URL(request.url).pathname) ? env.RUNTIME : env.PROXY;
   const remote = new RemoteOpenAIAgentsRuntime({baseUrl,authSecret:env.AUTH,wrappingPublicKey:env.KEY});
   const {path,payload,credential} = await request.json();
   try {return Response.json(await remote.agentOperation(path,payload,credential))}
   catch(error) {
    if (!(error instanceof AgentOperationFailure)) throw error;
    return Response.json(error,{status:422});
   }
  }};
 `},bundle:true,write:false,format:'esm',platform:'node',target:'es2022'});
 const {compatibility_date,compatibility_flags}=JSON.parse(await readFile(new URL('../../wrangler.jsonc',import.meta.url),'utf8'));
 const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:worker.outputFiles[0].text,
  compatibilityDate:compatibility_date,compatibilityFlags:compatibility_flags,
  bindings:{PROXY:proxyUrl,RUNTIME:runtimeUrl,AUTH:secret,KEY:publicKey},
 }));
 t.after(()=>mf.dispose());
 for(const scenario of ['rejected','lost','redirect'])await t.test(scenario,async t=>{
  const rejected=scenario==='rejected';
  redirectPost=scenario==='redirect';
  let requests=0;
  const remote={agentOperation:async(path,payload,credential)=>{
   requests++;
   const result=await mf.dispatchFetch(`http://worker/${scenario}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path,payload,credential})});
   const value=await result.json();
   if(!result.ok)throw new AgentOperationFailure(value.category,value.safeMessage,value.diagnostics,value.ambiguous);
   return value;
  }};
  const providerCallsBefore=providerRequests.length;
  const f=await nativeFixture(t,{remote,model:rejected?'vendor-unsupported-tools':'gpt-5',tools:ADT_DATA_TOOLS.filter(tool=>!isSensitiveAdtTool(tool))});
  const validate=()=>validateAgentForConnection(f.value.agentSnapshots.analyst,f.value.connectionSnapshots.agents);
  assert.doesNotThrow(validate);
  const failStep=f.storage.failStep.bind(f.storage);
  f.storage.failStep=async()=>{throw Error('simulated interruption before attempt finalization')};
  await assert.rejects(f.step(),/simulated interruption/);
  const interrupted=await f.storage.getRun(f.value.id);
  assert.equal(interrupted.attempts[0].status,'starting');
  const diagnostic=interrupted.attempts[0].agentOperationDiagnostics;
  assert.equal(diagnostic.operation,'model_progression');
  f.storage.failStep=failStep;
  const outcome=await f.step();
  assert.equal(outcome.state,'failed');
  const result=await executeLangGraphWorkflow({runId:f.value.id,storage:f.storage,remote:{advanceLangGraph:async()=>outcome},
   step:{do:async(_name,...args)=>JSON.parse(JSON.stringify(await args.at(-1)())),sleep:async()=>{}},
   checkpointUrl:'https://unused.invalid/checkpoints',nodeUrl:'https://unused.invalid/nodes',
   checkpointAuthority:async()=> 'unused',nodeAuthority:async()=> 'unused',
  });
  const detail=await f.storage.getRun(f.value.id),attempt=detail.attempts[0];
  const category=rejected?'tool_proposals_unsupported':'provider_start_ambiguous';
  assert.equal(result.status,'failed');
  assert.equal(detail.run.failureCode,category);
  assert.equal(attempt.failureCategory,category);
  assert.equal(detail.run.failureMessage,attempt.safeFailureMessage);
  assert.deepEqual(attempt.agentOperationDiagnostics,diagnostic);
  assert.equal(attempt.retryable,false);
  assert.equal(manualRetryEligibility(detail).eligible,false);
  assert.equal(requests,1);
  assert.equal(f.reads,0);
  assert.equal(providerRequests.length-providerCallsBefore,redirectPost?0:1);
  assert.equal(unintendedRequests,0);
  assert.equal(diagnostic.stage,scenario==='lost'?'dispatch':'response');
  assert.equal(diagnostic.outcome,scenario==='lost'?'network_error':'response_received');
  assert.equal(diagnostic.httpStatus,rejected?422:redirectPost?307:undefined);
  assert.equal(diagnostic.runtimeCode,rejected?'execution_failed':redirectPost?'unexpected_redirect':undefined);
  assert.equal(diagnostic.providerExecutionEntered,rejected?true:undefined);
  const correlated=events.filter(event=>event.requestId===diagnostic.clientRequestId);
  assert.equal(correlated.some(event=>event.event==='runtime_agent_operation_received'&&event.operation==='model_progression'),!redirectPost);
  assert.equal(correlated.some(event=>event.event==='runtime_provider_execution_started'),!redirectPost);
  if(rejected)assert.match(attempt.safeFailureMessage,/cannot propose tools/);
  assert.doesNotMatch(JSON.stringify({diagnostic,correlated}),/SENSITIVE_|127\.0\.0\.1|wrappedKey|ciphertext|toolArguments/);
 });
 await t.test('GPT-6 Luna Chat Completions fixture preserves ADT-only execution and provider correlation',async t=>{
  const remote={agentOperation:async(path,payload,credential)=>{
   const response=await mf.dispatchFetch('http://worker/compatible',{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({path,payload,credential}),
   });
   assert.equal(response.status,200,await response.clone().text());
   return response.json();
  }};
  const f=await nativeFixture(t,{remote,model:'gpt-6-luna',adapterOptions:{reasoningEffort:'none',verbosity:'low',maxOutputTokens:1600},tools:['adt_workflow_read']});
  const before=providerRequests.length;
  assert.equal((await f.step()).state,'pending');
  assert.equal(f.reads,0);
  assert.equal(f.authorizations,0);
  assert.equal((await f.finish()).outputText,'Analysis grounded in review');
  assert.equal(f.reads,1);
  assert.equal(f.authorizations,1);
  assert.equal(providerRequests.length-before,2);
  const calls=await f.journal.calls(f.id);
  assert.equal(calls.length,1);assert.equal(calls[0].provider_call_id,'assistant-call-1');assert.equal(calls[0].state,'completed');
  assert.equal((await f.step()).state,'completed');
  assert.equal(f.reads,1);
  assert.equal(providerRequests.length-before,2);
 });

});

test('structured Agent output validates only the final response after a journaled tool call',async t=>{
 const outputContract={mode:'json',schema:{type:'object',properties:{approved:{type:'boolean'}},
  required:['approved'],additionalProperties:false}};
 for(const outputText of ['{"approved":true}','{"approved":"true"}']){
  let turns=0;
  const remote={agentOperation:async(path,{request})=>{
   assert.equal(path,'/v1/agents/progress');
   assert.match(request.instructions,/Final response contract/);
   assert.equal(request.outputSchema,undefined);
   if(++turns===1)return{version:1,text:'Checking the evidence first.',calls:[
    {id:'evidence-call',name:'adt_workflow_read',arguments:{workflowId:'review'}}]};
   assert.equal(request.conversation.at(-1).role,'tool');
   return{version:1,text:outputText,calls:[]};
  }};
  const fixture=await nativeFixture(t,{outputContract,tools:['adt_workflow_read'],remote});
  const result=await fixture.finish();
  assert.equal(turns,2);
  assert.equal(fixture.reads,1);
  const detail=await fixture.storage.getRun(fixture.value.id);
  if(outputText.includes('"true"')){
   assert.equal(result.state,'failed');
   assert.equal(detail.attempts[0].failureCategory,'structured_output_schema_mismatch');
   assert.equal(detail.attempts[0].outputText,undefined);
  } else {
   assert.equal(result.state,'completed');
   assert.equal(detail.attempts[0].outputText,outputText);
  }
 }
});
