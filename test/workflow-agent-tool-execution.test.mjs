import {D1McpPolicyAuthority} from "../lib/mcp-policy-authority.ts";
import test from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './helpers/agent-tool-fixture.mjs';
import {executeJournaledWorkflowAgent} from '../lib/workflow-agent-execution.ts';
import {genericWorkflowExecutionPlanSchema} from '../lib/workflow-definitions.ts';
import {workflowAgentOutput} from '../lib/workflow-agent-output.ts';
import {AgentJournal,agentDigest} from '../lib/agent-journal.ts';
const executionPlan = genericWorkflowExecutionPlanSchema.parse({
 planVersion:2,agentExecutionContract:1,nodes:[{id:"node",blockType:"agent",blockVersion:1,config:{agentId:"a"}}],
 edges:[],entryNodeId:"node",terminalNodeId:"node",maxStepExecutions:1,
});
const historicalPlan={...executionPlan,agentExecutionContract:undefined};
for(const scenario of ['normal','recovered','git_tamper','live_deny','reviewer_revoked'])test(`Workflow node composition enforces policy authority: ${scenario}`,async t=>{const recovered=scenario==='recovered';
 const f=await fixture(t),scope={runId:f.options.runId,workflowGeneration:1,nodeId:'node',activationId:'activation',iteration:1,attempt:1},connection={key:'connection',name:'Claude',adapter:'anthropic-messages',defaultModel:'claude-sonnet-4-5',enabled:true,credential:'model-only'},attempt={runId:scope.runId,stepId:scope.nodeId,iteration:1,attempt:1,agentId:'a',connectionKey:'connection',status:recovered?'starting':'pending',inputText:'request',graphActivationId:scope.activationId,providerPollCount:0},frozen={alias:'change',serverId:'server',authenticationMode:'none',server:{url:'https://tools.example/mcp',transport:'streamable-http'},tool:{name:'change',inputSchema:f.tool.schema}},detail={run:{id:scope.runId,status:'running',workflowGeneration:1,executionPlan,connectionSnapshots:{connection},mcpToolSnapshots:{a:[frozen]},repositoryContext:{repositoryId:42,installationId:1,owner:'acme',repository:'tools',branch:'main',root:'artifacts'}},attempts:[attempt]};
 const policies=new D1McpPolicyAuthority(f.db),definition={schemaVersion:1,id:'server',name:'Server',type:'mcp',transport:'streamable-http',endpointUrl:frozen.server.url,authentication:{mode:'none'},catalogue:{tools:[frozen.tool],refreshedAt:new Date().toISOString()}},mutation=await policies.begin(42,'server',undefined);await policies.publish(42,definition,{}, {authority:policies,actor:'member',environment:{}},mutation);frozen.policyAuthorityId=(await policies.head(42,'server')).authority_id;
 let turns=0,executions=0;const storage={getRun:async()=>detail,claimGraphNode:async()=>{const claimed=attempt.status==='pending';attempt.status='starting';attempt.startedAt=new Date().toISOString();return{attempt,claimed}},completeStep:async(_r,_n,_i,_a,output)=>{attempt.status='succeeded';attempt.outputText=output},failStep:async()=>assert.fail('Unexpected Agent failure'),recordGraphFailure:async()=>assert.fail('Unexpected graph failure')},runtime={agentOperation:async(path,payload,credential)=>{if(path==='/v1/agents/progress'){assert.equal(credential,'model-only');assert.equal('server' in payload,false);if(++turns===1)return{version:1,text:'',calls:[{id:'native',name:'change',arguments:{repo:'safe'}}]};assert.equal(payload.request.conversation.at(-1).callId,'native');assert.match(payload.request.conversation.at(-1).text,/verified/);return{version:1,text:'finished',calls:[]}}assert.equal(path,'/v1/agents/tool');assert.equal(credential,undefined);executions++;assert.equal(payload.tool.name,'change');assert.deepEqual(payload.arguments,{repo:'safe'});return{verified:true}}},args={env:{AUTH_SESSIONS_DB:f.db,ADT_TOOL_APPROVERS:'reviewer',WORKFLOW_PROVIDER_SECRET_ENCRYPTION_KEY:Buffer.alloc(32).toString('base64')},scope,inputText:'request',detail,attempt,agent:f.options.agent,storage,configuration:{},runtime,resolveConnection:async()=>connection,toolRepository:{get:async()=>({definition,fileSha:'live'})}};
 await executeJournaledWorkflowAgent(args);await executeJournaledWorkflowAgent(args);assert.equal(executions,0);const journal=new AgentJournal(f.db,undefined,f.environment),id=agentDigest([scope.runId,1,'node','activation',1,1]),call=(await journal.calls(id))[0],approval=await journal.approval(call);await journal.decide({runId:scope.runId,approvalId:approval.id,decisionId:crypto.randomUUID(),decision:'approved',actor:'reviewer'});if(['git_tamper','live_deny','reviewer_revoked'].includes(scenario)){definition.toolPolicies={change:scenario==='reviewer_revoked'?{classification:'unknown',expirySeconds:86400,reviewers:['other']}:{classification:'unknown',expirySeconds:86400,minimum:'deny'}};if(scenario!=='git_tamper'){const token=await policies.begin(42,'server',await policies.head(42,'server'));await policies.publish(42,definition,{}, {authority:policies,actor:'admin',environment:{ADT_TOOL_POLICY_ADMINS:'admin'}},token)}await executeJournaledWorkflowAgent(args);assert.equal(executions,0);assert.equal((await journal.call(call.id)).state,'denied');return}await executeJournaledWorkflowAgent(args);assert.equal(executions,1);await executeJournaledWorkflowAgent(args);await executeJournaledWorkflowAgent(args);assert.equal((await executeJournaledWorkflowAgent(args)).outputText,'finished');assert.equal(attempt.status,'succeeded');assert.equal(turns,2);assert.equal((await executeJournaledWorkflowAgent(args)).outputText,'finished');assert.equal(executions,1);
});
test('historical tool activation requires cutover while completed output remains reusable',async t=>{const f=await fixture(t);let failures=0;const args={env:{AUTH_SESSIONS_DB:f.db},scope:{runId:f.options.runId,workflowGeneration:1,nodeId:'node',iteration:1,attempt:1},detail:{run:{executionPlan:historicalPlan,status:'running'}},attempt:{status:'pending'},storage:{recordGraphFailure:async()=>{failures++}},agent:f.options.agent};assert.equal((await executeJournaledWorkflowAgent(args)).state,'failed');assert.equal(failures,1);args.attempt={status:'succeeded',outputText:'recorded'};assert.equal((await executeJournaledWorkflowAgent(args)).outputText,'recorded');assert.equal(failures,1)});
test('a failed parallel branch prevents new model work and retains an admitted unknown tool for reconciliation',async t=>{const f=await fixture(t),scope={runId:f.options.runId,workflowGeneration:1,nodeId:'node',activationId:'activation',iteration:1,attempt:1},id=agentDigest([scope.runId,1,'node','activation',1,1]);f.options.id=id;await f.step();const c=await f.journal.get(id),call=(await f.journal.calls(id))[0];await f.journal.setCall(call,'proposed','eligible');await f.journal.admit(c,await f.journal.call(call.id),4);const attempt={status:'starting'},detail={run:{status:'running',failureCode:'provider_rejected',failureMessage:'Sibling failed',executionPlan},attempts:[attempt]},storage={getRun:async()=>detail,failStep:async()=>{attempt.status='failed'},recordGraphFailure:async()=>{}},args={env:{AUTH_SESSIONS_DB:f.db},scope,inputText:'input',detail,attempt,agent:f.options.agent,storage,resolveConnection:async()=>assert.fail('A failed branch must not start provider work')};assert.equal((await executeJournaledWorkflowAgent(args)).state,'pending');assert.equal((await f.journal.call(call.id)).state,'unknown');assert.equal((await f.journal.get(id)).state,'reconciliation');assert.equal(attempt.status,'starting');await f.journal.reconcile({runId:scope.runId,invocationId:call.id,admissionId:(await f.journal.call(call.id)).admission_id,decisionId:crypto.randomUUID(),decision:'success',basis:'Target audit confirms the admitted call',result:'verified',actor:'operator'});assert.equal((await executeJournaledWorkflowAgent(args)).state,'failed');assert.equal(attempt.status,'failed');assert.equal((await f.journal.call(call.id)).state,'completed')});


test("Agent output lookup keeps historical text output and rejects incomplete current contracts",()=>{
 const [node]=executionPlan.nodes;
 for (const plan of [undefined,{nodes:[{id:"node",agentId:"a"}]},{planVersion:1},executionPlan]) {
  assert.equal(workflowAgentOutput({executionPlan:plan},"node"),undefined);
 }
 assert.throws(()=>workflowAgentOutput({executionPlan:{planVersion:2}},"node"),{message:"invalid_workflow_agent_plan"});
 assert.throws(()=>workflowAgentOutput({executionPlan},"unknown"),{message:"invalid_workflow_agent_plan"});
 const run={executionPlan:{...executionPlan,nodes:[{...node,blockVersion:5}]}};
 assert.throws(()=>workflowAgentOutput(run,"node"),{message:"invalid_workflow_agent_plan",category:"configuration_invalid"});
 const output={mode:"json",schema:{type:"boolean"}};
 run.executionPlan.nodes[0].config={agentId:"a",output};
 assert.deepEqual(workflowAgentOutput(run,"node"),output);
});

test("malformed Agent v5 output contract fails the journaled activation before model work",async()=>{
 const scope={runId:"fixture-run",workflowGeneration:1,nodeId:"node",iteration:1,attempt:1};
 const attempt={status:"starting"};
 const run={status:"running",executionPlan:{...executionPlan,nodes:[{...executionPlan.nodes[0],blockVersion:5}]}};
 const result=await executeJournaledWorkflowAgent({
  env:{AUTH_SESSIONS_DB:{}},scope,detail:{run,attempts:[attempt]},attempt,
  storage:{
   failStep:async(_run,_node,_iteration,_attempt,failure)=>{
    assert.equal(failure.category,"configuration_invalid");
    assert.equal(failure.diagnostic.cause,"agent_snapshot_invalid");
    attempt.status="failed";
   },
   recordGraphFailure:async(_run,category)=>assert.equal(category,"configuration_invalid"),
   getRun:async()=>({run,attempts:[attempt]}),
  },
  resolveConnection:async()=>assert.fail("The malformed contract cannot enter a provider"),
 });
 assert.equal(result.state,"failed");
 assert.equal(attempt.status,"failed");
});
