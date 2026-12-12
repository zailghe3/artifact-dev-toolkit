import assert from "node:assert/strict";
import test from "node:test";
import {createServer} from "node:http";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {spawn} from "node:child_process";
import {join} from "node:path";
import {tmpdir} from "node:os";
import {StdioAppServerClient,executorCodexConfigOverrides} from "../dist/app-server-client.js";
const binary=process.env.ADT_TEST_CODEX_BINARY;
test("The packaged Codex App Server discovers admitted Skills and returns correlated dynamic tool results",{
  skip:!binary&&"Set ADT_TEST_CODEX_BINARY to the packaged GNU Codex executable",
  timeout:30_000,
},async()=>{
  const dir=await mkdtemp(join(tmpdir(),"adt-codex-wire-"));
  const home=join(dir,"home");
  const cwd=join(dir,"work");
  const skillRoot=join(dir,"skills"),skill=join(skillRoot,"revenue");
  let count=0;
  const inputs=[];
  const host=createServer(async (req,res)=>{
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    if(!req.url.endsWith("/responses")){
      res.writeHead(404).end();return;
    }
    const input=JSON.parse(Buffer.concat(chunks));
    inputs.push(input);
    const n=++count,responseId="response_"+n;
    const item=n%2===1?{type:"function_call",id:`function_${n}`,name:"lookup",call_id:`call_real_${n}`,arguments:'{"query":"regional"}',status:"completed"}:
      {type:"message",id:`msg_${n}`,role:"assistant",status:"completed",content:[{type:"output_text",text:"Verified the requested dataset.",annotations:[]}]};
    const response={id:responseId,object:"response",status:"completed",output:[item],usage:{input_tokens:40,output_tokens:30,total_tokens:70}};
    res.writeHead(200,{"content-type":"text/event-stream"});
    for(const event of [{type:"response.created",response:{...response,status:"in_progress",output:[]}},
      {type:"response.output_item.added",output_index:0,item},
      {type:"response.output_item.done",output_index:0,item},
      {type:"response.completed",response}])res.write("data: "+JSON.stringify(event)+"\n\n");
    res.end();
  });
  await new Promise(resolve=>host.listen(0,"127.0.0.1",resolve));
  await mkdir(home);await mkdir(cwd);await mkdir(skill,{recursive:true});
  await writeFile(join(skill,"SKILL.md"),"---\nname: revenue\ndescription: Summarise an admitted revenue dataset.\n---\nUse the authoritative labels.");
  await writeFile(join(home,"config.toml"),`model = "gpt-5"
model_provider = "fixture"
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:${host.address().port}/v1"
wire_api = "responses"
  `);
  const app=new StdioAppServerClient(binary,"test",8000,
    (command,args,options)=>spawn(command,args,{...options,env:{...process.env,CODEX_HOME:home}}),52_000,2_000,executorCodexConfigOverrides({PATH:"/usr/bin:/bin"}));
  const found=[];
  try{
    for(const explicit of [true,false]){
      const result=await app.runWorkflowTurn({cwd,sandbox:"danger-full-access",prompt:"Summarise revenue.",model:"gpt-5",
        resources:{version:1,limits:{totalTokens:1000,activeMs:60000},skills:[],inputs:[],deliverables:false,
          tools:[{name:"lookup",description:"Look up the verified region",inputSchema:{type:"object",properties:{query:{type:"string"}},required:["query"]}}]},
        resourceContext:{skills:skillRoot,selected:explicit?[{type:"skill",name:"revenue",path:join(skill,"SKILL.md")}]:[]},
        onToolCall:async call=>{found.push(call);return {...call,text:explicit?"verified data":"rejected by ADT",success:explicit}}});
      assert.equal(result.ok,true,JSON.stringify(result));
      assert.equal(result.outputText,"Verified the requested dataset.");
      assert.deepEqual(found.at(-1).arguments,{query:"regional"});
      assert.match(JSON.stringify(inputs.at(-2)),explicit?/Use the authoritative labels/:/Summarise an admitted revenue dataset/);
      assert.match(JSON.stringify(inputs.at(-1)),explicit?/verified data/:/rejected by ADT/);
    }
    assert.equal(found.length,2);
  }finally{
    await app.close();
    await new Promise(resolve=>host.close(resolve));
    // Codex can finish a background Git write while its temporary home is being removed.
    await rm(dir,{recursive:true,force:true,maxRetries:8,retryDelay:150});
  }
});
