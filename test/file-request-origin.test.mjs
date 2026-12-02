import assert from "node:assert/strict";
import test from "node:test";
import { browserMutationRejection } from "../lib/request-origin.ts";

test("binary upload opt-in preserves same-origin checks and the default JSON contract", () => {
  const path = "https://adt.example/api/files/file/version";
  const request = (origin, contentType, fetchSite = "same-origin") => new Request(path, { method: "PUT",
    headers: { origin, "sec-fetch-site": fetchSite, "content-type": contentType }, body: new Uint8Array([1, 2, 3]) });
  const sameOrigin = request("https://adt.example", "application/octet-stream");
  assert.equal(browserMutationRejection(sameOrigin)?.status, 415);
  assert.equal(browserMutationRejection(sameOrigin, "binary"), undefined);
  assert.equal(browserMutationRejection(request("https://external.example", "application/octet-stream"), "binary")?.status, 403);
  assert.equal(browserMutationRejection(request("https://adt.example", "application/octet-stream", "same-site"), "binary")?.status, 403);
  assert.equal(browserMutationRejection(request("https://adt.example", "text/plain"), "binary")?.status, 415);
});
