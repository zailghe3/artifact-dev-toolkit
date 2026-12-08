import assert from "node:assert/strict";
import test from "node:test";
import { COMPARISON_OPERATORS, conditionV2ConfigSchema, evaluateConditionV2 } from "../adt-runtime/src/workflow-condition.ts";
import { agentOutputContractSchema, parseWorkflowJson, validateAgentOutput } from "../adt-runtime/src/workflow-structured-data.ts";

const textualSimple = (operator, value, changes = {}) => ({evaluatorVersion:1,mode:"simple",inputSource:"text",operator,value,...changes});
const evalSimple = (operator,value,input,changes) => evaluateConditionV2(
  conditionV2ConfigSchema.parse(textualSimple(operator,value,changes)),{input,iteration:1});
const evalExpr = (expression,input,changes = {}) => evaluateConditionV2(conditionV2ConfigSchema.parse({
  evaluatorVersion:1,mode:"advanced",inputSource:"json",expression,...changes,
}),{input,iteration:2,initialInput:"original",outputs:{selected:"evidence",hidden:"other"}});

test("Condition v2 supports every simple operator with explicit value and case semantics",()=>{
  const cases = [
    ["contains","YES","yes",{caseSensitive:false}],["not_contains","YES","yes",{}],
    ["equals",1,'{"s":1}',{inputSource:"json",field:["s"]}],["not_equals","1",'{"s":1}',{inputSource:"json",field:["s"]}],
    ["gt",1,"2",{inputSource:"json"}],["gte",2,"2",{inputSource:"json"}],
    ["lt","b","a",{}],["lte",2,"2",{inputSource:"json"}],["empty",undefined,"null",{inputSource:"json"}],
    ["exists",undefined,'{"s":null}',{inputSource:"json",field:["s"]}],
    ["not_exists",undefined,"{}",{inputSource:"json",field:["s"]}],
  ];
  assert.deepEqual(cases.map(entry=>entry[0]),COMPARISON_OPERATORS);
  for (const [op,value,input,changes] of cases) assert.equal(evalSimple(op,value,input,changes),true,op);
  assert.equal(evalSimple("contains","YES","yes"),false);
  assert.throws(()=>evalSimple("gt",1,"2"),/type_mismatch/);
  assert.throws(()=>evalSimple("contains","a","1",{inputSource:"json"}),/type_mismatch/);
});

test("Condition v2 evaluates collection predicates, arithmetic, defined context and null",()=>{
  const input = '{"values":[{"ok":true},{"ok":true},{"ok":false}],"nullable":null}';
  const expression = 'json.values.filter(r, r.ok).size() == 2 && json.values.count(r, r.ok) == 2 && '+
    'json.values.exists(r, !r.ok) && !json.values.all(r, r.ok) && json.values[1].ok && '+
    'iteration * 2 + 1 == 5 && run.contextVersion == 1 && initialInput == "original" && '+
    'outputs.selected == "evidence" && !has(outputs.hidden) && has(json.nullable) && json.nullable == null && !has(json.absent)';
  assert.equal(evalExpr(expression,input,{includeInitialInput:true,includeNodeOutputs:["selected"]}),true);
  assert.equal(evalExpr("false && json.absent",input),false);
  assert.throws(()=>evalExpr("json.values",input),/type_mismatch/);
  assert.throws(()=>evalExpr("json.absent == null",input),/context_unavailable/);
  assert.throws(()=>evalExpr("1 / 0 > 0",input),/type_mismatch/);
  assert.throws(()=>evalExpr("true","{broken"),/invalid_json/);
});

test("Condition and JSON enforce bounds and reject unsupported syntax or ambiguous input",()=>{
  for(const expression of ['process.env','input.constructor','eval(input)','input["constructor"]()','json.x.matches("a+")',
    'new Date()','(() => true)()','input; true','('.repeat(30)+'true'+')'.repeat(30),'1+'.repeat(100)+'1 > 0']){
    assert.throws(()=>evalExpr(expression,"null"),/expression/i,expression);
  }
  assert.equal(evalExpr('!has(json["constructor"])',"{}"),true);
  assert.throws(()=>evalExpr('json.all(r, json.all(t, json.all(u, r == t && t == u)))',JSON.stringify(Array(256).fill(2))),/resource_limit/);
  assert.throws(()=>parseWorkflowJson('['.repeat(30)+'null'+']'.repeat(30)),/resource_limit/);
  assert.throws(()=>parseWorkflowJson(JSON.stringify(Array(257).fill(1))),/resource_limit/);
  assert.throws(()=>parseWorkflowJson('"'+ 'x'.repeat(262_144) +'"'),/resource_limit/);
  for(const value of ['{"x":1,"\\u0078":2}','{"__proto__":0}','1e999','[01]','{} invalid','1 2','[1,]','[1 2]']) {
    assert.throws(()=>parseWorkflowJson(value),/invalid_json/,value);
  }
  assert.equal(parseWorkflowJson('  {"example":[0,null,true]} \n').example[1],null);
});

test("Join input must match the expected ordered distinct branch identities",()=>{
  const config=conditionV2ConfigSchema.parse({evaluatorVersion:1,mode:"advanced",inputSource:"join",expression:
    'inputs[0].sourceNodeId == "a" && inputs[0].value.sourceNodeId == "other" && inputs.size() == 2'});
  const branch=id=>({sourceNodeId:id,output:'{"sourceNodeId":"other"}'});
  const sample = entries=>({input:JSON.stringify({inputs:entries}),iteration:1,joinSources:["a","b"]});
  assert.equal(evaluateConditionV2(config,sample([branch("a"),branch("b")])),true);
  for(const entries of [[branch("b"),branch("a")],[branch("a"),branch("a")],[branch("a")]]) {
    assert.throws(()=>evaluateConditionV2(config,sample(entries)),/invalid_join/);
  }
});

test("Structured Agent output validates without repair, extension keywords or coercion",()=>{
  const contract = agentOutputContractSchema.parse({mode:"json",schema:{type:"object",properties:{
    verdict:{type:"string",enum:["agree","disagree"]},
    evidence:{type:"array",maxItems:2,items:{type:"object",properties:{score:{type:"integer",minimum:1}},
      required:["score"],additionalProperties:false}},
  },required:["verdict","evidence"],additionalProperties:false}});
  assert.doesNotThrow(()=>validateAgentOutput(contract,'{"verdict":"agree","evidence":[{"score":2}]}'));
  for(const text of ['{}','{"verdict":"abstain","evidence":[]}','{"verdict":"agree","evidence":[],"extra":true}',
    '{"verdict":"agree","evidence":[{"score":"2"}]}','{"verdict":"agree","evidence":[{"score":0}]}']) {
    assert.throws(()=>validateAgentOutput(contract,text),/schema_mismatch/);
  }
  assert.throws(()=>validateAgentOutput(contract,'```json\n{}\n```'),/invalid_json/);
  for(const schema of [{type:"string",pattern:"(a+)+"},{type:"object",$ref:"https://example.com/schema"},{type:"array",maxItems:257}]) {
    assert.equal(agentOutputContractSchema.safeParse({mode:"json",schema}).success,false);
  }
});
