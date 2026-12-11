import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { initializeRuntimeDatabase, runtimePostgresPool } from "../../adt-runtime/dist/postgres.js";
import { PostgresWorkflowDatabase } from "../../adt-runtime/dist/workflow-database.js";
import { createRuntimeServer } from "../../adt-runtime/dist/server.js";
import { createRuntimeApplication, createWorkflowCoordinator } from "../../adt-runtime/dist/workflow-application.js";
import { recordManagementNonce } from "../../adt-runtime/dist/operational-settings.js";
import { agentDefinitionSchema, compileWorkflowV2ExecutionPlan, workflowDefinitionSchema } from "../../lib/workflow-definitions.ts";
import { newLangGraphWorkflowRun } from "../../lib/workflow-storage.ts";
import { codexRunnerDescriptor } from "../../lib/workflow-connections.ts";
import { D1WorkflowRunStorage } from "../../lib/workflow-d1-storage.ts";
import { ToolPermissionStore } from "../../lib/tool-permission-store.ts";
import { AgentJournal, agentDigest } from "../../lib/agent-journal.ts";
import { inspectAgentOrchestration, progressTeamTool, orchestrationTools, teamBudget } from "../../lib/agent-team-execution.ts";
import { progressDurableAgent } from "../../lib/agent-execution.ts";
import { workflowCodexIntegration } from "../../lib/workflow-codex-integration.ts";
import { recordFileInputs } from "../../lib/file-execution.ts";
import { runtimeControl } from "../../lib/runtime-service-client.ts";
import { connection, context } from "../support/advisor-fixtures.mjs";

const url = process.env.ADT_TEST_POSTGRES_URL;
const makeAgent = (id, settings = {}) => agentDefinitionSchema.parse({
  schemaVersion:2,id,name:id,description:`Role for ${id}`,status:"draft",connectionKey:id,
  prompt:{source:"custom",text:`Instructions for ${id}`}, ...settings,
});
const lead = makeAgent("lead",{team:{members:["researcher"]},planning:true,executionLimits:{modelTurns:16,toolProposals:12,toolExecutions:12}});
const specialist = makeAgent("researcher");
const workflow = workflowDefinitionSchema.parse({
  schemaVersion:2,id:"delegation-review",name:"Delegation with review",description:"",status:"draft",
  nodes:[{id:"respond",blockType:"agent",blockVersion:1,config:{agentId:lead.id}},
    {id:"review",blockType:"approval",blockVersion:1,config:{message:"Review the consolidated answer"}},
    {id:"display",blockType:"display-output",blockVersion:1,config:{label:"Final response"}}],
  edges:[{id:"to-review",source:"respond",target:"review"},{id:"to-display",source:"review",target:"display"}],
  limits:{maxStepExecutions:3},
});

function snapshot(agents, connections, config = workflow, extra={}) {
  return {...newLangGraphWorkflowRun({id:crypto.randomUUID(),workflow:config,revision:"fixture",
    executionPlan:compileWorkflowV2ExecutionPlan(config,agents),agents,connections,
    agentRevisions:Object.fromEntries(agents.map(agent=>[agent.id,`rev-${agent.id}`])),
    initialInput:"Private parent input",repositoryContext:context}),...extra};
}

test("Runtime resumes native and Codex Leads, preserves authored review and denies occupied Codex capacity", {
  skip:!url&&"Set ADT_TEST_POSTGRES_URL to a disposable PostgreSQL database",timeout:180_000,
}, async t => {
  const database = new URL(url);
  database.pathname = "/adt_teams";
  const pool = runtimePostgresPool({connectionString:database.href});
  const directory = await mkdtemp(join(tmpdir(),"adt-team-"));
  const authSecret = "fixture-team-auth-signing-key-".repeat(2);
  const {privateKey,publicKey} = generateKeyPairSync("rsa",{
    modulusLength:2048,privateKeyEncoding:{type:"pkcs8",format:"pem"},publicKeyEncoding:{type:"spki",format:"pem"},
  });
  const broker = createServer(async(req,res) => {
    for await(const chunk of req) assert.ok(chunk.byteLength<8192);
    res.writeHead(200,{"content-type":"application/json"});
    res.end(JSON.stringify({ok:true,protocolVersion:"adt-runtime-v1",result:{
      token:"fixture-repository-read",permissions:{contents:"read"},expiresAt:new Date(Date.now()+60_000).toISOString(),
    }}));
  });
  await new Promise(resolve=>broker.listen(0,"127.0.0.1",resolve));
  const env = {ADT_RUNTIME_AUTH_SECRET:authSecret,ADT_RUNTIME_WRAPPING_PUBLIC_KEY:publicKey,
    ADT_RUNTIME_WORKER_URL:`http://127.0.0.1:${broker.address().port}`,
    CODEX_RUNNER_BASE_URL:"https://runner.example.test",CODEX_RUNNER_SHARED_SECRET:"fixture-runner-secret"};
  const calls = [];
  const stages = [];
  let leadCalls = 0, childCalls = 0, nestedCalls=0, app, runtime, mode="native";
  const runnerJobId="b".repeat(48);
  const runnerResults=[];
  let runnerStarts=0;
  const runnerFetcher=async(url,init)=>{
    const path=new URL(url).pathname;
    assert.equal(new Headers(init.headers).get("x-codex-runner-secret"),"fixture-runner-secret");
    if(path==="/v1/resource-capabilities")return Response.json({version:1,approvalBudget:true,deliveryAcknowledgement:true,planReporting:true});
    if(path==="/v1/jobs/resources"){
      runnerStarts++;
      assert.equal(runnerStarts,1);
      const submit=JSON.parse(init.body);
      assert.ok(submit.resources.tools.some(tool=>tool.name==="adt_delegate"));
      assert.equal(submit.resources.planReporting,true);
      return Response.json({jobId:runnerJobId,state:"queued"},{status:202});
    }
    if(path===`/v1/jobs/${runnerJobId}`)return Response.json({jobId:runnerJobId,
      ...(runnerResults.length===2?{state:"completed",outputText:"Codex consolidated response"}:{state:"running"}),
      plan:{revision:1,items:[{id:"1".repeat(32),title:"Consult a specialist",status:"in_progress"}]}});
    if(path===`/v1/jobs/${runnerJobId}/approval-wait`)return Response.json({jobId:runnerJobId});
    if(path===`/v1/jobs/${runnerJobId}/tool`){
      if(init.method==="POST"){
        runnerResults.push(JSON.parse(init.body));
        return Response.json({jobId:runnerJobId});
      }
      return Response.json({jobId:runnerJobId,call:{threadId:"thread",turnId:"turn",callId:`call-${runnerResults.length}`,
        tool:"adt_delegate",arguments:{agentId:runnerResults.length?"researcher":"builder",
          objective:"Compare the supplied figures"}}});
    }
    return Response.json({error:"not_found"},{status:404});
  };
  const provider = async (_url,init) => {
    const body = JSON.parse(init.body);
    const instructions = body.messages.find(item=>["system","developer"].includes(item.role)).content;
    const headers = new Headers(init.headers);
    const role = instructions.includes("Instructions for lead")?"lead":"researcher";
    calls.push({body,role,credential:headers.get("authorization")});
    const turn = role==="lead"?++leadCalls:++childCalls;
    const plan = (id,status)=>({id,title:"Review the research",status});
    const tool = (name,args)=>({id:`fixture-${turn}`,type:"function",function:{name,arguments:JSON.stringify(args)}});
    let toolCalls,content;
    if(role==="researcher"&&mode==="codex"){
      nestedCalls++;
      if(nestedCalls===1)toolCalls=[tool("adt_delegate",{agentId:"builder",objective:"Use another Codex slot"})];
      else{
        assert.match(JSON.stringify(body.messages),/delegation_codex_capacity_occupied/);
        content="Capacity-aware native evidence";
      }
    }else if(role==="researcher"){
      assert.match(JSON.stringify(body.messages),/Compare the supplied figures/);
      assert.doesNotMatch(JSON.stringify(body.messages),/Private parent input|Instructions for lead/);
      assert.equal(headers.get("authorization"),"Bearer fixture-researcher");
      content="Specialist evidence";
    }else if(turn===1){
      assert.equal(headers.get("authorization"),"Bearer fixture-lead");
      const delegation=body.tools.find(item=>item.function.name==="adt_delegate");
      assert.match(delegation.function.description,/researcher/);
      assert.doesNotMatch(delegation.function.description,/unrelated/);
      toolCalls=[tool("adt_report_plan",{items:[plan("research","pending")]})];
    }else if(turn===2){
      toolCalls=[tool("adt_delegate",{agentId:"unrelated",objective:"Unauthorised"})];
    }else if(turn===3){
      assert.match(JSON.stringify(body.messages),/delegation_not_authorised/);
      toolCalls=[tool("adt_delegate",{agentId:"researcher",objective:"Compare the supplied figures",context:"Sample figures are 5 and 7."})];
    }else if(turn===4){
      assert.match(JSON.stringify(body.messages),/Specialist evidence/);
      toolCalls=[tool("adt_report_plan",{items:[plan("research","completed")]})];
    }else content="Consolidated evidence";
    return Response.json({id:`fixture-${calls.length}`,object:"chat.completion",created:1,model:body.model,
      usage:{prompt_tokens:12,completion_tokens:8},choices:[{index:0,finish_reason:toolCalls?"tool_calls":"stop",
        message:{role:"assistant",content:content??null,...(toolCalls?{tool_calls:toolCalls}:{})}}]});
  };
  t.after(async()=>{
    await app?.stop();
    await runtime?.close();
    broker.closeAllConnections();
    await new Promise(resolve=>broker.close(resolve));
    await pool.end();
    await rm(directory,{recursive:true,force:true});
  });
  const installation = await initializeRuntimeDatabase(pool,join(directory,"root.json"));
  const options = {pool,...installation,env,providerFetcher:provider,runnerFetcher,onError:(stage,evidence)=>stages.push({stage,evidence})};
  app = createRuntimeApplication(options);
  runtime = await createRuntimeServer({host:"127.0.0.1",port:0,authSecret,privateKeyPem:privateKey,revision:"agent-teams-fixture",
    control:command=>app.store(command),recordManagementNonce:(nonce,timestamp)=>recordManagementNonce(pool,nonce,timestamp),
    providerHttp:{fetcher:provider},logger(){}});
  await runtime.listen();
  env.ADT_RUNTIME_BASE_URL=`http://127.0.0.1:${runtime.server.address().port}`;
  const config = {baseUrl:env.ADT_RUNTIME_BASE_URL,authSecret};
  const command = (operation,fields={})=>runtimeControl(config,{operation,repositoryId:context.repositoryId,...fields});
  const agents=[lead,specialist];
  const connections=await Promise.all(agents.map(async agent=>({...connection,key:agent.connectionKey,defaultModel:"gpt-4.1",
    credentialSecretRef:await command("vault",{method:"create",arguments:[`fixture-${agent.id}`]})})));
  const run=snapshot(agents,connections);
  await command("runs.launch",{snapshot:run,teamVersion:1,interactionVersion:1});
  app.start();
  let pending;
  for(let count=0;count<500;count++){
    const detail=await command("runs.detail",{runId:run.id});
    if(detail.run.status==="waiting_approval"){pending=detail;break;}
    if(detail.run.status==="failed")assert.fail(JSON.stringify({run:detail.run.status,failure:detail.run.failureMessage,attempts:detail.attempts.map(({agentId,status,safeFailureMessage})=>({agentId,status,safeFailureMessage})),stages,roles:calls.map(call=>call.role)}));
    await delay(60);
  }
  assert.ok(pending,JSON.stringify({stages,calls}));
  assert.equal(childCalls,1);
  assert.deepEqual(pending.run.executionPlan.nodes.map(node=>node.id),["respond","review","display"]);
  const activity=await command("runs.tools",{runId:run.id,actor:"fixture"});
  assert.equal(activity.orchestration.delegations.length,1);
  assert.equal(activity.orchestration.delegations[0].outcome.output,"Specialist evidence");
  assert.equal(activity.orchestration.plans[0].revision,2);
  assert.equal(activity.orchestration.plans[0].items[0].id,"research");
  const approvals=await command("runs.inspection",{runId:run.id,actor:"fixture"});
  assert.equal(approvals.approval.nodeId,"review");
  await app.stop();
  app=createRuntimeApplication(options);
  app.start();
  await command("runs.approval",{runId:run.id,approvalRequestId:approvals.approval.requestId});
  for(let count=0;count<150;count++){
    const detail=await command("runs.detail",{runId:run.id});
    if(detail.run.status==="succeeded"){
      assert.equal(detail.run.finalOutput,"Consolidated evidence");
      assert.equal(childCalls,1);
      break;
    }
    if(count===149)assert.fail("The authored approval did not resume");
    await delay(60);
  }

  mode="codex";
  const codexLead=makeAgent("codex-lead",{connectionKey:"codex-primary",adapterOptions:{environmentKey:"desk"},
    planning:true,team:{members:["builder","researcher"]}});
  const nestedSpecialist=makeAgent("researcher",{team:{members:["builder"]}});
  const builder=makeAgent("builder",{connectionKey:"codex-primary",adapterOptions:{environmentKey:"desk"}});
  const mixedWorkflow=workflowDefinitionSchema.parse({...workflow,id:"mixed-team",
    nodes:[{id:"respond",blockType:"agent",blockVersion:1,config:{agentId:codexLead.id}}],edges:[],limits:{maxStepExecutions:1}});
  const mixed=snapshot([codexLead,nestedSpecialist,builder],[codexRunnerDescriptor(true),connections[1]],mixedWorkflow);
  await command("runs.launch",{snapshot:mixed,teamVersion:1,codexIntegrationVersion:1});
  let mixedOutput;
  for(let count=0;count<700;count++){
    const detail=await command("runs.detail",{runId:mixed.id});
    if(detail.run.status==="succeeded"){mixedOutput=detail.run.finalOutput;break;}
    if(detail.run.status==="failed")assert.fail(JSON.stringify({failure:detail.run.failureMessage,runnerResults,nestedCalls,stages}));
    await delay(60);
  }
  assert.equal(mixedOutput,"Codex consolidated response");
  assert.equal(runnerStarts,1);
  assert.equal(nestedCalls,2);
  assert.match(runnerResults[0].text,/delegation_codex_capacity_occupied/);
  assert.match(runnerResults[1].text,/Capacity-aware native evidence/);
  const mixedActivity=await command("runs.tools",{runId:mixed.id,actor:"fixture"});
  assert.equal(mixedActivity.orchestration.plans[0].source,"codex");
  assert.equal(mixedActivity.orchestration.delegations.length,1);
});

test("PostgreSQL correlates duplicate child admission and preserves the result",{
  skip:!url&&"Set ADT_TEST_POSTGRES_URL to a disposable PostgreSQL database",timeout:30_000,
},async t=>{
  const database=new URL(url);
  database.pathname="/adt_team_journal";
  const pool=runtimePostgresPool({connectionString:database.href});
  const directory=await mkdtemp(join(tmpdir(),"adt-team-journal-"));
  t.after(async()=>{await pool.end();await rm(directory,{recursive:true,force:true});});
  await initializeRuntimeDatabase(pool,join(directory,"root.json"));
  const db=new PostgresWorkflowDatabase(pool),storage=new D1WorkflowRunStorage(db);
  const agents=[lead,specialist];
  const run=snapshot(agents,agents.map(agent=>({...connection,key:agent.id})));
  await storage.createRun(run);
  await storage.ensureGraphActivation(run.id,"respond","activation");
  const {attempt}=await storage.claimGraphNode(run.id,"respond","Parent", "activation");
  const id=agentDigest([run.id,1,"respond","activation",1,1]);
  let journal=new AgentJournal(db);
  await journal.create({id,runId:run.id,generation:1,nodeId:"respond",activationId:"activation",iteration:1,attempt:1,
    provider:"openai-agents",model:"gpt-4.1",input:"Parent"});
  let continuation=await journal.get(id);
  await journal.claimModel(continuation,12,10000);
  continuation=await journal.get(id);
  const tool=orchestrationTools(run,"respond",lead).find(item=>item.key==="adt_delegate");
  const proposal={id:"call",name:tool.alias,arguments:{agentId:specialist.id,objective:"Provide evidence"}};
  await journal.persistResponse(continuation,"",[{proposal,key:tool.key,frozen:tool.frozen,target:tool.target}],12,5,true);
  let [call]=await journal.calls(id);
  await journal.setCall(call,"proposed","validated");
  call=await journal.call(call.id);
  await journal.setCall(call,"validated","eligible");
  call=await journal.call(call.id);
  await journal.admit(await journal.get(id),call,12);
  call=await journal.call(call.id);
  const detail=await storage.getRun(run.id);
  let dispatches=0;
  const advance=async child=>{
    const claim=await storage.claimGraphNode(run.id,child.node_id,"Only the delegated objective",child.node_id);
    if(claim.claimed){
      dispatches++;
      await storage.completeStep(run.id,child.node_id,1,1,"Evidence");
    }
  };
  const input={db,journal,call,detail,parentAttempt:attempt,agent:lead,budget:teamBudget(lead,undefined,true),advance};
  const first=await progressTeamTool(input);
  journal=new AgentJournal(db);
  const replay=await progressTeamTool({...input,journal});
  assert.deepEqual(first,replay);
  assert.equal(dispatches,1);
  assert.equal(replay.result.status,"completed");
  assert.equal(replay.result.output,"Evidence");
  assert.equal((await storage.getRun(run.id)).attempts.length,2);

  // A second child issued an admitted external call when the user cancelled.
  assert.ok(await journal.finish(call,call.admission_id,first));
  assert.ok(await journal.transition(await journal.get(id),"tools","ready"));
  assert.ok(await journal.claimModel(await journal.get(id),12,10000));
  await journal.persistResponse(await journal.get(id),"",[{proposal:{...proposal,id:"second-delegation"},
    key:tool.key,frozen:tool.frozen,target:tool.target}],12,5,true);
  let next=(await journal.calls(id)).at(-1);
  await journal.setCall(next,"proposed","validated");
  next=await journal.call(next.id);
  await journal.setCall(next,"validated","eligible");
  next=await journal.call(next.id);
  assert.ok(await journal.admit(await journal.get(id),next,12));
  next=await journal.call(next.id);
  let childCall;
  await progressTeamTool({...input,journal,call:next,advance:async child=>{
    const claimed=await storage.claimGraphNode(run.id,child.node_id,"Independent objective",child.node_id);
    assert.equal(claimed.claimed,true);
    const childId=agentDigest([run.id,1,child.node_id,child.node_id,1,1]);
    await journal.create({id:childId,runId:run.id,generation:1,nodeId:child.node_id,activationId:child.node_id,iteration:1,attempt:1,
      provider:"openai-agents",model:"gpt-4.1",input:"Independent objective"});
    await journal.claimModel(await journal.get(childId),12,10000);
    await journal.persistResponse(await journal.get(childId),"",[{proposal:{id:"external",name:"external",arguments:{}},
      key:"mcp:fixture:external",frozen:{id:"external"},target:"fixture"}],12,5,true);
    [childCall]=await journal.calls(childId);
    await journal.setCall(childCall,"proposed","validated");
    childCall=await journal.call(childCall.id);
    await journal.setCall(childCall,"validated","eligible");
    childCall=await journal.call(childCall.id);
    assert.ok(await journal.admit(await journal.get(childId),childCall,12));
    childCall=await journal.call(childCall.id);
  }});
  await storage.requestCancellation(run.id);
  await journal.cancelPending(run.id);
  await storage.cancelRun(run.id);
  assert.equal((await journal.call(next.id)).state,"cancelled");
  assert.equal((await journal.call(childCall.id)).state,"unknown");
  assert.equal((await journal.get(childCall.continuation_id)).state,"reconciliation");
  const permissions=new ToolPermissionStore(db,{ADT_PERMISSION_RECOVERY_ADMINISTRATORS:`${context.repositoryId}:999`},
    context.repositoryId,async()=>Response.json({id:999,login:"operator"}));
  await permissions.edit(999,{subject:{login:"operator"},role:"operator",granted:true});
  journal=new AgentJournal(db,undefined,{},permissions);
  const reconciliation={runId:run.id,invocationId:childCall.id,admissionId:childCall.admission_id,
    decisionId:crypto.randomUUID(),decision:"success",basis:"Verified the original operation receipt",result:"Authoritative result",
    actor:"operator",actorId:999};
  await journal.reconcile(reconciliation);
  await journal.reconcile(reconciliation);
  assert.equal((await journal.call(childCall.id)).state,"completed");
  assert.equal((await journal.get(childCall.continuation_id)).state,"failed");
  assert.equal((await storage.getRun(run.id)).run.status,"cancelled");
});

test("Runtime enforces delegation limits, exact approvals and cleanup durably",{
  skip:!url&&"Set ADT_TEST_POSTGRES_URL to a disposable PostgreSQL database",timeout:120_000,
},async t=>{
  const database=new URL(url);
  database.pathname="/adt_team_corrections";
  const pool=runtimePostgresPool({connectionString:database.href});
  const directory=await mkdtemp(join(tmpdir(),"adt-team-corrections-"));
  t.after(async()=>{await pool.end();await rm(directory,{recursive:true,force:true});});
  await initializeRuntimeDatabase(pool,join(directory,"root.json"));
  const db=new PostgresWorkflowDatabase(pool),storage=new D1WorkflowRunStorage(db);
  const permissions=new ToolPermissionStore(db,{ADT_PERMISSION_RECOVERY_ADMINISTRATORS:`${context.repositoryId}:999`},
    context.repositoryId,async()=>Response.json({id:999,login:"reviewer"}));
  await permissions.edit(999,{subject:{login:"reviewer"},role:"approver",granted:true});
  await permissions.edit(999,{subject:{login:"reviewer"},role:"operator",granted:true});
  const journal=new AgentJournal(db,undefined,{},permissions);
  const rootOptions={modelTurns:64,toolProposals:64,toolExecutions:64,toolResultBytes:128000,totalTokens:1_000_000};
  const native=agent=>({...connection,key:agent.id});
  const codex={...codexRunnerDescriptor(true),key:"codex-primary"};
  const external={key:"mcp:fixture:external",alias:"external",target:"Fixture operation",frozen:{id:"external"}};
  const reviewer={actor:"reviewer",actorId:999};
  async function until(check) {
    for(let iteration=0;iteration<100;iteration++){
      const value=await check();
      if(value)return value;
      await delay(100);
    }
    assert.fail("Timed out waiting for durable execution state");
  }
  async function begin(run,agent,child,activation="activation"){
    const nodeId=child?.node_id??"respond",activationId=child?.node_id??activation;
    if(!child)await storage.ensureGraphActivation(run.id,nodeId,activationId);
    const {attempt}=await storage.claimGraphNode(run.id,nodeId,"Input",activationId);
    const id=agentDigest([run.id,1,nodeId,activationId,attempt.iteration,attempt.attempt]);
    const active={run,agent,attempt,id,child};
    if(run.connectionSnapshots[agent.connectionKey].adapter!=="codex-runner"){
      const budget=teamBudget(agent,child?.limits,Boolean(agent.team));
      await journal.create({id,runId:run.id,generation:1,nodeId,activationId,iteration:attempt.iteration,attempt:attempt.attempt,
        provider:"openai-agents",model:"gpt-5",input:"Input",toolResultBytes:budget.personal.toolResultBytes});
    }
    return active;
  }
  async function propose(active,tool,args){
    const c=await journal.get(active.id);
    assert.ok(await journal.claimModel(c,64,900000));
    const proposal={id:crypto.randomUUID(),name:tool.alias,arguments:args};
    assert.ok(await journal.persistResponse(await journal.get(active.id),"",[{proposal,key:tool.key,frozen:tool.frozen,target:tool.target}],64));
    return (await journal.calls(active.id)).at(-1);
  }
  async function admit(active,call){
    await journal.setCall(call,"proposed","validated");
    call=await journal.call(call.id);
    await journal.setCall(call,"validated","eligible");
    call=await journal.call(call.id);
    assert.ok(await journal.admit(await journal.get(active.id),call,64));
    return journal.call(call.id);
  }
  async function delegate(active,target,advance){
    const tool=orchestrationTools(active.run,active.attempt.stepId,active.agent).find(item=>item.key==="adt_delegate");
    const call=await admit(active,await propose(active,tool,{agentId:target.id,objective:`Inspect ${target.id}`}));
    const result=await progressTeamTool({db,journal,call,detail:await storage.getRun(active.run.id),parentAttempt:active.attempt,
      agent:active.agent,budget:teamBudget(active.agent,active.child?.limits,true),advance:async child=>{
        const execution=await begin(active.run,target,child);
        if(advance)await advance(execution);
        else await storage.completeStep(active.run.id,child.node_id,1,1,"Specialist answer");
      }});
    if(result){
      await journal.finish(call,call.admission_id,result);
      assert.ok(await journal.transition(await journal.get(active.id),"tools","ready"));
    }
    return result??call;
  }

  await t.test("all ancestor limits apply to depth-three admissions and count each intermediate activation separately",async()=>{
    for(const scenario of ["allowed","intermediate aggregate","intermediate per specialist","workflow depth","execution depth"]){
      const root=makeAgent("lead",{team:{members:["middle"],maxDepth:3,maxDelegations:12,maxPerAgent:4},executionLimits:rootOptions});
      const middle=makeAgent("middle",{team:{members:["bridge","leaf"],maxDelegations:scenario==="intermediate aggregate"?1:4,
        maxPerAgent:scenario==="intermediate per specialist"?1:4},executionLimits:rootOptions});
      const bridge=makeAgent("bridge",{team:{members:["leaf"]},executionLimits:rootOptions});
      const leaf=makeAgent("leaf");
      const agents=[root,middle,bridge,leaf];
      const configured=workflowDefinitionSchema.parse({...workflow,nodes:workflow.nodes.map(node=>node.id!=="respond"?node:
        {...node,blockVersion:5,config:{...node.config,output:{mode:"text"},...(scenario==="workflow depth"?{delegationRestrictions:{maxDepth:2}}:{})}})});
      const run=snapshot(agents,agents.map(native),configured,scenario==="execution depth"?{
        executionOverrides:[{nodeId:"respond",delegation:{maxDepth:2}}]}:{});
      await storage.createRun(run);
      if(run.executionOverrides)await db.prepare("UPDATE workflow_runs SET execution_overrides=? WHERE id=?")
        .bind(JSON.stringify(run.executionOverrides),run.id).run();
      const leadActivation=await begin(run,root);
      for(let invocation=0;invocation<(scenario==="allowed"?2:1);invocation++){
        const leadResult=await delegate(leadActivation,middle,async middleActivation=>{
          if(scenario==="intermediate per specialist")assert.equal((await delegate(middleActivation,leaf)).ok,true);
          const middleResult=await delegate(middleActivation,bridge,async bridgeActivation=>{
            const bridgeResult=await delegate(bridgeActivation,leaf);
            assert.equal(bridgeResult.ok,scenario==="allowed",scenario);
            if(scenario!=="allowed")assert.equal(bridgeResult.code,"delegation_limit_reached",scenario);
            await storage.completeStep(run.id,bridgeActivation.attempt.stepId,1,1,"Bridge completed");
          });
          assert.equal(middleResult.ok,true,scenario);
          await storage.completeStep(run.id,middleActivation.attempt.stepId,1,1,"Middle completed");
        });
        assert.equal(leadResult.ok,true,scenario);
      }
      const children=(await storage.getRun(run.id)).attempts.filter(attempt=>attempt.stepId.startsWith("~delegate-"));
      assert.equal(children.length,scenario==="allowed"?6:scenario==="intermediate per specialist"?3:2,scenario);
      await storage.failRun(run.id,"internal_error","Fixture ended.");
    }
  });

  await t.test("Run delegation limit spans distinct Lead activations",async()=>{
    const root=makeAgent("lead",{team:{members:[specialist.id],maxDepth:1,maxDelegations:1,maxPerAgent:1},executionLimits:rootOptions});
    const configured=workflowDefinitionSchema.parse({...workflow,limits:{maxStepExecutions:28}});
    const run=snapshot([root,specialist],[native(root),native(specialist)],configured);
    await storage.createRun(run);
    for(let visit=0;visit<=24;visit++){
      const active=await begin(run,root,undefined,`activation-${visit}`);
      const result=await delegate(active,specialist);
      assert.equal(result.ok,visit<24);
      if(visit===24)assert.equal(result.code,"delegation_limit_reached");
      await storage.completeStep(run.id,"respond",active.attempt.iteration,1,"Visit completed");
    }
    assert.equal((await storage.getRun(run.id)).attempts.filter(item=>item.stepId.startsWith("~delegate-")).length,24);
    await storage.failRun(run.id,"internal_error","Fixture ended.");
  });

  await t.test("a reviewer inspects exact file scope and only an approved frozen delegation creates a child",async()=>{
    const root=makeAgent("lead",{team:{members:[specialist.id],maxDepth:2,maxDelegations:4},toolApproval:"approval",executionLimits:rootOptions});
    const agents=[root,specialist],run=snapshot(agents,agents.map(native));
    await storage.createRun(run);
    const file={id:crypto.randomUUID(),versionId:crypto.randomUUID()};
    await db.batch([
      db.prepare("INSERT INTO files(id,repository_id,creator_id,name,status) VALUES (?,?,999,'fixture.txt','pending')").bind(file.id,context.repositoryId),
      db.prepare(`INSERT INTO file_versions(id,file_id,repository_id,creator_id,request_id,version,filename,extension,size,sha256,
        object_key,status,extraction,source) VALUES (?,?,?,999,?,1,'fixture.txt','txt',7,?,?,'available','ready','library')`)
        .bind(file.versionId,file.id,context.repositoryId,crypto.randomUUID(),"b".repeat(64),file.versionId),
    ]);
    await recordFileInputs(db,run,{nodes:["respond"],files:[{...file,filename:"fixture.txt",mode:"document",textBytes:7}]});
    const active=await begin(run,root);
    const [tool]=orchestrationTools(run,"respond",root,[file]);
    const original={agentId:specialist.id,objective:"Review fixture evidence. password=fixture-password",
      context:"Hidden specialist context",files:[file]};
    let dispatches=0,proposal={id:"reject",name:tool.alias,arguments:original};
    const input={journal,id:active.id,runId:run.id,generation:1,nodeId:"respond",activationId:"activation",iteration:1,attempt:1,
      agent:{...root,executionLimits:teamBudget(root,undefined,true).personal},provider:"openai-agents",model:"gpt-5",input:"Input",
      timeoutMs:1000,tools:[tool],initialize:true,authorize:async()=>[],security:async()=>({outcome:"allow"}),
      progress:async()=>({version:1,text:"",calls:[proposal]}),execute:async()=>assert.fail("Delegation uses the internal dispatcher"),
      internal:call=>storage.getRun(run.id).then(detail=>progressTeamTool({db,journal,call,detail,parentAttempt:active.attempt,
        agent:root,budget:teamBudget(root,undefined,true),advance:async child=>{
          const execution=await begin(run,specialist,child);
          dispatches++;
          assert.equal(child.objective,original.objective);
          assert.equal(child.context,original.context);
          assert.deepEqual(child.file_refs,[file]);
          await storage.completeStep(run.id,execution.attempt.stepId,1,1,"Result");
        }}))};
    async function pendingApproval(providerCallId){
      for(let index=0;index<12;index++){
        await progressDurableAgent(input);
        const inspected=(await journal.inspect(run.id,false,reviewer.actor,reviewer.actorId)).find(item=>item.providerCallId===providerCallId);
        if(inspected?.approval?.status==="pending")return inspected;
      }
      assert.fail("Expected a pending approval");
    }
    const pending=await pendingApproval("reject");
    assert.equal(pending.approval.canDecide,true);
    assert.deepEqual(pending.arguments.files,[{...file,mode:"document"}]);
    assert.equal(pending.arguments.specialist.id,specialist.id);
    assert.equal(pending.arguments.specialist.revision,run.agentRevisions[specialist.id]);
    assert.equal(pending.arguments.origin.activationId,"activation");
    assert.equal(pending.arguments.origin.invocationId,pending.id);
    assert.match(pending.arguments.objective,/Review fixture evidence/);
    assert.doesNotMatch(pending.arguments.objective,/fixture-password/);
    assert.equal(pending.arguments.context.status,"withheld");
    assert.doesNotMatch(JSON.stringify(pending.arguments),/Hidden specialist context/);
    assert.equal((await journal.inspect(run.id,false,"viewer"))[0].arguments.objective,undefined);
    await journal.decide({runId:run.id,approvalId:pending.approval.id,decision:"rejected",decisionId:crypto.randomUUID(),...reviewer});
    await progressDurableAgent(input);
    assert.equal((await journal.call(pending.id)).state,"denied");
    assert.equal((await storage.getRun(run.id)).attempts.length,1);
    proposal={...proposal,id:"approve"};
    const approved=await pendingApproval(proposal.id);
    await assert.rejects(journal.decide({runId:run.id,approvalId:pending.approval.id,decision:"approved",
      decisionId:crypto.randomUUID(),...reviewer}),/approval_not_pending/);
    await journal.decide({runId:run.id,approvalId:approved.approval.id,decision:"approved",decisionId:crypto.randomUUID(),...reviewer});
    for(let index=0;index<3;index++)await progressDurableAgent(input);
    assert.equal(dispatches,1);
    assert.equal((await journal.call(approved.id)).state,"completed");
    assert.equal((await storage.getRun(run.id)).attempts.length,2);
    await storage.failRun(run.id,"internal_error","Fixture ended.");
  });

  await t.test("Codex plan-first, tool-first and replacement preserve the exact admitted result allowance",async()=>{
    const tool="adt_workflows_list";
    for(const delegated of [false,true]){
      for(const planFirst of [false,true]){
        const coder=makeAgent(delegated?"coder":"lead",{connectionKey:codex.key,adapterOptions:{environmentKey:"desk"},planning:true,tools:[tool],
          executionLimits:{toolResultBytes:5000}});
        const root=delegated?makeAgent("lead",{team:{members:[coder.id],maxDelegations:1},executionLimits:rootOptions}):coder;
        const restrictions={limits:{toolResultBytes:delegated?8000:2200}};
        const configured=workflowDefinitionSchema.parse({...workflow,nodes:workflow.nodes.map(node=>node.id!=="respond"?node:
          {...node,blockVersion:5,config:{...node.config,output:{mode:"text"},toolRestrictions:restrictions}})});
        const agents=delegated?[root,coder]:[coder],run=snapshot(agents,delegated?[native(root),codex]:[codex],configured);
        await storage.createRun(run);
        const rootActivation=await begin(run,root);
        let active=rootActivation;
        if(delegated) {
          const definition=orchestrationTools(run,"respond",root).find(item=>item.key==="adt_delegate");
          const call=await admit(rootActivation,await propose(rootActivation,definition,{agentId:coder.id,objective:"Compile document"}));
          await progressTeamTool({db,journal,call,detail:await storage.getRun(run.id),parentAttempt:rootActivation.attempt,
            agent:root,budget:teamBudget(root,restrictions.limits,true),advance:async child=>{active=await begin(run,coder,child);}});
        }
        const allowance=delegated?4000:2200,jobId="c".repeat(48);
        await storage.persistProviderTask(run.id,active.attempt.stepId,1,1,jobId,1000);
        const scope={runId:run.id,nodeId:active.attempt.stepId,activationId:active.attempt.graphActivationId,
          workflowGeneration:1,iteration:1,attempt:1};
        let proposed=!planFirst,executed=0,cancelled=0;
        const gateway={toolCall:async()=>proposed?{threadId:"thread",turnId:"turn",callId:"call",tool,arguments:{}}:undefined,
          toolResult:async()=>assert.fail("An oversized result must not reach Codex"),cancel:async()=>{cancelled++;}};
        const job={jobId,state:"running",plan:{revision:1,items:[{id:"plan",title:"Read records",status:"in_progress"}]}};
        async function replacement(){
          const detail=await storage.getRun(run.id);
          return workflowCodexIntegration({env:{},scope,inputText:"Input",detail,
            attempt:detail.attempts.find(item=>item.stepId===scope.nodeId),agent:coder,attachments:[],storage,database:db,
            delegation:active.child,restrictions,configuration:{},vault:{},
            resolveConnection:async(_key,frozen)=>frozen,nativeData:{authorize:async()=>{},execute:async()=>{
              executed++;
              return {text:"x".repeat(allowance+1)};
            }}});
        }
        let integration=await replacement();
        await integration.observe(gateway,planFirst?job:{jobId,state:"running"});
        const before=await journal.get(active.id);
        assert.equal(before.tool_result_limit,allowance);
        assert.equal(before.tool_proposals,planFirst?0:1);
        if(planFirst)await db.prepare("UPDATE agent_continuations SET tool_result_limit=128000 WHERE id=?").bind(active.id).run();
        integration=await replacement();
        proposed=true;
        for(let index=0;index<6&&cancelled===0;index++)await integration.observe(gateway,job);
        const state=await journal.get(active.id);
        assert.equal(executed,1);
        assert.equal(cancelled,1);
        assert.equal(state.tool_result_limit,allowance);
        assert.equal(state.tool_proposals,1);
        assert.equal(state.tool_executions,1);
        assert.ok(state.tool_result_bytes>allowance);
        assert.equal((await journal.calls(active.id))[0].result_json,null);
        await storage.failStep(run.id,scope.nodeId,1,1,{category:"output_too_large",safeMessage:"Fixture oversized result.",retryable:false});
        if(delegated)await db.prepare("UPDATE agent_delegations SET outcome='{}'::jsonb WHERE node_id=?").bind(scope.nodeId).run();
        await storage.failRun(run.id,"internal_error","Fixture ended.");
      }
    }
  });

  await t.test("recovery exhaustion settles an active native specialist and prohibits stale approvals",async()=>{
    const run=snapshot([lead,specialist],[native(lead),native(specialist)]);
    await storage.createRun(run);
    const parent=await begin(run,lead);
    let child;
    await delegate(parent,specialist,async active=>{child=active;});
    await db.prepare("UPDATE workflow_runs SET execution_failures=6 WHERE id=?").bind(run.id).run();
    const coordinator=createWorkflowCoordinator({pool,env:{},vaultFor:()=>{throw new Error("Fixture orchestration failure");}});
    coordinator.start();
    try{
      await until(async()=>{
        const detail=await storage.getRun(run.id);
        const attempt=detail.attempts.find(item=>item.stepId===child.attempt.stepId);
        return detail.run.status==="failed"&&attempt.status==="cancelled"&&detail.run.orchestrationDiagnostics?.consecutiveFailures===7;
      });
      assert.equal((await journal.get(child.id)).state,"failed");
      assert.equal((await journal.calls(parent.id))[0].state,"cancelled");
    }finally{await coordinator.stop();}

    const sibling=makeAgent("other"),seed=makeAgent("seed");
    const parallel=workflowDefinitionSchema.parse({...workflow,nodes:[
      {id:"seed",blockType:"agent",blockVersion:1,config:{agentId:seed.id}},workflow.nodes[0],
      {id:"sibling",blockType:"agent",blockVersion:1,config:{agentId:sibling.id}},
      {id:"join",blockType:"join",blockVersion:1,config:{}},workflow.nodes[2]],
      edges:[["seed","respond"],["seed","sibling"],["respond","join"],["sibling","join"],["join","display"]]
        .map(([source,target])=>({id:`${source}-${target}`,source,target})),limits:{maxStepExecutions:5}});
    const agents=[lead,specialist,sibling,seed];
    const reviewed=snapshot(agents,agents.map(native),parallel);
    await storage.createRun(reviewed);
    const activation=await begin(reviewed,lead);
    let approval;
    await delegate(activation,specialist,async child=>{
      const proposal=await propose(child,external,{});
      await journal.setCall(proposal,"proposed","validated");
      assert.ok(await journal.requireApproval(await journal.get(child.id),await journal.call(proposal.id),[],120,1));
      approval=await journal.approval(proposal);
    });
    await storage.ensureGraphActivation(reviewed.id,"sibling","sibling-activation");
    await storage.claimGraphNode(reviewed.id,"sibling","Parallel work","sibling-activation");
    await storage.failStep(reviewed.id,"sibling",1,1,{category:"provider_rejected",safeMessage:"Sibling branch failed.",retryable:false});
    await storage.recordGraphFailure(reviewed.id,"provider_rejected","Sibling branch failed.");
    assert.ok(await storage.finalizeGraphFailure(reviewed.id,1));
    await assert.rejects(journal.decide({runId:reviewed.id,approvalId:approval.id,decision:"approved",
      decisionId:crypto.randomUUID(),...reviewer}),/approval_not_pending/);
    assert.equal((await journal.approval({id:approval.invocation_id})).status,"cancelled");
    assert.equal((await journal.call(approval.invocation_id)).admission_id,null);
  });

  await t.test("terminal cleanup survives replacement and retains exact admissions for late results and operators",async()=>{
    const codexChild=makeAgent("coder",{connectionKey:codex.key,adapterOptions:{environmentKey:"desk"},planning:true});
    const root=makeAgent("lead",{team:{members:[specialist.id,codexChild.id],maxDelegations:4},executionLimits:rootOptions});
    const run=snapshot([root,specialist,codexChild],[native(root),native(specialist),codex]);
    await storage.createRun(run);
    const parent=await begin(run,root);
    // Two Runs exercise distinct late-result and operator actions. A lost Codex start is resolved by its existing idempotency key.
    const codexRun=snapshot([root,specialist,codexChild],[native(root),native(specialist),codex]);
    await storage.createRun(codexRun);
    const codexParent=await begin(codexRun,root);
    let builder,externalCall,child;
    await delegate(parent,specialist,async active=>{child=active;externalCall=await admit(active,await propose(active,external,{}));});
    await delegate(codexParent,codexChild,async active=>{builder=active;});
    const second=snapshot([root,specialist,codexChild],[native(root),native(specialist),codex]);
    await storage.createRun(second);
    const secondParent=await begin(second,root);
    let uncertain;
    await delegate(secondParent,specialist,async active=>{uncertain=await admit(active,await propose(active,external,{}));});
    const completed=snapshot([root,specialist,codexChild],[native(root),native(specialist),codex]);
    await storage.createRun(completed);
    const completedParent=await begin(completed,root);
    let completedChild;
    await delegate(completedParent,specialist,async active=>{
      completedChild=active;
      assert.ok(await journal.claimModel(await journal.get(active.id),12,900000));
      assert.ok(await journal.persistResponse(await journal.get(active.id),"Committed specialist response",[],12));
    });

    await storage.failRun(run.id,"internal_error","Enclosing Run failed.");
    await storage.failRun(second.id,"internal_error","Enclosing Run failed.");
    await storage.failRun(completed.id,"internal_error","Enclosing Run failed after specialist completion.");
    await storage.recordGraphFailure(codexRun.id,"provider_rejected","Sibling branch failed.");
    const jobId="d".repeat(48);
    let lookups=0,cancelRequests=0,submissions=0,stopped=false;
    const options={pool,env:{CODEX_RUNNER_BASE_URL:"https://runner.example.test",CODEX_RUNNER_SHARED_SECRET:"fixture-secret"},
      vaultFor:()=>({}),runnerFetcher:async(url,init)=>{
        const path=new URL(url).pathname;
        if(path.startsWith("/v1/jobs/by-idempotency/")){
          lookups++;return Response.json({jobId,state:"running"});
        }
        if(path===`/v1/jobs/${jobId}/cancel`){
          cancelRequests++;return Response.json({jobId,state:stopped?"cancelled":"cancellation_pending"});
        }
        if(init.method==="POST")submissions++;
        return Response.json({error:"not_found"},{status:404});
      }};
    const first=createWorkflowCoordinator(options);
    first.start();
    try{
      await until(async()=>{
        const attempts=(await storage.getRun(codexRun.id)).attempts;
        return cancelRequests>0&&attempts.find(item=>item.stepId===builder.attempt.stepId).providerTaskId===jobId;
      });
      assert.equal((await storage.getRun(codexRun.id)).attempts.find(item=>item.stepId===builder.attempt.stepId).status,"starting");
    }finally{await first.stop();}
    assert.deepEqual([lookups,submissions],[1,0]);
    assert.ok(await storage.finalizeGraphFailure(codexRun.id,1));
    stopped=true;
    const replacement=createWorkflowCoordinator(options);
    replacement.start();
    try{
      for(const [value,step] of [[run,child.attempt.stepId],[codexRun,builder.attempt.stepId]]){
        await until(async()=>{
          const detail=await storage.getRun(value.id);
          return detail.run.status==="failed"&&detail.attempts.find(item=>item.stepId===step).status==="cancelled";
        });
      }
      assert.deepEqual([lookups,submissions],[1,0]);
      assert.ok(cancelRequests>=2);
      const recovered=await until(async()=>{
        const detail=await storage.getRun(completed.id);
        const attempt=detail.attempts.find(item=>item.stepId===completedChild.attempt.stepId);
        return attempt.status==="succeeded"&&attempt;
      });
      assert.equal(recovered.outputText,"Committed specialist response");
      assert.equal((await journal.call(externalCall.id)).state,"unknown");
      assert.equal((await journal.get(child.id)).state,"reconciliation");
      const inspect=await journal.inspect(run.id,true,reviewer.actor,reviewer.actorId);
      assert.equal(inspect.find(item=>item.id===externalCall.id).executionEnded,true);
      const terminalRun=(await storage.getRun(run.id)).run;
      assert.equal((await inspectAgentOrchestration(db,terminalRun)).delegations.find(item=>item.id===child.attempt.stepId).status,"cancelled");
      const late=new AgentJournal(db);
      assert.ok(await late.finish(externalCall,externalCall.admission_id,{ok:true,result:"Late exact receipt"}));
      assert.equal(await late.finish(externalCall,externalCall.admission_id,{ok:true,result:"Duplicate"}),false);
      assert.equal(JSON.parse((await journal.call(externalCall.id)).result_json).result,"Late exact receipt");
      const decision={runId:second.id,invocationId:uncertain.id,admissionId:uncertain.admission_id,decisionId:crypto.randomUUID(),
        decision:"not_executed",basis:"Checked the original executor and verified non-execution.",...reviewer};
      await db.prepare("UPDATE agent_tool_invocations SET execution_deadline_at=0 WHERE id=?").bind(uncertain.id).run();
      await journal.reconcile(decision);
      await journal.reconcile(decision);
      const resolved=await journal.call(uncertain.id);
      assert.equal(resolved.state,"cancelled");
      assert.equal(resolved.admission_id,uncertain.admission_id);
      assert.equal((await journal.get(uncertain.continuation_id)).state,"failed");
      assert.equal((await storage.getRun(second.id)).run.status,"failed");
    }finally{await replacement.stop();}
  });
});
