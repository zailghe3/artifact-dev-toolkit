"use client";

import { useState } from "react";
import { buttonStyles } from "@/components/Ui";
import { COMPARISON_OPERATORS, conditionV2ConfigSchema, DEFAULT_CONDITION_V2,
  MAJORITY_EXPRESSION, workflowDataMessages } from "../adt-runtime/src/workflow-condition.ts";
import { agentOutputContractSchema, DATA_LIMITS, parseWorkflowJson, validateAgentOutput,
  WorkflowDataError } from "../adt-runtime/src/workflow-structured-data.ts";

const operators = ["Contains","Does not contain","Equals","Does not equal","Greater than","Greater than or equal",
  "Less than","Less than or equal","Is empty","Exists","Does not exist"];
const fieldStyle = "adt-field font-mono";
const sourceLabels = {text:"Incoming text",json:"Incoming JSON",join:"Immediately preceding Join"};
const sampleSchema = {
  type:"object",properties:{verdict:{type:"string",enum:["agree","disagree","abstain"]},blocking:{type:"boolean"}},
  required:["verdict","blocking"],additionalProperties:false,
};
const format = (value:unknown) => JSON.stringify(value,null,2) ?? "";
function parseDraft(value:string) {
  try { return parseWorkflowJson(value); } catch { return {invalidDraft:value}; }
}

type PublishedSource = {id:string;label:string};
type TestResult = {value?:boolean;route?:string;message?:string};

export function WorkflowConditionEditor({config,sources,joinSources,onChange}:{
  config:Record<string,unknown>; sources:PublishedSource[]; joinSources:string[]; onChange:(config:Record<string,unknown>)=>void;
}) {
  const set = (key:string,value:unknown) => {
    setResult(undefined);
    onChange({...config,[key]:value});
  };
  const [input,setInput] = useState("");
  const [initial,setInitial] = useState("");
  const [outputs,setOutputs] = useState("{}");
  const [iteration,setIteration] = useState(1);
  const [result,setResult] = useState<TestResult>();
  const [pending,setPending] = useState(false);
  const fallbackSources = ["reviewer-a","reviewer-b","reviewer-c"];
  const sampleSources = joinSources.length >= 2 ? joinSources : fallbackSources;
  const parsed = conditionV2ConfigSchema.safeParse(config);
  const selected = (config.includeNodeOutputs ?? []) as string[];
  const shownSources = [...sources,...selected.filter(id=>!sources.some(source=>source.id===id))
    .map(id=>({id,label:"Unavailable Agent output"}))];
  const operator = String(config.operator ?? "contains");
  const needsValue = !["empty","exists","not_exists"].includes(operator);
  const setMode = (mode:string) => {
    const context = {inputSource:config.inputSource,includeInitialInput:config.includeInitialInput,
      includeNodeOutputs:config.includeNodeOutputs,errorRoute:config.errorRoute};
    setResult(undefined);
    onChange(mode === "advanced" ? { ...context,evaluatorVersion:1,mode,expression:"input.size() > 0" } :
      {...DEFAULT_CONDITION_V2,...context});
  };
  async function test() {
    setPending(true);
    setResult(undefined);
    try {
      const sample = {input,iteration,...(config.includeInitialInput?{initialInput:initial}:{}),
        ...(config.inputSource==="join"?{joinSources:sampleSources}:{}),...(selected.length?{outputs:parseWorkflowJson(outputs)}:{})};
      const response = await fetch("/api/workflow-definitions/test-condition",{method:"POST",headers:{"content-type":"application/json"},
        body:JSON.stringify({config,sample})});
      const value = await response.json() as TestResult;
      setResult(value);
    } catch (error) {
      setResult({message:error instanceof WorkflowDataError?workflowDataMessages[error.code]:"The Condition test could not run."});
    } finally { setPending(false); }
  }
  return <div className="grid gap-3">
    <label>Evaluation mode<select className="adt-field" value={String(config.mode)} onChange={event=>setMode(event.target.value)}>
      <option value="simple">Simple comparison</option><option value="advanced">Advanced expression</option>
    </select></label>
    <label>Input source<select className="adt-field" value={String(config.inputSource)}
      onChange={event=>{setResult(undefined);onChange({...config,inputSource:event.target.value,
        ...(config.mode==="simple"?{field:undefined}:{})});}}>
      {Object.entries(sourceLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}
    </select></label>
    {config.mode==="advanced"?<>
      <label>Expression<textarea className={fieldStyle} rows={5} maxLength={4096} value={String(config.expression)}
        onChange={event=>set("expression",event.target.value)}/></label>
      <p className="text-xs">Use Boolean expressions such as <code>json.score &gt;= 80</code> or <code>iteration &gt;= 3</code>.
        Use <code>has(json.score)</code> to check for a field.</p>
    </>:<>
      {config.inputSource!=="text"&&<JsonDraftField label="Field path (JSON array, optional)" value={config.field}
        placeholder={'["score"]'} onChange={value=>set("field",value)}/>}
      <label>Comparison operator<select className="adt-field" value={operator} onChange={event=>{
        const operator=event.target.value;
        const value=["empty","exists","not_exists"].includes(operator)?undefined:["gt","gte","lt","lte"].includes(operator)?0:"";
        setResult(undefined);onChange({...config,operator,value});
      }}>{COMPARISON_OPERATORS.map((id,index)=><option key={id} value={id}>{operators[index]}</option>)}</select></label>
      {needsValue&&<JsonDraftField label="Typed comparison value (JSON)" value={config.value}
        placeholder={'"text", 10, true, or null'} onChange={value=>set("value",value)}/>}
      <label><input type="checkbox" checked={config.caseSensitive!==false}
        onChange={event=>set("caseSensitive",event.target.checked)}/> Case-sensitive string comparisons</label>
    </>}
    <label><input type="checkbox" checked={Boolean(config.includeInitialInput)}
      onChange={event=>set("includeInitialInput",event.target.checked)}/> Include original Workflow input</label>
    {shownSources.length>0&&<fieldset className="grid gap-1"><legend>Published Agent outputs</legend>
      {shownSources.map(source=><label key={source.id}><input type="checkbox" checked={selected.includes(source.id)}
        onChange={event=>set("includeNodeOutputs",event.target.checked?[...selected,source.id]:selected.filter(id=>id!==source.id))}/> {source.label} <code>{source.id}</code></label>)}
    </fieldset>}
    <label><input type="checkbox" checked={Boolean(config.errorRoute)} onChange={event=>set("errorRoute",event.target.checked)}/>
      {" "}Enable error connector</label>
    {!parsed.success&&<p role="alert">{parsed.error.issues[0]?.message}</p>}
    <details className="grid gap-2 rounded border border-border p-3"><summary>Test expression</summary>
      <div className="mt-2 grid gap-2">
        <p className="text-xs"><code>input</code> is text, <code>json</code> is parsed JSON, <code>inputs</code> is a list of Join entries,
          <code> initialInput</code> is original text, <code>outputs</code> maps selected node IDs to text,
          <code> iteration</code> is a positive integer, and <code>run.contextVersion</code> is 1.</p>
        <button type="button" className={buttonStyles.secondary} disabled={sampleSources.length!==3} onClick={()=>{
          const names=sampleSources;
          setInput(format({inputs:names.map((sourceNodeId,index)=>({sourceNodeId,output:JSON.stringify({verdict:index<2?"agree":"disagree",blocking:false})}))}));
          setResult(undefined);
          onChange({evaluatorVersion:1,mode:"advanced",inputSource:"join",expression:MAJORITY_EXPRESSION,
            includeInitialInput:config.includeInitialInput,includeNodeOutputs:config.includeNodeOutputs,errorRoute:config.errorRoute});
        }}>Load majority voting example</button>
        <label>Sample incoming content<textarea className={fieldStyle} rows={5} maxLength={DATA_LIMITS.bytes} value={input}
          onChange={event=>{setInput(event.target.value);setResult(undefined);}}/></label>
        {config.inputSource==="join"&&<p className="text-xs">Join branch IDs in order <code>{sampleSources.join(", ")}</code></p>}
        {Boolean(config.includeInitialInput)&&<label>Sample original Workflow input<textarea className="adt-field" value={initial}
          onChange={event=>{setInitial(event.target.value);setResult(undefined);}}/></label>}
        {selected.length>0&&<label>Sample published outputs (JSON object of ID to text)<textarea className={fieldStyle} value={outputs}
          onChange={event=>{setOutputs(event.target.value);setResult(undefined);}}/></label>}
        <label>Sample iteration<input className="adt-field" type="number" min={1} max={128} value={iteration}
          onChange={event=>{setIteration(Number(event.target.value));setResult(undefined);}}/></label>
        <button type="button" className={buttonStyles.secondary} disabled={!parsed.success||pending} onClick={test}>Run expression test</button>
        {result&&<p role="status">{typeof result.value==="boolean"?`Result ${result.value}. `:""}{result.route?`Route ${result.route}. `:""}{result.message}</p>}
      </div>
    </details>
  </div>;
}

function JsonDraftField({label,value,onChange,placeholder,rows}:{
  label:string;value:unknown;onChange:(value:unknown)=>void;placeholder?:string; rows?:number;
}) {
  const [draft,setDraft] = useState(format(value));
  const [lastValue,setLastValue] = useState(value);
  if (lastValue !== value && format(lastValue) !== format(value)) {
    setLastValue(value);
    setDraft(format(value));
  }
  const update = (text:string) => {
    const parsed = text ? parseDraft(text) : undefined;
    setDraft(text);
    setLastValue(parsed);
    onChange(parsed);
  };
  return <label>{label}{rows?<textarea rows={rows} maxLength={DATA_LIMITS.schemaBytes} className={fieldStyle} value={draft}
    onChange={event=>update(event.target.value)}/>:<input className={fieldStyle} value={draft} placeholder={placeholder}
      onChange={event=>update(event.target.value)}/>}</label>;
}

export function WorkflowAgentOutputEditor({output,onChange}:{output:unknown;onChange:(output:unknown)=>void}) {
  const draft = output as {mode?:string;schema?:unknown}|undefined;
  const parsed = agentOutputContractSchema.safeParse(output);
  const [sample,setSample] = useState('{"verdict":"agree","blocking":false}');
  const [result,setResult] = useState("");
  return <details className="rounded border border-border p-3">
    <summary>Agent output contract</summary>
    <div className="mt-2 grid gap-2">
      <label>Output mode<select className="adt-field" value={draft?.mode ?? "text"} onChange={event=>{
        setResult("");onChange(event.target.value==="json"?{mode:"json",schema:sampleSchema}:{mode:"text"});
      }}><option value="text">Ordinary text</option><option value="json">Structured JSON</option></select></label>
      {draft?.mode==="json"&&<>
        <p className="text-xs">ADT validates the final response against this schema. Compatible tool-free OpenAI, Anthropic, and Ollama requests also ask the provider to enforce it.</p>
        <JsonDraftField label="JSON Schema" value={draft.schema} rows={9} onChange={schema=>{setResult("");onChange({mode:"json",schema});}}/>
        {!parsed.success&&<p role="alert">Use a supported bounded JSON Schema.</p>}
        <label>Sample Agent output<textarea className={fieldStyle} rows={4} value={sample} maxLength={DATA_LIMITS.bytes}
          onChange={event=>{setSample(event.target.value);setResult("");}}/></label>
        <button type="button" className={buttonStyles.secondary} disabled={!parsed.success} onClick={()=>{
          if (!parsed.success) return;
          try { validateAgentOutput(parsed.data,sample);setResult("The sample satisfies the schema."); }
          catch (error) { setResult(error instanceof WorkflowDataError?workflowDataMessages[error.code]:"Unable to apply the schema."); }
        }}>Test schema</button>
        {result&&<p role="status">{result}</p>}
      </>}
    </div>
  </details>;
}
