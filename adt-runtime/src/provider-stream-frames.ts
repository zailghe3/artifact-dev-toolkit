import { RuntimeFailure, executionFailureEvidenceSchema, type ExecutionFailureCause } from "./provider-execution.ts";
import { record, type ProviderBody } from "./provider-http.ts";
import type { ResponseSink } from "./response-stream-contract.ts";

const invalid = (cause:ExecutionFailureCause="response_schema_invalid") =>
  new RuntimeFailure("malformed_response","The provider did not complete a valid text stream.",{cause});
const unreadable = () => new RuntimeFailure("provider_start_ambiguous","The provider stream ended before the full response was received.",{cause:"response_body_unreadable"});
const tooLarge = () => new RuntimeFailure("output_too_large", "Provider output exceeded the permitted size.",{cause:"response_too_large"});

async function* frames(response: ProviderBody, format: "sse" | "ndjson") {
  const reader = response.body?.getReader();
  if (!reader) throw unreadable();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let buffer = "";
  let bytes = 0;
  let data: string[] = [];
  const decode = (line: string): unknown => {
    try { return JSON.parse(line); }
    catch { throw invalid("response_json_invalid"); }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw unreadable(); });
      if (value) bytes += value.byteLength;
      if (bytes > 8_000_000) throw tooLarge();
      try{buffer += done ? decoder.decode() + "\n\n" : decoder.decode(value, { stream: true });}
      catch{throw invalid("provider_stream_invalid_encoding")}
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).replace(/\r$/, "");
        buffer = buffer.slice(end + 1);
        if (format === "ndjson") {
          if (line.trim()) yield decode(line);
        } else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        else if (!line && data.length) {
          yield decode(data.join("\n"));
          data = [];
        }
      }
      if (done) return;
      if (buffer.length > 1_000_000) throw tooLarge();
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export const anthropicTextStream = (sink: ResponseSink) => async (response: ProviderBody) => {
  let text = "";
  let textBlock = false;
  let started = false;
  let done = false;
  let stopReason: unknown;
  let inputTokens: unknown;
  let outputTokens: unknown;
  for await (const event of frames(response, "sse")) {
    if (!record(event) || done && event.type !== "ping") throw invalid();
    if (event.type === "message_start") {
      if (started) throw invalid();
      started = true;
      if (record(event.message) && record(event.message.usage)) inputTokens = event.message.usage.input_tokens;
    } else if (event.type === "content_block_start") {
      if (!started || !record(event.content_block)) throw invalid();
      if (event.content_block.type === "tool_use") { await sink({ type: "discard" }); throw invalid(); }
      if (event.content_block.type === "text" && typeof event.content_block.text === "string") {
        textBlock = true;
        text += event.content_block.text;
        if (Buffer.byteLength(text, "utf8") > 262_144) throw tooLarge();
        await sink({ type: "text", delta: event.content_block.text });
      }
    } else if (event.type === "content_block_delta" && record(event.delta) && event.delta.type === "text_delta") {
      if (!started || typeof event.delta.text !== "string") throw invalid();
      textBlock = true;
      text += event.delta.text;
      if (Buffer.byteLength(text, "utf8") > 262_144) throw tooLarge();
      await sink({ type: "text", delta: event.delta.text });
    } else if (event.type === "message_delta") {
      if (record(event.delta)) stopReason = event.delta.stop_reason ?? stopReason;
      if (record(event.usage)) outputTokens = event.usage.output_tokens ?? outputTokens;
    } else if (event.type === "message_stop") done = started;
    else if (event.type === "error"){
      const upstreamCode=executionFailureEvidenceSchema.shape.upstreamCode.safeParse(record(event.error)?event.error.type:undefined).data;
      throw new RuntimeFailure("provider_start_ambiguous","The provider interrupted its response stream.",{cause:"provider_stream_rejected",upstreamCode});
    }
  }
  if (!started || !done || !textBlock) throw invalid("provider_stream_incomplete");
  return { type: "message", content: [{ type: "text", text }],
    ...(typeof stopReason === "string" ? { stop_reason: stopReason } : {}),
    ...(typeof inputTokens === "number" && typeof outputTokens === "number" ? { usage: { input_tokens: inputTokens, output_tokens: outputTokens } } : {}) };
};

export const ollamaTextStream = (sink: ResponseSink) => async (response: ProviderBody) => {
  let text = "";
  let done = false;
  let usage: { prompt_eval_count: number; eval_count: number } | undefined;
  for await (const event of frames(response, "ndjson")) {
    if (!record(event) || done || !record(event.message) || typeof event.message.content !== "string") throw invalid();
    if (Array.isArray(event.message.tool_calls) && event.message.tool_calls.length) { await sink({ type: "discard" }); throw invalid(); }
    text += event.message.content;
    if (Buffer.byteLength(text, "utf8") > 262_144) throw tooLarge();
    await sink({ type: "text", delta: event.message.content });
    done = event.done === true;
    if (done && typeof event.prompt_eval_count === "number" && typeof event.eval_count === "number")
      usage = { prompt_eval_count: event.prompt_eval_count, eval_count: event.eval_count };
  }
  if (!done) throw invalid("provider_stream_incomplete");
  return { done: true, message: { content: text }, ...usage };
};
