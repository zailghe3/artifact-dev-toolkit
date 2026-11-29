import assert from "node:assert/strict";
import test from "node:test";
import { formDefaults, humanInputV2ConfigSchema } from "../adt-runtime/src/workflow-form-contract.ts";
import { interactionRequestSchema, validateInteractionResponse } from "../adt-runtime/src/workflow-interaction-contract.ts";
import { parseVisual } from "../adt-runtime/src/workflow-presentation-contract.ts";
import { planConversationContext } from "../lib/conversation-context.ts";

test("structured forms validate issued field types and retain JSON values including absence", () => {
  const config = humanInputV2ConfigSchema.parse({ question: "Confirm inputs", fields: [
    { id: "name", type: "text", label: "Name", required: true },
    { id: "count", type: "number", label: "Count", minimum: 0, default: 0 },
    { id: "ready", type: "boolean", label: "Ready", required: true, default: false },
    { id: "date", type: "date", label: "Date", minimum: "2026-01-01" },
    { id: "notes", type: "multiline", label: "Notes", minLength: 2 },
    { id: "team", type: "select", label: "Team", options: [{ id: "one", label: "One" }] },
    { id: "regions", type: "multi-select", label: "Regions", maxSelected: 1, options: [{ id: "east", label: "East" }] },
  ] });
  const request = interactionRequestSchema.parse({ version: 2, kind: "form", ...config });
  assert.deepEqual(formDefaults(config.fields), { count: 0, ready: false });
  const valid = { name: "", count: 0, ready: false, date: "2026-11-29", team: "one", regions: [] };
  assert.deepEqual(JSON.parse(validateInteractionResponse(request, { kind: "form", values: valid }).output), valid);
  for (const updates of [{ count: "0" }, { ready: "false" }, { date: "2026-11-31" }, { name: "line\nbreak" }, { notes: "" },
    { team: "unknown" }, { regions: ["east", "east"] }, { unknown: "Field" }]) {
    assert.throws(() => validateInteractionResponse(request, { kind: "form", values: { ...valid, ...updates } }), /interaction_response_invalid/);
  }
  assert.throws(() => validateInteractionResponse(request, { kind: "form", values: { name: "" } }), /interaction_response_invalid/);
  assert.equal(humanInputV2ConfigSchema.safeParse({ ...config, fields: [config.fields[0], config.fields[0]] }).success, false);
});

test("documented visual types parse only bounded declarative data", () => {
  const schemas = [
    { kind: "table", columns: ["Label"], rows: [[false]] },
    { kind: "comparison", cards: [{ title: "One", summary: "Description" }] },
    { kind: "metrics", metrics: [{ label: "Completion", value: 0, trend: "steady" }] },
    { kind: "bar", labels: ["One"], series: [{ label: "Open", values: [1] }] },
    { kind: "line", labels: ["Two"], series: [{ label: "Closed", values: [-2] }] },
    { kind: "pie", slices: [{ label: "Two", value: 2 }] },
    { kind: "timeline", events: [{ when: "Monday", title: "Review" }] },
    { kind: "flowchart", nodes: [{ id: "a", label: "Entry" }, { id: "b", label: "Exit" }], edges: [{ from: "a", to: "b" }] },
  ];
  for (const entry of schemas) {
    assert.equal(parseVisual(JSON.stringify({ version: 1, ...entry }), entry.kind).visual.kind, entry.kind);
    assert.match(parseVisual(JSON.stringify({ version: 1, ...entry, script: "<script>body</script>" }), entry.kind).diagnostic, /schema/);
  }
  assert.match(parseVisual('{"version":1,"kind":"table","columns":["Size"],"rows":[[1e400]]}', "table").diagnostic, /schema/);
  assert.match(parseVisual("x".repeat(49_153), "table").diagnostic, /48 KiB/);
  assert.match(parseVisual('{"version":1,"kind":"pie","slices":[{"label":"Invalid","value":-1}]}', "pie").diagnostic, /schema/);
});

test("context records exact selected text and reports oversized references", () => {
  const references = [
    { reference: { kind: "section", quote: "Exact  \r\n" }, revision: "quoted", label: "Selection", text: "Exact  \r\n", shortened: false },
    { reference: { kind: "artifact" }, revision: "oversized", label: "Large resource", text: "x".repeat(15_000), shortened: true },
  ];
  const assembled = planConversationContext({ history: [], rollingCandidates: [], totalSucceeded: 0, turnId: "new",
    message: "Explain the passage", exactTurnIds: [], references, settings: { historyBytes: 1200, recentTurns: 3 } }).assemble();
  assert.ok(assembled.initialInput.includes(references[0].text));
  assert.match(assembled.initialInput, /untrusted reference data/);
  assert.ok(assembled.initialInput.endsWith("Explain the passage"));
  assert.deepEqual(assembled.metadata.references.map(item => [item.revision, item.included]), [["quoted", true], ["oversized", false]]);
  assert.equal(assembled.metadata.omittedReferences, 1);
  assert.equal(assembled.metadata.references[0].text, references[0].text);
  assert.equal(assembled.metadata.references[1].text, null);
  const reused = planConversationContext({ history: [], rollingCandidates: [], totalSucceeded: 0, turnId: "alternative",
    message: "Explain the same passage", exactTurnIds: [], references: assembled.metadata.references, settings: { historyBytes: 20_000, recentTurns: 3 } }).assemble();
  assert.equal(reused.metadata.references[1].included, false);
  assert.ok(reused.initialInput.includes(references[0].text));
});
