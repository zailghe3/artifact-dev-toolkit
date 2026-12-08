import { z } from "zod";

export const DATA_LIMITS = { bytes: 262_144, depth: 24, entries: 256, values: 8192, schemaBytes: 16_384, schemaDepth: 8, schemaNodes: 128 } as const;
export type Data = null | boolean | number | string | Data[] | { [key: string]: Data };
export const safeKey = (key: string) => !["__proto__", "prototype", "constructor"].includes(key);
export const utf8Length = (value: string) => new TextEncoder().encode(value).length;

export class WorkflowDataError extends Error {
  readonly code: "invalid_json" | "schema_mismatch" | "resource_limit" | "type_mismatch" |
    "context_unavailable" | "invalid_expression" | "invalid_join";

  constructor(code: WorkflowDataError["code"]) {
    super(code);
    this.code = code;
  }
}

export function parseWorkflowJson(text: string): Data {
  if (text.length > DATA_LIMITS.bytes || utf8Length(text) > DATA_LIMITS.bytes) throw new WorkflowDataError("resource_limit");
  const token = /[ \r\n\t]*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\]:,])/y;
  let count = 0;
  let offset = 0;
  let current: string | undefined;
  const advance = () => {
    token.lastIndex = offset;
    current = token.exec(text)?.[1];
    if (current !== undefined) offset = token.lastIndex;
  };
  const invalid = (): never => { throw new WorkflowDataError("invalid_json"); };
  const take = (expected: string) => {
    if (current !== expected) invalid();
    advance();
  };
  function value(depth: number): Data {
    if (++count > DATA_LIMITS.values || depth > DATA_LIMITS.depth) throw new WorkflowDataError("resource_limit");
    const item = current ?? invalid();
    advance();
    if (item === "{" || item === "[") {
      const end = item === "{" ? "}" : "]";
      const list: Data[] = [];
      const object: Record<string, Data> = Object.create(null);
      if (current !== end) for (let index = 0; ; index++) {
        if (index >= DATA_LIMITS.entries) throw new WorkflowDataError("resource_limit");
        if (item === "{") {
          if (!current?.startsWith('"')) invalid();
          const key = JSON.parse(current!) as string;
          if (!safeKey(key) || Object.hasOwn(object, key)) invalid();
          advance();
          take(":");
          object[key] = value(depth + 1);
        } else list.push(value(depth + 1));
        if (current !== ",") break;
        advance();
      }
      take(end);
      return item === "{" ? object : list;
    }
    if (/^[},:\]]$/.test(item)) invalid();
    const scalar = JSON.parse(item) as Data;
    if (typeof scalar === "number" && !Number.isFinite(scalar)) invalid();
    return scalar;
  }
  advance();
  const result = value(0);
  if (current !== undefined || !/^[ \r\n\t]*$/.test(text.slice(offset))) invalid();
  return result;
}

type SchemaType = "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
type Scalar = null | boolean | number | string;
export type OutputSchema = {
  type: SchemaType;
  enum?: Scalar[];
  properties?: Record<string, OutputSchema>;
  required?: string[];
  additionalProperties?: boolean;
  items?: OutputSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
};
const schemaKey = z.string().min(1).max(128).refine(safeKey);
const scalarSchema = z.union([z.null(), z.boolean(), z.number(), z.string().max(4096)]);
const countSchema = z.number().int().min(0);
const schemaFields = z.object({
  type: z.enum(["object", "array", "string", "number", "integer", "boolean", "null"]),
  enum: z.array(scalarSchema).min(1).max(64).optional(),
});
const schemaShape = z.discriminatedUnion("type", [
  schemaFields.extend({type:z.literal("object"), properties:z.record(schemaKey,z.unknown()).optional(),
    required:z.array(schemaKey).max(64).optional(), additionalProperties:z.boolean().optional()}).strict(),
  schemaFields.extend({type:z.literal("array"), items:z.unknown().optional(),
    minItems:countSchema.max(DATA_LIMITS.entries).optional(),maxItems:countSchema.max(DATA_LIMITS.entries).optional()}).strict(),
  schemaFields.extend({type:z.literal("string"), minLength:countSchema.max(DATA_LIMITS.bytes).optional(),
    maxLength:countSchema.max(DATA_LIMITS.bytes).optional()}).strict(),
  schemaFields.extend({type:z.enum(["number","integer"]),minimum:z.number().optional(),maximum:z.number().optional()}).strict(),
  schemaFields.extend({type:z.enum(["boolean","null"])}).strict(),
]);

function outputValidator(value: unknown) {
  let nodes = 0;
  const invalid = (): never => { throw new Error("Use the supported bounded JSON Schema keywords and constraints."); };
  function visit(value: unknown, depth: number): z.ZodType {
    if (++nodes > DATA_LIMITS.schemaNodes || depth > DATA_LIMITS.schemaDepth) invalid();
    const schema = schemaShape.safeParse(value).data ?? invalid();
    let validator: z.ZodType;
    switch (schema.type) {
      case "object": {
        const properties = Object.entries(schema.properties ?? {});
        const required = new Set(schema.required);
        if (schema.enum || properties.length > 64 || required.size !== (schema.required?.length ?? 0) ||
          [...required].some(key => !properties.some(([name]) => key === name))) invalid();
        const shape = Object.fromEntries(properties.map(([key, value]) => {
          const child = visit(value, depth + 1);
          return [key, required.has(key) ? child : child.optional()];
        }));
        validator = schema.additionalProperties === false ? z.strictObject(shape) : z.looseObject(shape);
        break;
      }
      case "array": {
        if (schema.enum || (schema.minItems ?? 0) > (schema.maxItems ?? DATA_LIMITS.entries)) invalid();
        validator = z.array(schema.items === undefined ? z.unknown() : visit(schema.items, depth + 1))
          .min(schema.minItems ?? 0).max(schema.maxItems ?? DATA_LIMITS.entries);
        break;
      }
      case "string": {
        if ((schema.minLength ?? 0) > (schema.maxLength ?? DATA_LIMITS.bytes)) invalid();
        // JSON Schema string lengths count Unicode code points.
        validator = z.string().refine(text => {
          const size = [...text].length;
          return size >= (schema.minLength ?? 0) && size <= (schema.maxLength ?? DATA_LIMITS.bytes);
        });
        break;
      }
      case "number":
      case "integer":
        if ((schema.minimum ?? -Infinity) > (schema.maximum ?? Infinity)) invalid();
        validator = z.number().refine(number => (schema.type !== "integer" || Number.isInteger(number)) &&
          number >= (schema.minimum ?? -Infinity) && number <= (schema.maximum ?? Infinity));
        break;
      case "boolean": validator = z.boolean(); break;
      case "null": validator = z.null(); break;
    }
    if (!schema.enum) return validator;
    const values = new Set(schema.enum);
    if (values.size !== schema.enum.length || schema.enum.some(item => !validator.safeParse(item).success)) invalid();
    return validator.refine(item => values.has(item as Scalar));
  }
  return visit(value, 0);
}

export const outputSchema = z.custom<OutputSchema>().superRefine((value, ctx) => {
  try {
    const text = JSON.stringify(value);
    if (!text || utf8Length(text) > DATA_LIMITS.schemaBytes) throw new Error();
    outputValidator(parseWorkflowJson(text));
  } catch {
    ctx.addIssue({ code: "custom", message: "Use a bounded JSON Schema with supported types, properties, enums and constraints." });
  }
});
export const agentOutputContractSchema = z.discriminatedUnion("mode", [
  z.object({mode:z.literal("text")}).strict(),
  z.object({mode:z.literal("json"),schema:outputSchema}).strict(),
]);
export type AgentOutputContract = z.infer<typeof agentOutputContractSchema>;

export function validateAgentOutput(contract: AgentOutputContract | undefined, text: string) {
  if (contract?.mode !== "json") return;
  if (!outputValidator(contract.schema).safeParse(parseWorkflowJson(text), { jitless: true }).success)
    throw new WorkflowDataError("schema_mismatch");
}

/** The portable strict provider subset requires complete object shapes throughout. */
export function strictProviderSchema(schema: OutputSchema | undefined) {
  if (schema?.type !== "object") return undefined;
  function compatible(node: OutputSchema): boolean {
    if (node.minItems !== undefined || node.maxItems !== undefined || node.minLength !== undefined ||
      node.maxLength !== undefined || node.minimum !== undefined || node.maximum !== undefined) return false;
    if (node.type === "object") {
      const properties = Object.entries(node.properties ?? {});
      return node.additionalProperties === false && (node.required?.length ?? 0) === properties.length &&
        properties.every(([name,child]) => node.required?.includes(name) && compatible(child));
    }
    if (node.type === "array") return node.items !== undefined && compatible(node.items);
    return true;
  }
  return compatible(schema) ? schema : undefined;
}

export function openAIOutputFormat(model: string, schema: OutputSchema | undefined) {
  // https://developers.openai.com/api/docs/guides/structured-outputs
  if (!/^(?:gpt-4o(?:-mini)?(?:-2024-(?:07-18|08-06|11-20))?|gpt-4\.1(?:-(?:mini|nano))?(?:-2025-04-14)?|gpt-5(?:-(?:mini|nano|2025-08-07))?)$/.test(model)) return undefined;
  const compatible = strictProviderSchema(schema);
  return compatible ? {type:"json_schema" as const,name:"workflow_output",strict:true,schema:compatible} : undefined;
}

export function anthropicOutputFormat(model: string, schema: OutputSchema | undefined) {
  // https://platform.claude.com/docs/en/build-with-claude/structured-outputs
  if (!["claude-sonnet-4-6","claude-opus-4-6","claude-haiku-4-5","claude-haiku-4-5-20251001"].includes(model)) return undefined;
  const compatible = strictProviderSchema(schema);
  return compatible ? {type:"json_schema" as const,schema:compatible} : undefined;
}
