import test from 'node:test';
import assert from 'node:assert/strict';
import {GitHubWorkflowDefinitionRepository,InMemoryWorkflowDefinitionRepository} from '../lib/workflow-definition-repository.ts';
import {agentDefinitionSchema,validateAgentForConnection} from '../lib/workflow-definitions.ts';

const agents=[
 {schemaVersion:2,id:'openai-agent',name:'OpenAI agent',description:'',status:'draft',prompt:{source:'custom',text:'Respond carefully.'},connectionKey:'openai-primary',adapterOptions:{reasoningEffort:'medium',verbosity:'medium'}},
 {schemaVersion:2,id:'deterministic-agent',name:'Deterministic agent',description:'',status:'draft',prompt:{source:'custom',text:'Respond predictably.'},connectionKey:'deterministic-test'},
 {schemaVersion:2,id:'codex-agent',name:'Codex agent',description:'',status:'draft',prompt:{source:'custom',text:'Work in the environment.'},connectionKey:'codex-cloud-primary',adapterOptions:{environmentKey:'adt-development'}},
 {schemaVersion:2,id:'framer',name:'framer',description:'',status:'draft',prompt:{source:'artifact',artifactId:'role-narrative-framer'},connectionKey:'openai-primary',adapterOptions:{}},
];
const normalized=agent=>({schemaVersion:2,id:agent.id,name:agent.name,description:agent.description,status:agent.status,connectionKey:agent.connectionKey,...(agent.adapterOptions?{adapterOptions:agent.adapterOptions}:{}),prompt:agent.prompt,masterPrompt:agent.prompt.source==='custom'?agent.prompt.text:''});

function gitFixture(){
 const files=new Map(),mutations=[];
 const request=async(path,init)=>{
  if((path==='/contents/_adt/agents'||path==='/contents/_adt/workflows'||path==='/contents/agents'||path==='/contents/workflows')&&!init?.method){const root=path.slice('/contents/'.length);return Response.json([...files].filter(([name])=>name.startsWith(`${root}/`)).map(([name])=>({name:name.split('/').at(-1),path:name})));}
  const name=path.replace('/contents/','');
  if(!init?.method){const file=files.get(name);return file?Response.json(file):new Response(null,{status:404});}
  mutations.push({name,method:init.method,body:JSON.parse(init.body)});
  if(init.method==='DELETE'){const body=JSON.parse(init.body),file=files.get(name);if(!file)return new Response(null,{status:404});if(file.sha!==body.sha)return new Response(null,{status:409});files.delete(name);return Response.json({});}
  const body=JSON.parse(init.body),existing=files.get(name);if((existing&&body.sha!==existing.sha)||(!existing&&body.sha))return new Response(null,{status:409});const file={content:body.content,sha:`sha-${mutations.length}`};files.set(name,file);return Response.json({content:{sha:file.sha}});
 };
 return {files,mutations,repository:new GitHubWorkflowDefinitionRepository(request)};
}
const stored=value=>({content:Buffer.from(JSON.stringify(value)).toString('base64'),sha:`sha-${value.id}`});

test('Git-backed Agent definitions round-trip connection keys independently of adapter names',async()=>{
 const {files,repository}=gitFixture();
 for(const agent of agents){
  const created=await repository.createAgent(agent);
  assert.deepEqual(created.definition,normalized(agent));
  const file=files.get(`agents/${agent.id}.agent.json`);
  const persisted=Buffer.from(file.content,'base64').toString('utf8');
  assert.match(persisted,/"prompt"/);assert.doesNotMatch(persisted,/masterPrompt/);
  assert.deepEqual((await repository.getAgent(agent.id)).definition,normalized(agent));
 }
 const listed=await repository.listAgents();
 assert.deepEqual(listed.map(item=>item.definition),agents.map(normalized));
});

test('in-memory Agent definitions apply the same structural-only persistence rule',async()=>{
 const repository=new InMemoryWorkflowDefinitionRepository();
 for(const agent of agents)assert.deepEqual((await repository.createAgent(agent)).definition,normalized(agent));
 assert.deepEqual((await repository.listAgents()).map(item=>item.definition),agents.map(normalized));
});

test('validated custom and Artifact Agents create and update without re-validating hydrated fields',async()=>{
 for(const make of [()=>new InMemoryWorkflowDefinitionRepository(),()=>gitFixture().repository])for(const raw of [agents[1],agents[3]]){
  const repository=make(),validated=validateAgentForConnection(agentDefinitionSchema.parse(raw),{adapter:'openai-responses',defaultModel:'gpt-5-nano'}),created=await repository.createAgent(validated);
  assert.deepEqual(created.definition.prompt,raw.prompt);assert.equal(created.definition.masterPrompt,raw.prompt.source==='custom'?raw.prompt.text:'');
  await assert.rejects(repository.updateAgent({...validated,name:'stale'},'stale-sha'),/changed/);
  const updated=await repository.updateAgent({...validated,name:`${raw.name} updated`},created.fileSha);
  assert.equal(updated.definition.name,`${raw.name} updated`);assert.deepEqual(updated.definition.prompt,raw.prompt);
 }
});

const workflow={schemaVersion:2,id:'review-flow',name:'Review flow',description:'',status:'draft',nodes:[{id:'step-1',blockType:'agent',blockVersion:1,config:{agentId:'openai-agent'}}],edges:[],limits:{maxStepExecutions:1}};

test('Git-backed definitions delete only the exact file at the expected revision',async()=>{
 const {files,repository}=gitFixture(),agent=await repository.createAgent(agents[1]),createdWorkflow=await repository.createWorkflow(workflow);
 await assert.rejects(repository.deleteAgent(agents[1].id,'stale-sha'),/changed/);assert.ok(files.has('agents/deterministic-agent.agent.json'));
 await repository.deleteAgent(agents[1].id,agent.fileSha);assert.equal(await repository.getAgent(agents[1].id),undefined);assert.ok(files.has('workflows/review-flow.workflow.json'));
 await assert.rejects(repository.deleteWorkflow(workflow.id,'stale-sha'),/changed/);await repository.deleteWorkflow(workflow.id,createdWorkflow.fileSha);assert.equal(await repository.getWorkflow(workflow.id),undefined);
});

test('in-memory definitions enforce optimistic revisions when deleting',async()=>{
 const repository=new InMemoryWorkflowDefinitionRepository(),agent=await repository.createAgent(agents[1]),createdWorkflow=await repository.createWorkflow(workflow);
 await assert.rejects(repository.deleteAgent(agents[1].id,'stale-sha'),/changed/);assert.ok(await repository.getAgent(agents[1].id));
 await repository.deleteAgent(agents[1].id,agent.fileSha);assert.equal(await repository.getAgent(agents[1].id),undefined);assert.ok(await repository.getWorkflow(workflow.id));
 await assert.rejects(repository.deleteWorkflow(workflow.id,'stale-sha'),/changed/);await repository.deleteWorkflow(workflow.id,createdWorkflow.fileSha);assert.equal(await repository.getWorkflow(workflow.id),undefined);
});

test('referenced Agents cannot be deleted and definitions remain unchanged',async()=>{
 for(const make of [()=>new InMemoryWorkflowDefinitionRepository(),()=>gitFixture().repository]){
  const repository=make(),agent=await repository.createAgent(agents[0]),createdWorkflow=await repository.createWorkflow(workflow);
  await assert.rejects(repository.deleteAgent(agents[0].id,agent.fileSha),/agent_in_use/);
  assert.deepEqual((await repository.getAgent(agents[0].id)).definition,normalized(agents[0]));
  assert.deepEqual(await repository.getWorkflow(workflow.id),createdWorkflow);
 }
});


test("GitHub definition failures distinguish provider rejection, decoding and an uncertain write receipt", async () => {
 const privateValue="synthetic-private-github-definition";
 const served=(fixture)=>new GitHubWorkflowDefinitionRepository(async(_path,init)=>{
  assert.equal(init.redirect,"manual");
  return fixture(init.method);
 });
 for(const [respond,cause,status] of [
  [()=>new Response(privateValue,{status:429}),"http_rejected",429],
  [()=>new Response(privateValue),"response_json_invalid",200],
  [()=>Response.json({data:privateValue}),"response_schema_invalid",200],
 ]){
  await assert.rejects(served(respond).listAgents(),error=>{
   assert.equal(error.code,"definition_repository_unavailable");
   assert.deepEqual(error.executionEvidence,{component:"github",operation:"repository_definition_read",cause,upstreamStatus:status});
   assert.doesNotMatch(JSON.stringify(error),new RegExp(privateValue));
   return true;
  });
 }
 let writes=0;
 const repository=served(method=>{
  if(method==="PUT"){writes++;return Response.json({unexpected:privateValue});}
  return Response.json([]);
 });
 await assert.rejects(repository.createAgent(agents[0]),error=>{
  assert.deepEqual(error.executionEvidence,{component:"github",operation:"repository_definition_write",
   cause:"response_schema_invalid",upstreamStatus:200,outcome:"unconfirmed"});
  assert.doesNotMatch(JSON.stringify(error),new RegExp(privateValue));
  return true;
 });
 assert.equal(writes,1);
});

test("a declared specialist lookup reads only its canonical Git definition",async()=>{
 const paths=[];
 const repository=new GitHubWorkflowDefinitionRepository(async path=>{
  paths.push(path);
  return Response.json(stored(agents[0]));
 });
 const revision=await repository.getTeamAgent(agents[0].id);
 assert.equal(revision.fileSha,`sha-${agents[0].id}`);
 assert.deepEqual(paths,["/contents/agents/openai-agent.agent.json"]);
});
