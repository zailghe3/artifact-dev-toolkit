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
import { createRuntimeApplication } from "../../adt-runtime/dist/workflow-application.js";
import { recordManagementNonce } from "../../adt-runtime/dist/operational-settings.js";
import { agentDefinitionSchema, compileWorkflowV2ExecutionPlan, workflowDefinitionSchema } from "../../lib/workflow-definitions.ts";
import { newLangGraphWorkflowRun } from "../../lib/workflow-storage.ts";
import { codexRunnerDescriptor } from "../../lib/workflow-connections.ts";
import { D1WorkflowRunStorage } from "../../lib/workflow-d1-storage.ts";
import { ToolPermissionStore } from "../../lib/tool-permission-store.ts";
import { AgentJournal, agentDigest } from "../../lib/agent-journal.ts";
import { progressTeamTool, orchestrationTools, teamBudget } from "../../lib/agent-team-execution.ts";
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

function snapshot(agents, connections, config = workflow) {
  return newLangGraphWorkflowRun({id:crypto.randomUUID(),workflow:config,revision:"fixture",
    executionPlan:compileWorkflowV2ExecutionPlan(config,agents),agents,connections,
    agentRevisions:Object.fromEntries(agents.map(agent=>[agent.id,`rev-${agent.id}`])),
    initialInput:"Private parent input",repositoryContext:context});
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
