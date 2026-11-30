import { z } from "zod";
import { proposalLists } from "./advisor-proposal-contract.ts";
import { recommendationsVisualSchema } from "./evidence-contract.ts";

const heading = z.string().max(160);
const description = z.string().max(2000);
const quantity = z.number().min(-1e12).max(1e12);
const items = <T extends z.ZodType>(schema: T, max: number) => z.array(schema).max(max);
const chartValue = z.object({ label: heading, value: quantity }).strict();
const series = z.object({ label: heading, values: items(quantity, 80) }).strict();
const graphId = z.string().regex(/^[a-zA-Z0-9_-]{1,48}$/);
const visualBase = { version: z.literal(1), title: heading.optional() };

export const visualSchema = z.discriminatedUnion("kind", [
  recommendationsVisualSchema.extend(proposalLists).strict(),
  z.object({ ...visualBase, kind: z.literal("table"), columns: items(heading, 12).min(1),
    rows: items(items(z.union([heading, quantity, z.boolean(), z.null()]), 12), 100) }).strict()
    .refine(data => data.rows.every(row => row.length === data.columns.length)),
  z.object({ ...visualBase, kind: z.literal("comparison"),
    cards: items(z.object({ title: heading, summary: description, details: description.optional() }).strict(), 12) }).strict(),
  z.object({ ...visualBase, kind: z.literal("metrics"),
    metrics: items(z.object({ label: heading, value: z.union([quantity, heading]), unit: heading.optional(),
      detail: description.optional(), trend: z.enum(["up", "down", "steady"]).optional() }).strict(), 12) }).strict(),
  ...(["bar", "line"] as const).map(kind => z.object({ ...visualBase, kind: z.literal(kind),
    labels: items(heading, 80), series: items(series, 8) }).strict()
    .refine(data => data.series.every(item => item.values.length === data.labels.length))),
  z.object({ ...visualBase, kind: z.literal("pie"), slices: items(chartValue, 20) }).strict()
    .refine(data => data.slices.every(slice => slice.value >= 0)),
  z.object({ ...visualBase, kind: z.literal("timeline"),
    events: items(z.object({ when: heading, title: heading, detail: description.optional() }).strict(), 50) }).strict(),
  z.object({ ...visualBase, kind: z.literal("flowchart"),
    nodes: items(z.object({ id: graphId, label: heading }).strict(), 30),
    edges: items(z.object({ from: graphId, to: graphId, label: heading.optional() }).strict(), 50) }).strict()
    .refine(data => {
      const ids = new Set(data.nodes.map(node => node.id));
      return ids.size === data.nodes.length && data.edges.every(edge => ids.has(edge.from) && ids.has(edge.to));
    }),
]);

export const visualKinds = ["table", "comparison", "metrics", "bar", "line", "pie", "timeline", "flowchart", "recommendations"] as const;
export type Visual = z.infer<typeof visualSchema>;
const presentationSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("markdown") }).strict(),
  z.object({ mode: z.literal("plain") }).strict(),
  z.object({ mode: z.literal("structured"), kind: z.enum(visualKinds) }).strict(),
  z.object({ mode: z.literal("writing"), format: z.enum(["markdown", "plain"]), documentType: heading.optional() }).strict(),
]);
export const displayOutputV2ConfigSchema = z.object({ label: heading.optional(), presentation: presentationSchema }).strict();
export type DisplayPresentation = z.infer<typeof presentationSchema>;

export function parseVisual(raw: string, expected: Extract<DisplayPresentation, { mode: "structured" }>["kind"]) {
  if (new TextEncoder().encode(raw).length > 49_152) return { diagnostic: "Structured output exceeds the 48 KiB limit." };
  try {
    const result = visualSchema.safeParse(JSON.parse(raw));
    if (result.success && result.data.kind === expected) return { visual: result.data };
  } catch {
    return { diagnostic: "Structured output must be a valid JSON object." };
  }
  return { diagnostic: `Output does not match the version 1 ${expected} presentation schema.` };
}
