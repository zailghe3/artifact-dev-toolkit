import assert from "node:assert/strict";
import test from "node:test";
import { anthropicTextStream, ollamaTextStream } from "../dist/provider-stream-frames.js";
import { mergeResponseStreams } from "../dist/response-stream-contract.js";

const frames = events => events.map(data => `data: ${JSON.stringify(data)}\r\n\r\n`).join("");
const event = (type, fields = {}) => ({ type, ...fields });

test("Anthropic consumes native text deltas before the message finishes and omits private frame fields", async () => {
  const observed = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let observeFirst;
  const partial = new Promise(resolve => { observeFirst = resolve; });
  const encoder = new TextEncoder();
  const response = new Response(new ReadableStream({
    async start(controller) {
      const send = events => controller.enqueue(encoder.encode(frames(events)));
      send([event("message_start"), event("content_block_start", { content_block: { type: "thinking", thinking: "private thought" } }),
        event("content_block_delta", { delta: { type: "text_delta", text: "First part" } })]);
      await gate;
      send([event("content_block_delta", { delta: { type: "text_delta", text: " and last." } }), event("message_stop")]);
      controller.close();
    },
  }));
  const complete = anthropicTextStream(async value => { observed.push(value); observeFirst(); })(response);
  try {
    await partial;
    assert.deepEqual([...observed], [{ type: "text", delta: "First part" }]);
  } finally { release(); }
  assert.deepEqual(await complete, { type: "message", content: [{ type: "text", text: "First part and last." }] });
});

test("tool frames discard provisional text and interrupted NDJSON cannot become a provider result", async () => {
  const seen = [];
  const input = new Response(frames([event("message_start"), event("content_block_delta", { delta: { type: "text_delta", text: "Abandoned" } }),
    event("content_block_start", { content_block: { type: "tool_use", input: { secret: "private call" } } })]));
  await assert.rejects(anthropicTextStream(async value => { seen.push(value); })(input), { category: "malformed_response" });
  assert.deepEqual(seen, [{ type: "text", delta: "Abandoned" }, { type: "discard" }]);
  const line = JSON.stringify({ message: { content: "Open", thinking: "private" }, done: false });
  await assert.rejects(ollamaTextStream(async value => { seen.push(value); })(new Response(line)), { category: "malformed_response" });
  const closed = JSON.stringify({ message: { content: " closed" }, done: true });
  const result = await ollamaTextStream(async value => { seen.push(value); })(new Response(`${line}\n${closed}\n`));
  assert.equal(result.message.content, "Open closed");
  assert.ok(seen.every(value => value.delta !== "private"));
});

test("browser snapshots ignore stale generations and duplicate or out-of-order updates for an activation", () => {
  const live = { activationId: "a", generation: 2, revision: 4, state: "provisional", text: "Newest" };
  const current = mergeResponseStreams({}, [live], 2);
  const unchanged = mergeResponseStreams(current, [live, { ...live, revision: 3, text: "Older" }, { ...live, generation: 1, revision: 5 }], 2);
  assert.equal(unchanged, current);
  const final = mergeResponseStreams(current, [{ ...live, revision: 6, state: "committed", text: "" }], 2);
  assert.equal(final.a.state, "committed");
  assert.equal(final.a.text, "");
});
