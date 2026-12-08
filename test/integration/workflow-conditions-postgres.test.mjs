import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { initializeRuntimeDatabase, runtimePostgresPool } from "../../adt-runtime/dist/postgres.js";
import { createRuntimeServer } from "../../adt-runtime/dist/server.js";
import { createRuntimeApplication } from "../../adt-runtime/dist/workflow-application.js";
import { recordManagementNonce } from "../../adt-runtime/dist/operational-settings.js";
import { agentDefinitionSchema, compileWorkflowV2ExecutionPlan } from "../../lib/workflow-definitions.ts";
import { newLangGraphWorkflowRun } from "../../lib/workflow-storage.ts";
import { runtimeControl } from "../../lib/runtime-service-client.ts";
import { connection, context } from "../support/advisor-fixtures.mjs";

const url = process.env.ADT_TEST_POSTGRES_URL;
const example = new URL("../../docs/examples/three-reviewer-quality-loop/", import.meta.url);
const definition = async name => JSON.parse(await readFile(new URL(name,example),"utf8"));
const reviewerRoles = ["reviewer-a","reviewer-b","reviewer-c"];
const roles = ["primary",...reviewerRoles];
const original = "Audit these findings.";
const audit = round => `# Audit ${round}\r\n\r\nExact audit content.  \r\n`;

test("PostgreSQL coordinator executes the documented independent review loop", {
  skip:!url&&"Set ADT_TEST_POSTGRES_URL with a disposable adt_conditions database",
  timeout:180_000,
},async t=>{
  const database = new URL(url);
  database.pathname = "/adt_conditions";
  const pool = runtimePostgresPool({connectionString:database.href});
  const directory = await mkdtemp(join(tmpdir(),"adt-condition-"));
  const authSecret = "postgres-condition-fixture-signing-key".repeat(2);
  const {privateKey,publicKey} = generateKeyPairSync("rsa",{
    modulusLength:2048,privateKeyEncoding:{type:"pkcs8",format:"pem"},publicKeyEncoding:{type:"spki",format:"pem"},
  });
  const env = {ADT_RUNTIME_AUTH_SECRET:authSecret,ADT_RUNTIME_WRAPPING_PUBLIC_KEY:publicKey};
  const workflow = await definition("quality-review.workflow.json");
  const agents = await Promise.all(roles.map(async role=>agentDefinitionSchema.parse(await definition(`audit-${role}.agent.json`))));
  const stages = [];
  const calls = [];
  let policy;
  let application;
  let runtime;
  const provider = async (_url,init)=>{
    const body = JSON.parse(init.body);
    const prompt = body.messages.find(item=>["system","developer"].includes(item.role)).content;
    const input = body.messages.findLast(item=>item.role==="user").content;
    const role = roles[agents.findIndex(agent=>prompt.startsWith(agent.masterPrompt))];
    assert.ok(role,prompt);
    const prior = calls.filter(item=>item.role===role).length;
    const round = prior+1;
    calls.push({role,input,round,model:body.model,auth:new Headers(init.headers).get("authorization"),prompt});
    const content = role==="primary"?audit(round):policy(role,round);
    return Response.json({id:`review-${calls.length}`,object:"chat.completion",created:1,model:body.model,
      usage:{prompt_tokens:12,completion_tokens:8},
      choices:[{index:0,finish_reason:"stop",message:{role:"assistant",content}}]});
  };
  try{
    const installation = await initializeRuntimeDatabase(pool,join(directory,"root.json"));
    const options = {pool,...installation,env,providerFetcher:provider,onError:(stage,evidence)=>stages.push({stage,evidence})};
    application = createRuntimeApplication(options);
    runtime = await createRuntimeServer({host:"127.0.0.1",port:0,authSecret,privateKeyPem:privateKey,
      revision:"postgres-conditions",control:command=>application.store(command),
      recordManagementNonce:(nonce,timestamp)=>recordManagementNonce(pool,nonce,timestamp),providerHttp:{fetcher:provider},logger(){}});
    await runtime.listen();
    env.ADT_RUNTIME_BASE_URL = `http://127.0.0.1:${runtime.server.address().port}`;
    const config = {baseUrl:env.ADT_RUNTIME_BASE_URL,authSecret};
    const command = (operation,fields={})=>runtimeControl(config,{operation,repositoryId:context.repositoryId,...fields});
    const connections = await Promise.all(agents.map(async (agent,index)=>{
      const credentialSecretRef = await command("vault",{method:"create",arguments:[`disposable-review-key-${index}`]});
      return {...connection,key:agent.connectionKey,defaultModel:["gpt-5","gpt-4.1","gpt-5-mini","gpt-4o"][index],credentialSecretRef};
    }));
    const start = async (exampleWorkflow=workflow)=>{
      calls.length = 0;
      const executionPlan = compileWorkflowV2ExecutionPlan(exampleWorkflow,agents);
      const snapshot = newLangGraphWorkflowRun({id:crypto.randomUUID(),workflow:exampleWorkflow,revision:"condition-example",
        executionPlan,agents,connections,initialInput:original,repositoryContext:context,executionPolicy:exampleWorkflow.executionPolicy});
      const response = await command("runs.launch",{snapshot,interactionVersion:1,conditionVersion:1});
      return response.runId ?? response.run.id;
    };
    const wait = async (runId,match)=>{
      let detail;
      for(let attempt=0;attempt<400;attempt++){
        detail=await command("runs.detail",{runId});
        if(match(detail))return detail;
        if(["failed","cancelled","rejected","succeeded"].includes(detail.run.status))break;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      assert.fail(JSON.stringify({runId,status:detail?.run.status,failure:detail?.run.failureMessage,stages}));
    };
    const conditionActivity = async (runId, nodeId="majority")=>{
      const {rows} = await pool.query(`SELECT w.value_json FROM committed_workflow_activities($1) a
        JOIN langgraph_checkpoint_writes w ON w.run_id=$1 AND w.checkpoint_id=a.checkpoint_id
        AND w.task_id=a.activation_id AND w.channel='activity' WHERE a.node_id=$2 ORDER BY a.sequence`,[runId,nodeId]);
      return rows.map(row=>row.value_json);
    };
    const vote = (verdict,blocking=false)=>JSON.stringify({verdict,blocking,confidence:"high",
      summary:`Reviewer verdict ${verdict}`,findings:verdict==="disagree"?[{evidence:"Evidence",objection:"Needs revision"}]:[]});
    const voted = (successes,blocking=[]) => role=>vote(successes.includes(role)?"agree":"disagree",blocking.includes(role));
    const status = expected=>detail=>detail.run.status===expected;
    application.start();
    await t.test("two agreements with dissent accept the exact audit without another model call",async ()=>{
      policy=voted(reviewerRoles.slice(0,2));
      const id=await start();
      const detail=await wait(id,status("succeeded"));
      assert.equal(detail.run.finalOutput,audit(1));
      assert.equal(calls.length,4);
      assert.equal(new Set(calls.map(item=>item.auth)).size,4);
      assert.equal(new Set(calls.map(item=>item.model)).size,4);
      for(const call of calls.filter(item=>item.role!=="primary")){
        assert.match(call.prompt,/Final response contract/);
        assert.ok(call.input.startsWith(audit(1)));
        assert.ok(call.input.includes(original));
        assert.doesNotMatch(call.input,/Reviewer verdict/);
      }
      const [decision]=await conditionActivity(id);
      assert.equal(decision.route,"true");
      assert.equal(decision.condition.iteration,1);
      assert.equal(decision.condition.result,true);
      assert.equal(decision.condition.sources.length,4);
      assert.match(decision.condition.configurationDigest,/^[0-9a-f]{64}$/);
      assert.doesNotMatch(JSON.stringify(decision),/Exact audit content/);
    });
    await t.test("veto and abstention trigger revision, then unanimous new reviews accept round two",async ()=>{
      policy=(role,round)=>round===2?vote("agree"):role==="reviewer-a"?vote("abstain",true):vote("agree");
      const id=await start();
      assert.equal((await wait(id,status("succeeded"))).run.finalOutput,audit(2));
      assert.equal(calls.length,8);
      const revision=calls.find(item=>item.role==="primary"&&item.round===2);
      assert.ok(revision.input.includes(audit(1)));
      assert.ok(revision.input.includes(original));
      assert.ok(revision.input.includes("abstain"));
      for(const call of calls.filter(item=>item.role!=="primary"&&item.round===2)){
        assert.ok(call.input.startsWith(audit(2)));
        assert.doesNotMatch(call.input,/abstain|Audit 1/);
      }
      const decisions=await conditionActivity(id);
      assert.deepEqual(decisions.map(item=>[item.route,item.condition.iteration]),[["false",1],["true",2]]);
      assert.equal(new Set(decisions.flatMap(item=>item.condition.sources.map(source=>source.activationId))).size,8);
    });
    await t.test("three failed rounds hand all feedback to a human and survive Runtime replacement",async ()=>{
      policy=voted(["reviewer-a"]);
      const id=await start();
      const active=(await wait(id,detail=>Boolean(detail.content?.active))).content.active;
      assert.equal(active.request.kind,"input");
      assert.match(active.request.sourceContext,/Needs revision/);
      assert.equal(calls.length,12);
      const before=await conditionActivity(id,"round-limit");
      assert.deepEqual(before.map(item=>[item.route,item.condition.iteration]),[["false",1],["false",2],["true",3]]);
      await application.stop();
      application=createRuntimeApplication(options);
      application.start();
      await command("runs.interaction",{runId:id,scope:context,requestId:active.id,
        submission:{actor:{githubId:27,login:"reviewer"},response:{kind:"input",text:"Unresolved after review."}}});
      assert.equal((await wait(id,status("succeeded"))).run.finalOutput,"Unresolved after review.");
      assert.deepEqual(await conditionActivity(id,"round-limit"),before);
      assert.equal(calls.length,12);
    });
    await t.test("invalid reviewer output fails before Join and can be deliberately retried",async ()=>{
      let invalid=true;
      policy=role=>invalid&&role==="reviewer-c"?"not valid JSON":vote("agree");
      const id=await start();
      const failed=await wait(id,status("failed"));
      assert.equal(failed.run.failureCode,"structured_output_invalid_json");
      assert.deepEqual(await conditionActivity(id),[]);
      const attempt=failed.attempts.find(item=>item.stepId==="reviewer-c"&&item.status==="failed");
      assert.match(attempt?.failureDiagnostic?.schemaDigest,/^[a-f0-9]{64}$/);
      invalid=false;
      await command("runs.retry",{runId:id});
      assert.equal((await wait(id,status("succeeded"))).run.finalOutput,audit(1));
      assert.equal(calls.length,5);
      assert.equal((await conditionActivity(id))[0].condition.iteration,1);
    });
    await t.test("errors follow only the explicit error path or fail with recorded diagnostic",async ()=>{
      for(const errorRoute of [false,true]){
        policy=voted(reviewerRoles);
        const exampleWorkflow=structuredClone(workflow);
        const majority=exampleWorkflow.nodes.find(node=>node.id==="majority");
        majority.config={...majority.config,expression:"input + 1 > 2",errorRoute};
        if(errorRoute)exampleWorkflow.edges.push({id:"majority-error-result",source:"majority",sourcePort:"error",target:"result"});
        const id=await start(exampleWorkflow);
        const detail=await wait(id,status(errorRoute?"succeeded":"failed"));
        const [decision]=await conditionActivity(id);
        assert.equal(decision.route,"error");
        assert.equal(decision.condition.error,"type_mismatch");
        if(errorRoute)assert.deepEqual(JSON.parse(detail.run.finalOutput).inputs.map(item=>item.sourceNodeId),reviewerRoles);
        else {
          assert.equal(detail.run.failureCode,"condition_evaluation_failed");
          const activity=await command("runs.activity",{runId:id,scope:context});
          const entry=activity.entries.find(item=>item.nodeId==="majority");
          assert.equal(entry.state,"failed");
          assert.equal(entry.iteration,1);
          assert.equal(entry.conditionError,"type_mismatch");
        }
        assert.equal(calls.length,4);
      }
    });
    await t.test("the global block execution limit prevents admission of further Agents",async ()=>{
      policy=voted(reviewerRoles);
      const constrained={...workflow,limits:{maxStepExecutions:3}};
      const id=await start(constrained);
      assert.match((await wait(id,status("failed"))).run.failureMessage,/execution limit/);
      assert.deepEqual(calls.map(call=>call.role),["primary"]);
    });
  } finally {
    await application?.stop();
    await runtime?.close();
    await pool.end();
    await rm(directory,{recursive:true,force:true});
  }
});
