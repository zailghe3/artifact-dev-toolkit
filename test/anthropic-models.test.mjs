import test from 'node:test';import assert from 'node:assert/strict';
import {ANTHROPIC_API_VERSION,ANTHROPIC_MODELS_URL,listAnthropicModels,validateAnthropicModel} from '../lib/anthropic-models.ts';
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
test('lists Anthropic models with production authentication, pagination, order, and deduplication',async()=>{const requests=[];const models=await listAnthropicModels('private-key',undefined,async(url,init)=>{requests.push({url:String(url),headers:new Headers(init.headers)});return requests.length===1?json({data:[{id:'claude-b'},{id:'claude-a'}],has_more:true,last_id:'claude-a'}):json({data:[{id:'claude-a'},{id:'claude-c'}],has_more:false,last_id:'claude-c'})});assert.deepEqual(models,['claude-b','claude-a','claude-c']);assert.match(requests[0].url,new RegExp(`^${ANTHROPIC_MODELS_URL.replaceAll('.','\\.')}`));assert.match(requests[1].url,/after_id=claude-a/);assert.equal(requests[0].headers.get('authorization'),'Bearer private-key');assert.equal(requests[0].headers.get('anthropic-version'),ANTHROPIC_API_VERSION);assert.equal(JSON.stringify(models).includes('private-key'),false)});
test('model listing fails closed for malformed and looping pagination',async()=>{for(const body of [{}, {data:[{}],has_more:false},{data:[],has_more:true,last_id:'same'}])await assert.rejects(listAnthropicModels('secret',undefined,async()=>json(body)),error=>error.code==='malformed_response'&&!error.message.includes('secret'));let calls=0;await assert.rejects(listAnthropicModels('secret',undefined,async()=>{calls++;return json({data:[{id:`claude-${calls}`}],has_more:true,last_id:`cursor-${calls}`})}),error=>error.code==='malformed_response');assert.equal(calls,10)});
test('validates one encoded model and maps safe failures',async()=>{let url;await validateAnthropicModel('key','claude/model',undefined,async(value)=>{url=String(value);return json({id:'claude/model'})});assert.equal(url,`${ANTHROPIC_MODELS_URL}/claude%2Fmodel`);for(const [status,code] of [[404,'model_unavailable'],[401,'authentication_failed'],[403,'permission_denied'],[429,'rate_limited'],[500,'provider_unavailable'],[529,'provider_unavailable'],[400,'provider_rejected']])await assert.rejects(validateAnthropicModel('secret','claude',undefined,async()=>json({error:{message:'private'}},status)),error=>error.code===code&&!error.message.includes('private'));await validateAnthropicModel('key','claude-alias',undefined,async()=>json({type:'model',id:'claude-snapshot'}));await assert.rejects(validateAnthropicModel('key','expected',undefined,async()=>json({id:42})),error=>error.code==='malformed_response')});

test('workspace selection is consistent across model listing and validation and omitted when absent',async()=>{const headers=[];const fetcher=async(_url,init)=>{headers.push(new Headers(init.headers));return headers.length===1?json({data:[],has_more:false}):json({id:'claude'})};await listAnthropicModels('key',{workspaceId:'wrkspc_team'},fetcher);await validateAnthropicModel('key','claude',{workspaceId:'wrkspc_team'},fetcher);assert.deepEqual(headers.map(value=>value.get('anthropic-workspace-id')),['wrkspc_team','wrkspc_team']);let absent;await listAnthropicModels('key',undefined,async(_url,init)=>{absent=new Headers(init.headers);return json({data:[],has_more:false})});assert.equal(absent.get('anthropic-workspace-id'),null)})

test('Anthropic discovery distinguishes transport, HTTP and response decoding failures', async () => {
  const cases = [
    [async () => { throw new TypeError('private-input', { cause: { code: 'ENOTFOUND' } }); }, 'provider_unavailable', 'dns_failure', undefined],
    [async () => new Response('private-upstream-body', { status: 429 }), 'rate_limited', 'http_rejected', 429],
    [async () => new Response('private-upstream-body'), 'malformed_response', 'response_json_invalid', 200],
    [async () => Response.json({ data: 'private-upstream-body' }), 'malformed_response', 'response_schema_invalid', 200],
    [async () => new Response(new ReadableStream({ start(body) { body.error(new Error('private-upstream-body')); } })),
      'malformed_response', 'response_body_unreadable', 200],
  ];
  for (const [fetcher, code, cause, status] of cases) {
    await assert.rejects(listAnthropicModels('private-token', undefined, fetcher), error => {
      assert.equal(error.code, code);
      assert.equal(error.executionEvidence.cause, cause);
      assert.equal(error.executionEvidence.operation, 'provider_discovery');
      assert.equal(error.executionEvidence.upstreamStatus, status);
      assert.doesNotMatch(JSON.stringify(error), /private-/);
      return true;
    });
  }
});
