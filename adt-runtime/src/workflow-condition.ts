import { z } from "zod";
import { DATA_LIMITS, type Data, parseWorkflowJson, safeKey, utf8Length, WorkflowDataError } from "./workflow-structured-data.ts";

export const EVALUATOR_VERSION = 1;
export function usesDeterministicConditions(plan:{nodes:readonly {blockType:string;blockVersion:number}[]}) {
  return plan.nodes.some(node => node.blockType==="condition"&&node.blockVersion===2 ||
    node.blockType==="agent"&&node.blockVersion===5 || node.blockType==="select-output");
}
export const CONDITION_LIMITS = { expression: 4096, nodes: 256, depth: 24, operations: 8192, milliseconds: 50 } as const;
export const MAJORITY_EXPRESSION = 'inputs.size() == 3 && inputs.filter(r, r.value.verdict == "agree").size() >= 2';

const missing = Symbol("missing");
type Value = Data | typeof missing;
type Scope = { [key: string]: Value };
type Expr =
  | { kind: "literal"; value: Data }
  | { kind: "name"; name: string }
  | { kind: "unary"; op: string; operand: Expr }
  | { kind: "binary"; op: string; left: Expr; right: Expr }
  | { kind: "access"; target: Expr; index: Expr }
  | { kind: "size"; target: Expr }
  | { kind: "predicate"; op: string; target: Expr; binding: string; predicate: Expr }
  | { kind: "has"; operand: Expr };

const precedence = new Map([["||",1],["&&",2],["==",3],["!=",3],["<",4],[">",4],["<=",4],[">=",4],
  ["+",5],["-",5],["*",6],["/",6],["%",6]]);
const globals = ["input", "json", "inputs", "initialInput", "outputs", "iteration", "run", "has"];
const namePattern = /^[a-zA-Z_]\w*$/;
const invalid = (): never => { throw new WorkflowDataError("invalid_expression"); };

function parseExpression(text: string): Expr {
  if (text.length > CONDITION_LIMITS.expression) throw new WorkflowDataError("resource_limit");
  const lexer = /\s*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[a-zA-Z_]\w*|&&|\|\||==|!=|<=|>=|[.[\](),!+*/%<>-])/uy;
  const source = text.trim();
  let position = 0;
  let current: string | undefined;
  let nodes = 0;
  const bindings: string[] = [];
  const advance = () => {
    if (position === source.length) { current = undefined; return; }
    lexer.lastIndex = position;
    current = (lexer.exec(source) ?? invalid())[1];
    position = lexer.lastIndex;
  };
  const accept = (token: string) => {
    if (current !== token) return false;
    advance();
    return true;
  };
  const expect = (token: string) => { if (!accept(token)) invalid(); };
  const takeName = () => {
    const name = current ?? invalid();
    if (!namePattern.test(name) || !safeKey(name)) invalid();
    advance();
    return name;
  };
  const node = (expr: Expr) => {
    if (++nodes > CONDITION_LIMITS.nodes) throw new WorkflowDataError("resource_limit");
    return expr;
  };
  function prefix(depth: number): Expr {
    const token = current ?? invalid();
    advance();
    if (token === "(") {
      const inner = read(1, depth + 1);
      expect(")");
      return inner;
    }
    if (token === "!" || token === "-") return node({kind:"unary", op:token, operand:read(7, depth + 1)});
    if (token === "has") {
      expect("(");
      const operand = read(1, depth + 1);
      expect(")");
      if (operand.kind !== "access" && operand.kind !== "name") invalid();
      return node({kind:"has", operand});
    }
    if (token.startsWith('"') || /^\d/.test(token) || ["true","false","null"].includes(token)) {
      const value = JSON.parse(token) as Data;
      if (typeof value === "number" && !Number.isFinite(value)) invalid();
      return node({kind:"literal",value});
    }
    if (![...globals, ...bindings].includes(token)) invalid();
    return node({kind:"name",name:token});
  }
  function read(min: number, depth: number): Expr {
    if (depth > CONDITION_LIMITS.depth) throw new WorkflowDataError("resource_limit");
    let left = prefix(depth);
    for (;;) {
      if (accept("[")) {
        left = node({kind:"access",target:left,index:read(1, depth + 1)});
        expect("]");
      } else if (accept(".")) {
        const key = takeName();
        if (!accept("(")) left = node({kind:"access",target:left,index:node({kind:"literal",value:key})});
        else if (key === "size") {
          expect(")");
          left = node({kind:"size",target:left});
        } else {
          if (!["filter","all","exists","count"].includes(key)) invalid();
          const binding = takeName();
          if (globals.includes(binding) || bindings.includes(binding) || ["true","false","null"].includes(binding)) invalid();
          expect(",");
          bindings.push(binding);
          const predicate = read(1, depth + 1);
          bindings.pop();
          expect(")");
          left = node({kind:"predicate",op:key,target:left,binding,predicate});
        }
      } else {
        const op = current;
        const rank = precedence.get(op ?? "") ?? 0;
        if (!op || rank < min) return left;
        advance();
        left = node({kind:"binary",op,left,right:read(rank + 1, depth + 1)});
      }
    }
  }
  advance();
  const result = read(1, 0);
  if (current !== undefined) invalid();
  function measure(expr: Expr, depth: number) {
    if (depth > CONDITION_LIMITS.depth) throw new WorkflowDataError("resource_limit");
    for (const value of Object.values(expr)) {
      if (value && typeof value === "object" && "kind" in value) measure(value as Expr, depth + 1);
    }
  }
  measure(result, 0);
  return result;
}

const typeError = (): never => { throw new WorkflowDataError("type_mismatch"); };
function present(value: Value): Data {
  if (value === missing) throw new WorkflowDataError("context_unavailable");
  return value;
}
const string = (value: Value) => typeof present(value) === "string" ? value as string : typeError();
const bool = (value: Value) => typeof present(value) === "boolean" ? value as boolean : typeError();
const number = (value: Value) => typeof present(value) === "number" ? value as number : typeError();
function access(target: Value, index: Value): Value {
  if (target === missing) return missing;
  if (Array.isArray(target)) {
    const offset = number(index);
    return Number.isSafeInteger(offset) && offset >= 0 && offset < target.length ? target[offset] : missing;
  }
  if (target === null || typeof target !== "object") return typeError();
  const key = string(index);
  return safeKey(key) && Object.hasOwn(target, key) ? target[key] : missing;
}

function equality(left: Value, right: Value) {
  const a = present(left), b = present(right);
  if ((a !== null && typeof a === "object") || (b !== null && typeof b === "object")) return typeError();
  return a === b;
}
function relational(op: string, left: Value, right: Value) {
  const a = present(left), b = present(right);
  if (!((typeof a === "number" && typeof b === "number") || (typeof a === "string" && typeof b === "string"))) return typeError();
  switch (op) {
    case ">": return a > b;
    case ">=": return a >= b;
    case "<": return a < b;
    default: return a <= b;
  }
}

function evaluate(expr: Expr, scope: Scope): Value {
  let operations = 0;
  const start = performance.now();
  const charge = () => {
    if (++operations > CONDITION_LIMITS.operations || (operations % 32 === 1 && performance.now() - start > CONDITION_LIMITS.milliseconds))
      throw new WorkflowDataError("resource_limit");
  };
  function run(expr: Expr): Value {
    charge();
    switch (expr.kind) {
      case "literal": return expr.value;
      case "name": return Object.hasOwn(scope, expr.name) ? scope[expr.name] : missing;
      case "has": return run(expr.operand) !== missing;
      case "access": return access(run(expr.target), run(expr.index));
      case "unary": return expr.op === "!" ? !bool(run(expr.operand)) : -number(run(expr.operand));
      case "size": {
        const target = present(run(expr.target));
        if (typeof target === "string") return target.length;
        if (Array.isArray(target)) return target.length;
        if (target && typeof target === "object") return Object.keys(target).length;
        return typeError();
      }
      case "predicate": {
        const target = present(run(expr.target));
        if (!Array.isArray(target)) return typeError();
        const matches: Data[] = [];
        let count = 0;
        for (const item of target) {
          scope[expr.binding] = item;
          const matched = bool(run(expr.predicate));
          if (expr.op === "exists" && matched || expr.op === "all" && !matched) {
            delete scope[expr.binding];
            return matched;
          }
          if (matched) {
            count++;
            if (expr.op === "filter") matches.push(item);
          }
        }
        delete scope[expr.binding];
        if (expr.op === "filter") return matches;
        if (expr.op === "count") return count;
        return expr.op === "all";
      }
      case "binary": {
        const left = run(expr.left);
        if (expr.op === "&&") return bool(left) && bool(run(expr.right));
        if (expr.op === "||") return bool(left) || bool(run(expr.right));
        const right = run(expr.right);
        if (expr.op === "==") return equality(left,right);
        if (expr.op === "!=") return !equality(left,right);
        if (["<",">","<=",">="].includes(expr.op)) return relational(expr.op,left,right);
        const a = number(left), b = number(right);
        let value: number;
        switch (expr.op) {
          case "+": value = a + b; break;
          case "-": value = a - b; break;
          case "*": value = a * b; break;
          case "/": value = a / b; break;
          default: value = a % b; break;
        }
        return Number.isFinite(value) ? value : typeError();
      }
    }
  }
  return run(expr);
}

export const COMPARISON_OPERATORS = ["contains","not_contains","equals","not_equals","gt","gte","lt","lte","empty","exists","not_exists"] as const;
const id = z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80);
const options = {
  evaluatorVersion: z.literal(EVALUATOR_VERSION),
  inputSource: z.enum(["text","json","join"]),
  includeInitialInput: z.boolean().optional(),
  includeNodeOutputs: z.array(id).max(16).refine(values => new Set(values).size === values.length).optional(),
  errorRoute: z.boolean().optional(),
};
export const conditionV2ConfigSchema = z.discriminatedUnion("mode", [
  z.object({...options,mode:z.literal("simple"),operator:z.enum(COMPARISON_OPERATORS),
    field:z.array(z.union([z.string().min(1).max(128).refine(safeKey),z.number().int().min(0).max(255)])).max(16).optional(),
    value:z.union([z.string().max(4096),z.boolean(),z.number(),z.null()]).optional(),caseSensitive:z.boolean().optional()}).strict(),
  z.object({...options,mode:z.literal("advanced"),expression:z.string().max(CONDITION_LIMITS.expression)}).strict(),
]).superRefine((config, ctx) => {
  if (config.mode === "advanced") {
    try { parseExpression(config.expression); }
    catch (error) {
      ctx.addIssue({code:"custom",path:["expression"],message:error instanceof WorkflowDataError && error.code === "resource_limit"
        ? "The expression exceeds the supported complexity limit." : "Use valid bounded expression syntax."});
    }
    return;
  }
  const unary = ["empty","exists","not_exists"].includes(config.operator);
  if (config.inputSource === "text" && config.field?.length ||
    unary !== (config.value === undefined) ||
    ["contains","not_contains"].includes(config.operator) && typeof config.value !== "string" ||
    ["gt","gte","lt","lte"].includes(config.operator) && !["number","string"].includes(typeof config.value)) {
    ctx.addIssue({code:"custom",message:"The field or comparison value is incompatible with this operator or input source."});
  }
});
export type ConditionV2Config = z.infer<typeof conditionV2ConfigSchema>;
export const DEFAULT_CONDITION_V2 = {
  evaluatorVersion: EVALUATOR_VERSION, mode: "simple", inputSource: "text", operator: "contains", value: "approved", caseSensitive: false,
} satisfies ConditionV2Config;

export const conditionSampleSchema = z.object({
  input:z.string().max(DATA_LIMITS.bytes), initialInput:z.string().max(DATA_LIMITS.bytes).optional(),
  joinSources:z.array(id).min(2).max(3).optional(), outputs:z.unknown().refine(value=>!!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length<=16)
    .pipe(z.record(id,z.string().max(DATA_LIMITS.bytes))).optional(),
  iteration:z.number().int().min(1).max(128),
}).strict();
type ConditionSample = z.infer<typeof conditionSampleSchema>;

export function compareConditionSourceIds(left: string, right: string) {
  return left < right ? -1 : Number(left > right);
}

function joinInputs(input: string, sources: string[] | undefined, aliases: Readonly<Record<string,string>>): Data[] {
  if (!sources || new Set(sources).size !== sources.length) throw new WorkflowDataError("invalid_join");
  const envelope = parseWorkflowJson(input);
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) || Object.keys(envelope).length !== 1 ||
    !Array.isArray(envelope.inputs) || envelope.inputs.length !== sources.length) throw new WorkflowDataError("invalid_join");
  const outputs = envelope.inputs.map((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item) || Object.keys(item).length !== 2 ||
      item.sourceNodeId !== sources[index] || typeof item.output !== "string") throw new WorkflowDataError("invalid_join");
    return item.output;
  });
  const authoredIds = sources.map(source => Object.hasOwn(aliases,source) ? aliases[source] : source);
  if (new Set(authoredIds).size !== authoredIds.length) throw new WorkflowDataError("invalid_join");
  return authoredIds.map((sourceNodeId,index) => ({sourceNodeId,value:parseWorkflowJson(outputs[index])}))
    .sort((left,right) => compareConditionSourceIds(left.sourceNodeId,right.sourceNodeId));
}

function compare(config: Extract<ConditionV2Config,{mode:"simple"}>, input: Value) {
  const subject = (config.field ?? []).reduce<Value>(access, input);
  const { operator } = config;
  if (operator === "exists") return subject !== missing;
  if (operator === "not_exists") return subject === missing;
  const data = present(subject);
  if (operator === "empty") {
    if (data === null) return true;
    if (typeof data === "string" || Array.isArray(data)) return data.length === 0;
    if (typeof data === "object") return Object.keys(data).length === 0;
    return typeError();
  }
  const normalize = (value: Data) => typeof value === "string" && config.caseSensitive === false ? value.toLowerCase() : value;
  const left = normalize(data), right = normalize(config.value!);
  switch (operator) {
    case "contains": return string(left).includes(string(right));
    case "not_contains": return !string(left).includes(string(right));
    case "equals": return equality(left,right);
    case "not_equals": return !equality(left,right);
    default: return relational({gt:">",gte:">=",lt:"<",lte:"<="}[operator],left,right);
  }
}

export function evaluateConditionV2(config: ConditionV2Config, sample: ConditionSample, joinSourceAliases: Readonly<Record<string,string>> = {}): boolean {
  const { input, initialInput, outputs, iteration, joinSources } = sample;
  const selected: Record<string, Data> = Object.create(null);
  const values = [input];
  if (config.includeInitialInput && initialInput !== undefined) values.push(initialInput);
  for (const id of config.includeNodeOutputs ?? []) {
    if (outputs && Object.hasOwn(outputs,id)) {
      selected[id] = outputs[id];
      values.push(outputs[id]);
    }
  }
  if (values.reduce((bytes,value) => bytes + value.length,0) > DATA_LIMITS.bytes ||
    values.reduce((bytes,value) => bytes + utf8Length(value),0) > DATA_LIMITS.bytes) throw new WorkflowDataError("resource_limit");
  const json = config.inputSource === "json" ? parseWorkflowJson(input) : missing;
  const inputs = config.inputSource === "join" ? joinInputs(input,joinSources,joinSourceAliases) : missing;
  if (config.mode === "simple") return compare(config, config.inputSource === "text" ? input : config.inputSource === "json" ? json : inputs);
  const scope = Object.assign(Object.create(null) as Scope, {
    input, json, inputs, iteration, outputs:selected, run:{contextVersion:EVALUATOR_VERSION},
    initialInput:config.includeInitialInput ? initialInput ?? missing : missing,
  });
  return bool(evaluate(parseExpression(config.expression),scope));
}

export const workflowDataMessages: Record<WorkflowDataError["code"],string> = {
  invalid_json: "The supplied content is not valid, unambiguous JSON.",
  invalid_join: "The Join results do not match the expected branches in this execution round.",
  invalid_expression: "The Condition expression does not use supported syntax.",
  type_mismatch: "The Condition needs compatible operands and a Boolean result.",
  context_unavailable: "The Condition referenced a value that is unavailable on this path.",
  resource_limit: "The supplied data or evaluation exceeds a Workflow resource limit.",
  schema_mismatch: "The Agent response does not satisfy its configured JSON Schema.",
};
