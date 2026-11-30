import assert from "node:assert/strict";
import test from "node:test";
import { providerPost } from "../dist/provider-http.js";

const secret = "synthetic-provider-credential";
const request = fetcher => providerPost("https://provider.example", {}, {}, 500, 200, { fetcher, uncertainBodyFailure: true });
const expectFailure = (category, cause, status) => error => {
  assert.equal(error.category, category);
  assert.equal(error.evidence.cause, cause);
  assert.equal(error.evidence.upstreamStatus, status);
  assert.ok(!JSON.stringify(error).includes(secret));
  return true;
};

test("Provider transport and response failures preserve cause and dispatch uncertainty", async () => {
  await assert.rejects(request(async () => {
    throw new TypeError(secret, { cause: Object.assign(new Error(secret), { code: "ECONNREFUSED" }) });
  }), expectFailure("provider_start_ambiguous", "connection_refused"));
  await assert.rejects(request(async () => {
    throw new DOMException(secret, "TimeoutError");
  }), expectFailure("provider_start_ambiguous", "timeout"));
  await assert.rejects(request(async () => new Response("{" + secret)),
    expectFailure("malformed_response", "response_json_invalid", 200));
  await assert.rejects(request(async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error(secret)); } }))),
    expectFailure("provider_start_ambiguous", "response_body_unreadable", 200));
});

test("Provider rate limiting and server failure preserve safe HTTP status without exposing upstream bodies", async () => {
  await assert.rejects(request(async () => new Response(secret, { status: 429 })), expectFailure("rate_limited", "http_rejected", 429));
  await assert.rejects(request(async () => new Response(secret, { status: 503 })), expectFailure("provider_start_ambiguous", "http_rejected", 503));
});

test("Provider redirects and a failed attempt to decode a rejection keep the original observation", async () => {
  let requests=0;
  await assert.rejects(request(async (_url,init) => {
    requests++;
    assert.equal(init.redirect,"manual");
    return new Response(null,{status:307,headers:{location:`https://elsewhere.invalid/${secret}`}});
  }),expectFailure("provider_start_ambiguous","unexpected_redirect",307));
  assert.equal(requests,1);
  await assert.rejects(providerPost("https://provider.example",{},{},500,200,{
    fetcher:async()=>new Response("{"+secret,{status:400}),classifyRejection:()=>undefined,
  }),error=>expectFailure("provider_rejected","http_rejected",400)(error)&&error.evidence.secondaryCause==="response_json_invalid");
});
