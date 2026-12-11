import assert from "node:assert/strict";
import test from "node:test";
import { normalizeCodexPlan, parseCodexPlan } from "../dist/agent-plan.js";

test("normalises Codex plan updates with stable item identities, bounded text and independent progress",()=>{
 const first=normalizeCodexPlan([{step:"Inspect source",status:"pending"},{step:"Prepare results",status:"inProgress"}]);
 assert.equal(first.revision,1);
 assert.equal(first.items[1].status,"in_progress");
 const next=normalizeCodexPlan([{step:"Prepare results",status:"completed"},{step:"Inspect source",status:"completed"}],first);
 assert.equal(next.revision,2);
 assert.equal(next.items[0].id,first.items[1].id);
 assert.equal(next.items[1].id,first.items[0].id);
 assert.deepEqual(parseCodexPlan(next),next);
 assert.equal(normalizeCodexPlan([{step:"Unexpected",status:"in_progress"}]),undefined);
 assert.equal(normalizeCodexPlan([{step:"Prepare results",status:"pending"}],{...next,revision:24}),undefined);
 assert.doesNotMatch(JSON.stringify(normalizeCodexPlan([{step:"Bearer dummy-secret",status:"pending"}])),/dummy-secret/);
});
