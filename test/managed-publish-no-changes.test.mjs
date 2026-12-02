import test from 'node:test';
import assert from 'node:assert/strict';
import {publishManagedPullRequest,resolvePriorManagedPublication} from '../lib/managed-pull-request-publication.ts';
import {GitHubPullRequestClient} from '../lib/github-pull-requests.ts';
import {RepositoryBrokerError} from '../adt-runtime/src/runtime-control-contract.ts';

const runId='123e4567-e89b-42d3-a456-426614174000',artifactContext={repositoryId:1,installationId:2,owner:'zailghe3',repository:'fpo-artifacts',branch:'main'},context={environmentKey:'managed',managed:true,repositoryId:42,installationId:7,owner:'example',repository:'project',baseBranch:'main'},access={owner:'zailghe3',repo:'fpo-artifacts',repositoryId:1,installationId:2};
function detail(continuation){return{run:{id:runId,repositoryContext:artifactContext,managedCodeRepositoryContexts:{agent:context},agentSnapshots:{agent:{adapterOptions:{environmentKey:'managed',managedGit:true,...(continuation?{continueFrom:continuation}:{})}}},connectionSnapshots:{connection:{adapter:'codex-runner'}}},attempts:[{stepId:'source',status:'succeeded',iteration:1,providerTaskId:'runner-job',agentId:'agent',connectionKey:'connection'}]}}
function database(prior){const writes=[];return{writes,prepare(sql){return{bind(...values){return{first:async()=>sql.startsWith('SELECT ')?prior:undefined,run:async()=>{writes.push({sql,values});return{success:true}}}}}}}}
const prior={repository_id:42,installation_id:7,owner:'example',repository:'project',base_branch:'main',head_branch:'adt/codex/existing',commit_sha:'a'.repeat(40),pull_request_number:9,pull_request_url:'https://github.com/example/project/pull/9',draft:1,publication_created:1,state:'open'};
function harness({changed,continuation=false,contents='write'}){const capabilities=[],prCalls=[],runnerCalls=[],db=database(continuation?prior:undefined),commit=changed?'b'.repeat(40):continuation?'a'.repeat(40):'c'.repeat(40),runnerGateway={publish:async input=>{runnerCalls.push(input);return({changed,repository:{owner:'example',repo:'project'},baseBranch:'main',branch:continuation?prior.head_branch:`adt/codex/${input.taskId}`,commitSha:commit})}},pullRequest=input=>{prCalls.push(input);return{number:input.number??10,url:`https://github.com/example/project/pull/${input.number??10}`,branch:input.branch,baseBranch:'main',draft:input.draft,state:'open'}},pullRequestClient={createOrUpdate:async input=>({created:true,pullRequest:pullRequest(input)}),update:async input=>pullRequest(input)},credentialProvider=async capability=>{capabilities.push(capability);return{token:`${capability}-token`,permissions:capability==='write'?(contents?{contents}:{}):{pullRequests:'write'}}};return{capabilities,prCalls,runnerCalls,db,commit,input:{detail:detail(continuation?{runId:'prior-run',publishNodeId:'prior-publish'}:undefined),stepId:'source',associationStepId:'publish',title:'Updated title',body:'Updated body',draft:false,access,database:db,runner:{baseUrl:'https://runner.invalid',accessClientId:'id',accessClientSecret:'secret',sharedSecret:'shared'},credentialProvider,runnerGateway,pullRequestClient}}}

test('a new unchanged task fails before any pull-request credential, API mutation, or association',async()=>{const h=harness({changed:false});await assert.rejects(publishManagedPullRequest(h.input),/managed_task_has_no_changes/);assert.deepEqual(h.capabilities,['write']);assert.equal(h.prCalls.length,0);assert.equal(h.db.writes.length,0)});
test('a changed new task pushes and creates its deterministic pull request',async()=>{const h=harness({changed:true}),result=await publishManagedPullRequest(h.input);assert.deepEqual(h.capabilities,['write','pull_requests']);assert.equal(h.prCalls.length,1);assert.equal(result.created,true);assert.equal(result.commitSha,h.commit);assert.equal(h.db.writes.length,1);assert.deepEqual(h.runnerCalls[0].expectedRepository,{owner:'example',repo:'project',baseBranch:'main'})});
test('an unchanged continuation updates the same PR metadata without creating another branch or PR',async()=>{const h=harness({changed:false,continuation:true}),result=await publishManagedPullRequest(h.input);assert.deepEqual(h.capabilities,['write','pull_requests']);assert.equal(h.prCalls.length,1);assert.equal(h.prCalls[0].branch,prior.head_branch);assert.equal(result.number,prior.pull_request_number);assert.equal(result.created,false);assert.equal(result.commitSha,prior.commit_sha);assert.equal(h.db.writes.length,1)});
test('a changed continuation advances the same branch and updates the same PR',async()=>{const h=harness({changed:true,continuation:true}),result=await publishManagedPullRequest(h.input);assert.equal(h.prCalls[0].branch,prior.head_branch);assert.equal(result.number,prior.pull_request_number);assert.equal(result.created,false);assert.equal(result.commitSha,h.commit)});


test('managed publication validates the returned Contents grant before Runner publication',async()=>{
 for(const contents of ['read',undefined]){const h=harness({changed:true,contents}),marker='credential-private-marker',logs=[],original=console.info;h.input.credentialProvider=async capability=>({token:marker,permissions:capability==='write'?(contents?{contents}:{}):{pullRequests:'write'}});console.info=value=>logs.push(String(value));try{await assert.rejects(publishManagedPullRequest(h.input),/managed_publication_write_permission_missing/)}finally{console.info=original}assert.equal(h.runnerCalls.length,0);assert.deepEqual(logs.map(JSON.parse),[{event:'managed_publication_write_credential',grantedContentsPermission:contents??'missing'}]);assert.doesNotMatch(logs.join('\n'),new RegExp(marker))}
});

test('credential failure after a verified branch push requires publication reconciliation',async()=>{
 const h=harness({changed:true});
 const credentialProvider=h.input.credentialProvider;
 h.input.credentialProvider=async kind=>{
  if(kind==='pull_requests')throw new RepositoryBrokerError('github_broker_unavailable','github_dns_failure','r'.repeat(32));
  return credentialProvider(kind);
 };
 await assert.rejects(publishManagedPullRequest(h.input),error=>{
  assert.equal(error.code,'provider_publish_ambiguous');
  assert.equal(error.diagnostic.outcome,'unconfirmed');
  assert.equal(error.executionEvidence.cause,'github_dns_failure');
  return true;
 });
 assert.equal(h.runnerCalls.length,1);
 assert.equal(h.prCalls.length,0);
 assert.equal(h.db.writes.length,0);
});

function blockContinuationHarness(targetJob,sourceJob,sourceStep='a',targetStep='b',commit='d'.repeat(40)){const h=harness({changed:true}),sourceIdentity={runId,stepId:sourceStep,activationId:`visit-${sourceStep}`,iteration:1,attempt:1},source={runId,stepId:sourceStep,graphActivationId:`visit-${sourceStep}`,status:'succeeded',iteration:1,attempt:1,providerTaskId:sourceJob,agentId:'agent',connectionKey:'connection',providerPollCount:0},target={runId,stepId:targetStep,graphActivationId:`visit-${targetStep}`,status:'succeeded',iteration:1,attempt:1,providerTaskId:targetJob,agentId:'agent',connectionKey:'connection',providerPollCount:0,conversationSource:sourceIdentity},row={...prior,runner_job_id:sourceJob,repository_task_id:'prior-task',publication_created:0};h.input.detail={...h.input.detail,attempts:[source,target]};h.input.stepId=targetStep;h.input.database=database(row);h.db=h.input.database;h.input.runnerGateway={publish:async input=>{h.runnerCalls.push(input);return{changed:true,repository:{owner:'example',repo:'project'},baseBranch:'main',branch:prior.head_branch,commitSha:commit}}};return h}
test('block conversation publication updates its bound source PR and records the follow-up job',async()=>{const h=blockContinuationHarness('b'.repeat(48),'a'.repeat(48)),result=await publishManagedPullRequest(h.input),write=h.db.writes[0].values;assert.equal(result.number,prior.pull_request_number);assert.equal(result.branch,prior.head_branch);assert.equal(result.created,false);assert.equal(write[2],'b'.repeat(48));assert.equal(write[9],prior.head_branch);assert.equal(write[11],prior.pull_request_number)});
test('successive block continuations keep one branch and PR while advancing commits',async()=>{const b=blockContinuationHarness('b'.repeat(48),'a'.repeat(48),'a','b','2'.repeat(40)),p2=await publishManagedPullRequest(b.input),c=blockContinuationHarness('c'.repeat(48),'b'.repeat(48),'b','c','3'.repeat(40));c.input.database=database({...prior,runner_job_id:'b'.repeat(48),repository_task_id:'task-b',commit_sha:p2.commitSha,publication_created:0});c.db=c.input.database;const p3=await publishManagedPullRequest(c.input);assert.equal(p2.number,p3.number);assert.equal(p2.branch,p3.branch);assert.equal(p2.commitSha,'2'.repeat(40));assert.equal(p3.commitSha,'3'.repeat(40));assert.equal(c.db.writes[0].values[2],'c'.repeat(48))});

test('one Publish association follows the latest loop visit for recovery and continuation',async()=>{
 const columns=['run_id','step_id','runner_job_id','repository_task_id','repository_id','installation_id','owner','repository','base_branch','head_branch','commit_sha','pull_request_number','pull_request_url','draft','publication_created','state','created_at','updated_at'];
 const table=new Map(),writes=[];
 const db={writes,prepare(sql){let values=[];return{
  bind(...next){values=next;return this},
  async first(){if(sql.includes('runner_job_id=?'))return [...table.values()].find(row=>row.run_id===values[0]&&row.runner_job_id===values[1]);return table.get(`${values[0]}:${values[1]}`)},
  async run(){const incoming=Object.fromEntries(columns.map((name,index)=>[name,values[index]])),key=`${incoming.run_id}:${incoming.step_id}`,existing=table.get(key);if(existing){const updated={...existing};for(const field of sql.split('DO UPDATE SET ')[1].split(',').map(part=>part.trim().split('=')[0]))updated[field]=incoming[field];table.set(key,updated)}else table.set(key,incoming);writes.push({sql,values});return{success:true}}
 }}};
 const jobs=['1'.repeat(48),'2'.repeat(48),'3'.repeat(48)],commits=['1'.repeat(40),'2'.repeat(40),'3'.repeat(40)],attempts=[],runnerCalls=[],prCalls=[];
 const agent={id:'agent',adapterOptions:{environmentKey:'managed',managedGit:true}},baseRun={id:runId,repositoryContext:artifactContext,managedCodeRepositoryContexts:{agent:context},agentSnapshots:{agent},connectionSnapshots:{connection:{adapter:'codex-runner'}}},identity=value=>({runId,stepId:'b',activationId:`visit-${value.iteration}`,iteration:value.iteration,attempt:1});
 const publish=async iteration=>{const previous=attempts.at(-1),current={runId,stepId:'b',graphActivationId:`visit-${iteration}`,status:'succeeded',iteration,attempt:1,providerTaskId:jobs[iteration-1],agentId:'agent',connectionKey:'connection',providerPollCount:0,...(previous?{conversationSource:identity(previous)}:{})};attempts.push(current);const detail={run:baseRun,attempts:[...attempts]},result=await publishManagedPullRequest({detail,stepId:'b',associationStepId:'publish-loop',title:'Loop update',body:'body',draft:false,access,database:db,runner:{baseUrl:'https://runner.invalid',accessClientId:'id',accessClientSecret:'secret',sharedSecret:'shared'},credentialProvider:async capability=>({token:`${capability}-token`,permissions:capability==='write'?{contents:'write'}:{pullRequests:'write'}}),runnerGateway:{publish:async input=>{runnerCalls.push(input);return{changed:true,repository:{owner:'example',repo:'project'},baseBranch:'main',branch:previous?table.get(`${runId}:publish-loop`).head_branch:`adt/codex/${input.taskId}`,commitSha:commits[iteration-1]}}},pullRequestClient:{createOrUpdate:async input=>({created:true,pullRequest:{number:19,url:'https://github.com/example/project/pull/19',branch:input.branch,baseBranch:'main',draft:false,state:'open'}}),update:async input=>{prCalls.push(input);return{number:19,url:'https://github.com/example/project/pull/19',branch:input.branch,baseBranch:'main',draft:false,state:'open'}}}});return{current,detail,result}};
 const first=await publish(1),second=await publish(2),row=table.get(`${runId}:publish-loop`);assert.equal(row.runner_job_id,jobs[1]);assert.equal(row.repository_task_id,runnerCalls[1].taskId);assert.equal(row.head_branch,first.result.branch);assert.equal(row.pull_request_number,19);assert.equal(row.commit_sha,commits[1]);assert.equal(row.publication_created,0);assert.deepEqual([row.repository_id,row.installation_id,row.owner,row.repository,row.base_branch],[42,7,'example','project','main']);
 const {reconcileManagedPullRequestAssociation}=await import('../lib/workflow-worker-runtime.ts'),recovered=await reconcileManagedPullRequestAssociation(db,second.detail,'publish-loop','b');assert.equal(JSON.parse(recovered.outputText).commitSha,commits[1]);assert.equal(runnerCalls.length,2);
 const downstream={runId,stepId:'c',graphActivationId:'visit-c',status:'pending',iteration:1,attempt:1,agentId:'agent',connectionKey:'connection',providerPollCount:0,conversationSource:identity(second.current)},continuation=await resolvePriorManagedPublication({detail:{run:baseRun,attempts:[...attempts,downstream]},attempt:downstream,context,database:db});assert.equal(continuation.runner_job_id,jobs[1]);assert.equal(continuation.head_branch,first.result.branch);assert.equal(continuation.pull_request_number,19);
 await publish(3);const latest=table.get(`${runId}:publish-loop`);assert.equal(latest.runner_job_id,jobs[2]);assert.equal(latest.repository_task_id,runnerCalls[2].taskId);assert.equal(latest.head_branch,first.result.branch);assert.equal(latest.pull_request_number,19);assert.equal(latest.commit_sha,commits[2]);assert.equal(latest.publication_created,0);assert.equal(prCalls.length,2)
});

test('managed publish distinguishes a missing prior publication from a missing bound conversation',async()=>{
 const priorMissing=harness({changed:true,continuation:true});
 priorMissing.input.database=database();
 await assert.rejects(publishManagedPullRequest(priorMissing.input),{message:'invalid_managed_continuation'});

 const conversationMissing=harness({changed:true});
 conversationMissing.input.detail.attempts[0].conversationSource={runId,stepId:'missing',iteration:1,attempt:1};
 await assert.rejects(publishManagedPullRequest(conversationMissing.input),{message:'conversation_unavailable'});
 for(const h of [priorMissing,conversationMissing]){
  assert.deepEqual(h.capabilities,[]);
  assert.equal(h.runnerCalls.length,0);
  assert.equal(h.prCalls.length,0);
 }
});

test('managed publish propagates only the classified GitHub pull request error',async()=>{
 for(const [status,category] of [[403,'permission_denied'],[404,'not_found'],[409,'conflict'],[429,'rate_limited'],[503,'temporarily_unavailable'],[200,'malformed_response']]){
  const h=harness({changed:true});
  h.input.pullRequestClient=new GitHubPullRequestClient(async()=>new Response('private upstream pull request response',{status}));
  await assert.rejects(publishManagedPullRequest(h.input),error=>{
   assert.equal(error.code,'provider_publish_ambiguous');
   assert.equal(error.executionEvidence.cause,status===200?'response_json_invalid':`github_pull_request_${category}`);
   assert.equal(error.executionEvidence.upstreamStatus,status);
   assert.doesNotMatch(JSON.stringify(error),/private upstream pull request response/);
   return true;
  });
  assert.equal(h.db.writes.length,0);
 }
});

test('managed publish keeps unverified Runner service access failures uncertain',async()=>{
 for(const status of [401,403]){
  const h=harness({changed:true});
  delete h.input.runnerGateway;
  h.input.fetcher=async url=>{
   assert.equal(url.pathname,'/v1/repositories/publish');
   return new Response('private Runner response',{status});
  };
  await assert.rejects(publishManagedPullRequest(h.input),error=>
   error.code==="provider_publish_ambiguous"&&error.diagnostic.transport.httpStatus===status&&
   error.diagnostic.outcome==="unconfirmed"&&!JSON.stringify(error).includes("private Runner response"));
  assert.deepEqual(h.capabilities,['write']);
  assert.equal(h.prCalls.length,0);
  assert.equal(h.db.writes.length,0);
 }
});

test('managed publication validates its Runner receipt over the Swarm transport and preserves unknown outcomes', async () => {
 for (const lost of [false, true]) {
  const h = harness({ changed: true });
  delete h.input.runnerGateway;
  h.input.runner = { ...h.input.runner, baseUrl: 'http://codex-runner-controller:8789', transport: 'swarm-internal' };
  let writes = 0;
  h.input.runnerFetcher = async (url, init) => {
   writes++;
   assert.equal(String(url), 'http://codex-runner-controller:8789/v1/repositories/publish');
   assert.equal(init.method, 'POST');
   assert.equal(init.redirect, 'manual');
   const headers = new Headers(init.headers);
   assert.equal(headers.get('x-codex-runner-secret'), 'shared');
   assert.equal(headers.has('cf-access-client-id') || headers.has('cf-access-client-secret'), false);
   const request = JSON.parse(init.body);
   assert.deepEqual(request.expectedRepository, { owner: 'example', repo: 'project', baseBranch: 'main' });
   assert.equal(request.credential, 'write-token');
   if (lost) throw new TypeError('private response lost after push');
   return Response.json({ changed: true, repository: { owner: 'example', repo: 'project' }, baseBranch: 'main',
    branch: `adt/codex/${request.taskId}`, commitSha: h.commit });
  };
  if (lost) {
   await assert.rejects(publishManagedPullRequest(h.input), error => {
    assert.equal(error.code, 'provider_publish_ambiguous');
    assert.doesNotMatch(JSON.stringify(error), /private response|write-token/);
    return true;
   });
   assert.equal(h.prCalls.length + h.db.writes.length, 0);
  } else {
   const publication = await publishManagedPullRequest(h.input);
   assert.equal(publication.commitSha, h.commit);
   assert.equal(h.prCalls.length, 1);
   assert.equal(h.db.writes.length, 1);
  }
  assert.equal(writes, 1);
 }
});
