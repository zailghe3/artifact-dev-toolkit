import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { EventEmitter } from "node:events";
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { StdioAppServerClient, executorCodexConfigOverrides } from "../dist/app-server-client.js";
import { codexDeliveryDigest, parseCodexResources, resourceBytes, skillTreeId } from "../dist/agent-resources-contract.js";
import { collectCodexDeliverables, prepareCodexResources } from "../dist/agent-resources.js";
import { createExecutorServer } from "../dist/executor.js";
import { createRunnerServer } from "../dist/server.js";
import { validateCodexResourceSchemas } from "../dist/validate-device-auth-schema.js";
import { until } from "./async-test-helpers.mjs";

const uuid = "b05617aa-64a3-4272-a698-d2967f74bcc4";
const limits = { activeMs: 10_000, totalTokens: 1000 };
const emptyResources = { version: 1, limits, skills: [], inputs: [], tools: [], deliverables: false };
const file = (path, contents, executable = false) => ({ path, executable, ...resourceBytes(Buffer.from(contents)) });
const files = [
  file("SKILL.md","---\nname: revenue\ndescription: Summarise a revenue dataset.\n---\nRead references/labels.txt and run the supporting script."),
  file("scripts/sum.sh","#!/bin/sh\nawk -F, 'NR>1 {n+=$2} END{print n}' \"$1\"\n",true),
  file("references/labels.txt","Total revenue"),
  file("assets/logo.png",Buffer.from([0x89,0x50,0x4e,0x47,0x0,0xff])),
];
const packageRevision = skillTreeId(files);
const skill = { id: "revenue", revision: packageRevision, commit: "e".repeat(40), mode:"mandatory", files };
const tools = [{ name:"lookup", description:"Lookup a reference", inputSchema:{ type:"object",properties:{id:{type:"string"}},required:["id"] } }];
const resources = { ...emptyResources, skills:[skill], inputs:[{id:uuid,versionId:uuid,filename:"revenue.csv",
  ...resourceBytes(Buffer.from("region,total\nUK,4\nNL,5\n"))}],tools,deliverables:true };

const listen = server => new Promise(resolve => server.listen(0,"127.0.0.1",()=>resolve(`http://127.0.0.1:${server.address().port}`)));
const close = server => new Promise(resolve => server.close(resolve));

test("Codex resource schema validation accepts the legacy reply and the typed content-items result", () => {
  const fields = names => Object.fromEntries(names.map(name => [name, true]));
  const variant = (type, names) => ({
    properties: { type: { enum: [type] }, ...fields(names) },
  });
  const route = (method, params) => ({ properties: { method: { enum: [method] }, params } });
  const client = { filename: "ClientRequest.json", schema: { title: "ClientRequest", oneOf: [
    route("thread/start", { properties: { dynamicTools: {
      type: "array", items: variant("function", ["name", "description", "inputSchema"]),
    } } }),
    route("skills/extraRoots/set", { properties: { extraRoots: true } }),
    route("turn/start", { properties: { input: { items: variant("skill", ["name", "path"]) } } }),
  ] } };
  const server = { filename: "ServerRequest.json", schema: { title: "ServerRequest", oneOf: [
    route("item/tool/call", { properties: fields(["threadId", "turnId", "callId", "namespace", "tool", "arguments"]) }),
  ] } };
  const content = {
    required: ["contentItems", "success"],
    properties: {
      success: { type: "boolean" },
      contentItems: { type: "array", items: {
        required: ["type", "text"], properties: { type: { enum: ["inputText"] }, text: { type: "string" } },
      } },
    },
  };
  const filename = "DynamicToolCallResponse.json";
  assert.equal(validateCodexResourceSchemas([client, server, {
    filename, schema: { title: "DynamicToolCallResponse", ...content },
  }]), true);

  const result = { filename, schema: {
    title: "DynamicToolCallResult",
    anyOf: [{ $ref: "#/definitions/ContentItems" }, { required: ["structuredContent"] }],
    oneOf: [{ required: ["contentItems"] }, { required: ["structuredContent"] }],
    definitions: { ContentItems: structuredClone(content) },
  } };
  assert.equal(validateCodexResourceSchemas([client, server, result]), true);
  result.schema.definitions.ContentItems.properties.contentItems.items.properties.text.type = "number";
  assert.throws(() => validateCodexResourceSchemas([client, server, result]), /missing_call_contract/);
});

test("resource package verification checks the Git tree, modes, paths, and exact source bytes", () => {
  assert.equal(parseCodexResources(resources),resources);
  const edited = structuredClone(resources);
  edited.skills[0].files[1].executable = false;
  assert.throws(()=>parseCodexResources(edited),/invalid_request/);
  const corrupt = structuredClone(resources);
  corrupt.inputs[0].sha256 = "a".repeat(64);
  assert.throws(()=>parseCodexResources(corrupt),/invalid_request/);
  const traversal = structuredClone(resources);
  traversal.skills[0].files[0].path = "../SKILL.md";
  assert.throws(()=>parseCodexResources(traversal),/invalid_request/);
});

test("collection rejects symlinks, hardlinks, and a replaced destination directory", async t => {
  const root = await mkdtemp(join(tmpdir(),"adt-deliverables-fixture-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const context = await prepareCodexResources({...emptyResources,deliverables:true},join(root,"resources"));
  t.after(()=>context.close());
  const original=context.outputs.handles.at(-1);
  const originalIdentity=await original.stat({bigint:true});
  const privateFile=join(root,"private.txt"),out=join(context.outputs.path,"result.txt");
  await writeFile(privateFile,"private fixture");
  await symlink(privateFile,out);
  await assert.rejects(collectCodexDeliverables(context.outputs));
  await rm(out);
  await link(privateFile,out);
  await assert.rejects(collectCodexDeliverables(context.outputs));
  await rm(context.outputs.path,{recursive:true});
  await mkdir(context.outputs.path);
  assert.equal((await original.stat({bigint:true})).nlink,0n);
  assert.notEqual((await stat(context.outputs.path,{bigint:true})).ino,originalIdentity.ino);
  await assert.rejects(collectCodexDeliverables(context.outputs),/deliverable_directory_replaced/);
});

test("collection rejects a replacement ancestor even when it contains the original deliverables directory", async t => {
  const root = await mkdtemp(join(tmpdir(),"adt-deliverables-fixture-"));
  const context = await prepareCodexResources({...emptyResources,deliverables:true},join(root,"resources"));
  t.after(async()=>{await context.close();await rm(root,{recursive:true,force:true});});
  const job = dirname(context.outputs.path);
  await rename(job,job+"-old");
  await mkdir(job);
  await rename(join(job+"-old","deliverables"),context.outputs.path);
  await writeFile(join(context.outputs.path,"result.txt"),"fixture");
  await assert.rejects(collectCodexDeliverables(context.outputs),/deliverable_directory_replaced/);
});

test("signed Controller and Executor relay exact App Server calls, copy current files, and keep one durable result", {timeout:15_000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),"adt-codex-resources-fixture-")),cwd=join(root,"workspace");
  t.after(()=>rm(root,{recursive:true,force:true}));
  await mkdir(cwd);
  const allowedPrompt=[], serverReplies=[], roots=[], refused=[];
  let started=0, fixtureError;
  const child=Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),killed:false,
    kill(){this.killed=true;this.emit("exit",0)},
  });
  const send=value=>child.stdout.write(JSON.stringify(value)+"\n");
  child.stdin.setEncoding("utf8");
  child.stdin.on("data",chunk=>{
    for(const line of chunk.trim().split("\n"))void (async()=>{
      const request=JSON.parse(line);
      if(request.method==="initialize")send({id:request.id,result:{}});
      if(request.method==="account/read")send({id:request.id,result:{account:{type:"chatgpt"}}});
      if(request.method==="model/list")send({id:request.id,result:{data:[{id:"fixture",model:"fixture",displayName:"Fixture",isDefault:true,
        defaultReasoningEffort:"medium",supportedReasoningEfforts:[]}]}});
      if(request.method==="skills/extraRoots/set"){
        roots.push(request.params.extraRoots);
        send({id:request.id,result:{}});
      }
      if(request.method==="thread/start"){
        ++started;
        assert.equal(request.params.ephemeral,true);
        assert.deepEqual(request.params.dynamicTools,[{type:"function",...tools[0]}]);
        send({id:request.id,result:{thread:{id:"thread-fixture"}}});
      }
      if(request.method==="turn/start"){
        const [task,selected]=request.params.input;
        allowedPrompt.push(task.text);
        assert.equal(selected.type,"skill");
        assert.equal(selected.path,join(roots[0][0],"revenue","SKILL.md"));
        assert.match(await readFile(selected.path,"utf8"),/Summarise a revenue dataset/);
        const script=join(roots[0][0],"revenue","scripts","sum.sh");
        assert.equal((await stat(script)).mode&0o777,0o700);
        const admitted=JSON.parse(task.text.split("\n").find(line=>line.startsWith("[{")));
        assert.equal(admitted[0].sha256,resources.inputs[0].sha256);
        const total=execFileSync("sh",[script,admitted[0].path],{encoding:"utf8"}).trim();
        const output=task.text.match(/directly in (\S+)\. Each/)[1];
        await writeFile(join(output,"summary.csv"),"measure,total\nrevenue,"+total+"\n");
        send({id:request.id,result:{turn:{id:"turn-fixture"}}});
        send({id:"ungranted-tool-rpc",method:"item/tool/call",params:{threadId:"thread-fixture",turnId:"turn-fixture",
          callId:"call-denied",namespace:null,tool:"ungranted",arguments:{}}});
        send({id:"tool-rpc",method:"item/tool/call",params:{threadId:"thread-fixture",turnId:"turn-fixture",
          callId:"call-1",namespace:null,tool:"lookup",arguments:{id:"regional"}}});
      }
      if(request.id==="ungranted-tool-rpc")refused.push(request.result);
      if(request.id==="tool-rpc"){
        serverReplies.push(request.result);
        send({method:"item/completed",params:{threadId:"thread-fixture",turnId:"turn-fixture",item:{type:"agentMessage",text:"Revenue total is 9."}}});
        send({method:"turn/completed",params:{threadId:"thread-fixture",turn:{id:"turn-fixture",status:"completed"}}});
      }
    })().catch(error=>{fixtureError=error;child.emit("exit",1)});
  });
  const app=new StdioAppServerClient("fixture","test",1000,()=>child,1000,10,executorCodexConfigOverrides({PATH:"/usr/bin:/bin"}));
  const pair=generateKeyPairSync("ed25519");
  const executor=createExecutorServer({executorVerifyingPublicKey:pair.publicKey.export({type:"spki",format:"pem"}).toString(),
    workspaceRoot:cwd,runnerVersion:"test",requestBodyLimit:16384},app);
  const executorBase=await listen(executor);
  t.after(()=>close(executor));
  const environmentsFile=join(root,"environments.json");
  await writeFile(environmentsFile,JSON.stringify({schemaVersion:1,environments:[{key:"desk",name:"Desk",cwd,enabled:true,sandbox:"workspace-write"}]}));
  const config={role:"controller",executorSigningPrivateKey:pair.privateKey.export({type:"pkcs8",format:"pem"}).toString(),
    executorBaseUrl:executorBase,runnerVersion:"test",environmentsFile,stateDirectory:join(root,"state"),sharedSecret:"fixture-exact-secret",
    requestBodyLimit:16384,jobDurationMs:10000};
  const controller=createRunnerServer(config);
  const base=await listen(controller);
  t.after(()=>close(controller));
  const headers={"x-codex-runner-secret":config.sharedSecret,"content-type":"application/json"};
  const request=(path,body)=>fetch(base+path,{headers,...(body?{method:"POST",body:JSON.stringify(body)}:{})});
  assert.equal("resourceExecution" in await (await request("/v1/capabilities")).json(),false);
  assert.deepEqual(await (await request("/v1/resource-capabilities")).json(),{version:1,approvalBudget:true,deliveryAcknowledgement:true,planReporting:true});
  const start=await request("/v1/jobs/resources",{environmentKey:"desk",idempotencyKey:"round-2",prompt:"Summarise revenue.",resources});
  assert.equal(start.status,202,JSON.stringify(await start.clone().json()));
  const {jobId}=await start.json(),toolPath=`/v1/jobs/${jobId}/tool`;
  let call;
  await until(async()=>{if(fixtureError)throw fixtureError;call=(await (await request(toolPath)).json()).call;return Boolean(call)},"Codex proposal was not observed");
  assert.deepEqual(call,{threadId:"thread-fixture",turnId:"turn-fixture",callId:"call-1",tool:"lookup",arguments:{id:"regional"}});
  assert.equal((await fetch(base+toolPath)).status,401);
  assert.equal((await fetch(executorBase+"/internal/v1/resource-capabilities")).status,401);
  assert.deepEqual(serverReplies,[]);
  const result={threadId:call.threadId,turnId:call.turnId,callId:call.callId,text:"verified",success:true};
  const approvalPath=`/v1/jobs/${jobId}/approval-wait`;
  const identity={threadId:call.threadId,turnId:call.turnId,callId:call.callId};
  assert.equal((await request(approvalPath,{...identity,callId:"other",until:Date.now()+2000})).status,409);
  assert.equal((await request(approvalPath,{...identity,until:Date.now()+2000})).status,200);
  assert.equal((await request(approvalPath,{...identity,until:null})).status,200);
  assert.equal((await request(toolPath,{...result,turnId:"wrong-turn"})).status,409);
  assert.equal((await request(toolPath,result)).status,200);
  let status;
  await until(async()=>{status=await (await request(`/v1/jobs/${jobId}`)).json();return status.state==="completed"},"job did not complete");
  assert.equal(status.outputText,"Revenue total is 9.");
  assert.equal(status.resourcesPrepared,true);
  assert.equal(started,1);
  assert.equal(serverReplies.length,1);
  assert.equal(refused[0].success,false);
  assert.doesNotMatch(allowedPrompt[0],/fixture-exact-secret/);
  assert.deepEqual(roots.at(-1),[]);
  await assert.rejects(stat(roots[0][0]),{code:"ENOENT"});
  const restored=createRunnerServer(config);
  const restoredBase=await listen(restored);
  t.after(()=>close(restored));
  const delivery=await (await fetch(restoredBase+`/v1/jobs/${jobId}/deliverables`,{headers})).json();
  const second=await (await fetch(restoredBase+`/v1/jobs/${jobId}/deliverables`,{headers})).json();
  assert.deepEqual(delivery,second);
  assert.deepEqual(delivery.delivery.files.map(file=>[file.filename,Buffer.from(file.base64,"base64").toString("utf8")]),
    [["summary.csv","measure,total\nrevenue,9\n"]]);
  const proof=codexDeliveryDigest(delivery.delivery);
  const acknowledge=digest=>fetch(restoredBase+`/v1/jobs/${jobId}/deliverables`,{method:"POST",headers,body:JSON.stringify({digest})});
  assert.equal((await fetch(restoredBase+`/v1/jobs/${jobId}/deliverables`,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({digest:proof}),
  })).status,401);
  assert.equal((await acknowledge("a".repeat(64))).status,409);
  assert.equal((await acknowledge(proof)).status,200);
  assert.equal((await acknowledge(proof)).status,200);
  await assert.rejects(stat(join(config.stateDirectory,`${jobId}.json.delivery`)),{code:"ENOENT"});
  assert.equal((await request("/v1/jobs/resources",{environmentKey:"desk",idempotencyKey:"resume",prompt:"p",conversationRef:jobId,resources})).status,409);
});
