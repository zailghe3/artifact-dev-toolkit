import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createFixture } from "../fixtures/worker-ui-fixture.mjs";

const fixture=await createFixture(resolve(process.argv[2]),{workflowEditor:true});
let browser;
try {
  browser=await chromium.launch({executablePath:process.env.ADT_TEST_CHROMIUM_PATH,timeout:15_000});
  const context=await browser.newContext();
  await context.addCookies([{name:"__Host-adt_session",value:fixture.session,url:fixture.origin.replace("http:","https:")+"/",secure:true,httpOnly:true}]);
  const page=await context.newPage();
  page.setDefaultTimeout(15_000);
  const url=fixture.origin+"/workflows/definitions/condition-editor/edit";
  const unsigned=await fetch(fixture.origin+"/api/workflow-definitions/test-condition",{
    method:"POST",headers:{origin:fixture.origin,"content-type":"application/json"},body:"{}",
  });
  assert.equal(unsigned.status,401);
  const denied=await page.request.post(fixture.origin+"/api/workflow-definitions/test-condition",{
    headers:{origin:"https://other.invalid"},data:{config:{},sample:{}},
  });
  assert.equal(denied.status(),403);
  await page.goto(url);
  const condition=page.locator('[data-workflow-block="decision"]');
  await condition.locator("#configure-decision").click();
  await condition.getByRole("button",{name:"Upgrade to Condition v2"}).click();
  const save=page.getByRole("button",{name:"Save all changes"});
  await condition.getByText("Enable error connector").click();
  await condition.getByText(/plus one error route if enabled/).waitFor();
  assert.equal(await save.isEnabled(),false);
  await condition.getByText("Enable error connector").click();
  await condition.getByLabel("Evaluation mode").selectOption("advanced");
  await condition.getByLabel("Input source").selectOption("json");
  await condition.getByRole("textbox",{name:/^Expression/}).fill("unavailableFunction()");
  assert.equal(await save.isEnabled(),false);
  const expression='has(json.score) && json.score >= 80';
  await condition.getByRole("textbox",{name:/^Expression/}).fill(expression);
  await condition.locator("summary").filter({hasText:"Test expression"}).click();
  await condition.getByRole("button",{name:"Load majority voting example"}).click();
  await condition.getByRole("button",{name:"Run expression test"}).click();
  await condition.getByText("Result true. Route true.").waitFor();
  await condition.getByLabel("Input source").selectOption("json");
  await condition.getByRole("textbox",{name:/^Expression/}).fill(expression);
  await condition.getByLabel("Sample incoming content").fill('{"score":85}');
  await condition.getByRole("button",{name:"Run expression test"}).click();
  await condition.getByText("Result true. Route true.").waitFor();
  await condition.getByLabel("Sample incoming content").fill("not JSON");
  await condition.getByRole("button",{name:"Run expression test"}).click();
  await condition.getByText(/Route fail Run.*valid, unambiguous JSON/).waitFor();
  const agent=page.locator('[data-workflow-block="agent"]');
  await agent.locator("#configure-agent").click();
  await agent.locator("summary").filter({hasText:"Agent output contract"}).click();
  await agent.getByLabel("Output mode").selectOption("json");
  await agent.getByLabel("JSON Schema").fill('{"type":"object","required":["score"],"properties":{"score":{"type":"integer"}},"additionalProperties":false}');
  await agent.getByLabel("Sample Agent output").fill('{"score":85}');
  await agent.getByRole("button",{name:"Test schema"}).click();
  await agent.getByText("The sample satisfies the schema.").waitFor();
  const [saved]=await Promise.all([
    page.waitForResponse(response=>response.url().endsWith("/api/workflow-definitions/condition-editor")&&response.request().method()==="PUT"),
    save.click(),
  ]);
  assert.equal(saved.status(),200,saved.status()===200?undefined:await saved.text().catch(()=>"Workflow save response body unavailable."));
  await page.getByText("Workflow and layout saved.").waitFor();
  await page.reload();
  await condition.locator("#configure-decision").click();
  assert.equal(await condition.getByRole("textbox",{name:/^Expression/}).inputValue(),expression);
  await agent.locator("#configure-agent").click();
  await agent.locator("summary").filter({hasText:"Agent output contract"}).click();
  assert.equal(await agent.getByLabel("Output mode").inputValue(),"json");
  assert.equal(JSON.parse(await agent.getByLabel("JSON Schema").inputValue()).properties.score.type,"integer");
  const agentUrl=fixture.origin+"/workflows/agents/research/edit";
  await page.goto(agentUrl);
  const team=page.getByRole("group",{name:"Authorised team"});
  await team.getByLabel("Find an Agent").fill("workbook totals");
  await team.getByLabel("Add team member").selectOption("data-specialist");
  await team.getByText("Checks workbook totals.").waitFor();
  await page.getByLabel("Maximum depth").fill("1");
  await page.getByLabel("Show Agent-reported plans and progress").check();
  const [savedAgent]=await Promise.all([
    page.waitForResponse(response=>response.url().endsWith("/api/workflow-agents/research")&&response.request().method()==="PUT"),
    page.getByRole("button",{name:"Save changes"}).click(),
  ]);
  assert.equal(savedAgent.status(),200,savedAgent.status()===200?undefined:await savedAgent.text().catch(()=>"Agent save response body unavailable."));
  await page.goto(agentUrl);
  await team.getByRole("button",{name:"Remove Data Specialist"}).waitFor();
  assert.equal(await page.getByLabel("Maximum depth").inputValue(),"1");
  assert.equal(await page.getByLabel("Show Agent-reported plans and progress").isChecked(),true);
  await page.goto(url);
  await agent.locator("#configure-agent").click();
  await agent.locator("summary").filter({hasText:"Delegation restrictions"}).click();
  await agent.getByRole("checkbox",{name:"Data Specialist",exact:true}).uncheck();
  const [narrowed]=await Promise.all([
    page.waitForResponse(response=>response.url().endsWith("/api/workflow-definitions/condition-editor")&&response.request().method()==="PUT"),
    save.click(),
  ]);
  assert.equal(narrowed.status(),200,narrowed.status()===200?undefined:await narrowed.text().catch(()=>"Workflow save response body unavailable."));
  await page.reload();
  await agent.locator("#configure-agent").click();
  await agent.locator("summary").filter({hasText:"Delegation restrictions"}).click();
  assert.equal(await agent.getByRole("checkbox",{name:"Data Specialist",exact:true}).isChecked(),false);
  assert.ok(!fixture.calls.some(call=>call.pathname.startsWith("/v1/agents/")||call.hostname==="api.openai.com"));
  console.log("Workflow Condition and Agent team browser authoring passed.");
} finally {
  await browser?.close();
  await fixture.worker.dispose();
}
