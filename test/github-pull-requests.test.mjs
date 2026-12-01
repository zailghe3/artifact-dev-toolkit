import test from "node:test";import assert from "node:assert/strict";import {GitHubPullRequestClient} from "../lib/github-pull-requests.ts";
const pr=(draft=false)=>({number:7,node_id:"PR_kwDOabcdefgh",html_url:"https://github.com/example/project/pull/7",draft,state:"open",head:{ref:"adt/codex/task"},base:{ref:"main"}});
const input=draft=>({owner:"example",repo:"project",branch:"adt/codex/task",baseBranch:"main",title:"Title",body:"Body",draft,token:"secret-token"});
test("invalid mutation acknowledgements preserve their decoding cause and never repeat the request",async()=>{
 for(const [reply,cause] of [
  [()=>new Response("private raw reply",{status:201}),"response_json_invalid"],
  [()=>Response.json({...pr(),html_url:"https://private-user:private-password@github.com/example/project/pull/7"},{status:201}),"response_schema_invalid"],
 ]){
  const methods=[];
  const client=new GitHubPullRequestClient(async(_url,init)=>{methods.push(init.method);return reply()});
  await assert.rejects(client.create(input(false)),error=>{
   assert.deepEqual(error.executionEvidence,{cause,component:"github",upstreamStatus:201,outcome:"unconfirmed"});
   assert.doesNotMatch(JSON.stringify(error),/private raw reply|private-password/);
   return true;
  });
  assert.deepEqual(methods,["POST"]);
 }
});
test("an HTTP rejection after a verified PR update preserves the partial outcome",async()=>{
 const calls=[];
 const client=new GitHubPullRequestClient(async(url,init)=>{
  calls.push(init.method??"GET");
  if(String(url).endsWith("/graphql"))return new Response("private rejection",{status:403});
  return Response.json(pr(true));
 });
 await assert.rejects(client.update({...input(false),number:7}),error=>{
  assert.equal(error.executionEvidence.cause,"github_pull_request_permission_denied");
  assert.equal(error.executionEvidence.outcome,"unconfirmed");
  return true;
 });
 assert.deepEqual(calls,["GET","PATCH","POST"]);
});
test("creates ready and draft managed pull requests without leaking the token",async()=>{for(const draft of [false,true]){const calls=[],client=new GitHubPullRequestClient(async(url,init)=>{calls.push({url:String(url),init});return Response.json(pr(draft))}),result=await client.create(input(draft));assert.equal(result.draft,draft);assert.equal(JSON.parse(calls[0].init.body).draft,draft);assert.doesNotMatch(calls[0].url,/secret-token/);assert.equal(calls[0].init.headers.authorization,"Bearer secret-token")}});
test("existing matching draft state updates metadata without GraphQL",async()=>{const calls=[],client=new GitHubPullRequestClient(async(url)=>{calls.push(String(url));return Response.json(String(url).includes("?state=")?[pr(true)]:pr(true))});const result=await client.createOrUpdate(input(true));assert.equal(result.created,false);assert.equal(result.pullRequest.draft,true);assert.equal(calls.filter(url=>url.endsWith("/graphql")).length,0)});
test("transitions draft to ready and ready to draft with supported GraphQL mutations",async()=>{for(const [before,desired,mutation] of [[true,false,"markPullRequestReadyForReview"],[false,true,"convertPullRequestToDraft"]]){let call=0,graphql="";const client=new GitHubPullRequestClient(async(url,init)=>{if(String(url).endsWith("/graphql")){graphql=JSON.parse(init.body).query;return Response.json({data:{[mutation]:{pullRequest:{id:"PR_kwDOabcdefgh",isDraft:desired}}}})}return Response.json(call++===0?[pr(before)]:pr(before))});const result=await client.createOrUpdate(input(desired));assert.equal(result.pullRequest.draft,desired);assert.match(graphql,new RegExp(mutation));assert.doesNotMatch(graphql,/draft\s*:/)}});
test("rejects unrelated heads and maps bounded GitHub failures",async()=>{const client=new GitHubPullRequestClient(async()=>new Response("token secret",{status:403}));await assert.rejects(client.create({...input(false),branch:"feature/untrusted"}),/github_pull_request_not_found/);await assert.rejects(client.create(input(false)),error=>error.message==="github_pull_request_permission_denied"&&!error.message.includes("secret"));for(const [status,reason] of [[429,"rate_limited"],[500,"temporarily_unavailable"]])await assert.rejects(new GitHubPullRequestClient(async()=>new Response("private",{status})).create(input(false)),new RegExp(reason))});
test("malformed GraphQL transition responses fail safely",async()=>{let call=0;const client=new GitHubPullRequestClient(async(url)=>String(url).endsWith("/graphql")?Response.json({data:{markPullRequestReadyForReview:{pullRequest:{id:"wrong",isDraft:false}}}}):Response.json(call++===0?[pr(true)]:pr(true)));await assert.rejects(client.createOrUpdate(input(false)),/malformed_response/)});
