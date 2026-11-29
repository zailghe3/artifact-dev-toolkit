import { z } from "zod";

export const FORM_INTERACTION_VERSION = 2;
export const MAX_FORM_FIELDS = 16;
const id = z.string().regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/).max(48);
const text = (limit: number) => z.string().max(limit).refine(value =>
  !/[\uD800-\uDFFF\0]/u.test(value) && new TextEncoder().encode(value).length <= limit);
const label = text(160).refine(value => Boolean(value.trim()));
const choice = z.object({ id, label }).strict();
const choices = z.array(choice).min(1).max(20)
  .refine(values => new Set(values.map(value => value.id)).size === values.length, "Option IDs must be unique.");
const common = { id, label, description: text(500).optional(), required: z.boolean().default(false) };
const textLimits = { minLength: z.number().int().min(0).max(4096).optional(), maxLength: z.number().int().min(1).max(4096).optional(),
  default: text(4096).optional() };
const date = z.iso.date();
const formField = z.discriminatedUnion("type", [
  z.object({ ...common, ...textLimits, type: z.literal("text") }).strict(),
  z.object({ ...common, ...textLimits, type: z.literal("multiline") }).strict(),
  z.object({ ...common, type: z.literal("number"), minimum: z.number().optional(), maximum: z.number().optional(),
    default: z.number().optional() }).strict(),
  z.object({ ...common, type: z.literal("date"), minimum: date.optional(), maximum: date.optional(), default: date.optional() }).strict(),
  z.object({ ...common, type: z.literal("boolean"), default: z.boolean().optional() }).strict(),
  z.object({ ...common, type: z.literal("select"), options: choices, default: id.optional() }).strict(),
  z.object({ ...common, type: z.literal("multi-select"), options: choices, minSelected: z.number().int().min(0).max(20).optional(),
    maxSelected: z.number().int().min(1).max(20).optional(), default: z.array(id).max(20).optional() }).strict(),
]);
export type FormField = z.infer<typeof formField>;
const valueSchema = z.union([text(4096), z.number(), z.boolean(), z.array(id).max(20)]);
export const formValuesSchema = z.record(id, valueSchema).refine(value => Object.keys(value).length <= MAX_FORM_FIELDS);
export type FormValues = z.infer<typeof formValuesSchema>;

function eligibleValue(field: FormField, value: unknown) {
  switch (field.type) {
    case "text":
    case "multiline": {
      if (typeof value !== "string") return false;
      const length = new TextEncoder().encode(value).length;
      return (field.type === "multiline" || !/[\r\n]/.test(value)) &&
        length >= (field.minLength ?? 0) && length <= (field.maxLength ?? 4096);
    }
    case "number":
      return typeof value === "number" && Number.isFinite(value) &&
        (field.minimum === undefined || value >= field.minimum) && (field.maximum === undefined || value <= field.maximum);
    case "date":
      return typeof value === "string" && date.safeParse(value).success &&
        (field.minimum === undefined || value >= field.minimum) && (field.maximum === undefined || value <= field.maximum);
    case "boolean":
      return typeof value === "boolean";
    case "select":
      return field.options.some(option => option.id === value);
    case "multi-select":
      return Array.isArray(value) && value.length >= (field.minSelected ?? 0) &&
        value.length <= (field.maxSelected ?? field.options.length) &&
        new Set(value).size === value.length && value.every(id => field.options.some(option => option.id === id));
  }
}

function validBounds(field: FormField) {
  switch (field.type) {
    case "text":
    case "multiline":
      return (field.minLength ?? 0) <= (field.maxLength ?? 4096);
    case "number":
    case "date":
      return field.minimum === undefined || field.maximum === undefined || field.minimum <= field.maximum;
    case "multi-select":
      return (field.minSelected ?? 0) <= (field.maxSelected ?? field.options.length) &&
        (field.maxSelected ?? field.options.length) <= field.options.length;
    default:
      return true;
  }
}

export const formFieldsSchema = z.array(formField).min(1).max(MAX_FORM_FIELDS).superRefine((fields, context) => {
  const ids = new Set<string>();
  fields.forEach((field, index) => {
    if (ids.has(field.id)) context.addIssue({ code: "custom", path: [index, "id"], message: "Field IDs must be unique." });
    ids.add(field.id);
    if (!validBounds(field)) context.addIssue({ code: "custom", path: [index], message: "Field limits conflict." });
    if (field.default !== undefined && !eligibleValue(field, field.default))
      context.addIssue({ code: "custom", path: [index, "default"], message: "The default must satisfy the field limits." });
  });
});

export const humanInputV2ConfigSchema = z.object({
  question: text(2000).refine(value => Boolean(value.trim())),
  message: text(2000).optional(),
  fields: formFieldsSchema,
}).strict();

export function validateFormValues(fields: FormField[], values: FormValues) {
  const known = new Set(fields.map(field => field.id));
  return Object.keys(values).every(key => known.has(key)) && fields.every(field => Object.hasOwn(values, field.id)
    ? eligibleValue(field, values[field.id]) : !field.required);
}

export function formDefaults(fields: FormField[]): FormValues {
  return Object.fromEntries(fields.flatMap(field => field.default === undefined ? [] : [[field.id, field.default]]));
}

/** Present accepted values against the immutable issued options. */
export function formAnswerText(field: FormField, value: FormValues[string]) {
  if (field.type === "select" || field.type === "multi-select") {
    return (Array.isArray(value) ? value : [value]).map(id => field.options.find(option => option.id === id)?.label ?? id).join(", ");
  }
  return String(value);
}
