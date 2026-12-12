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

  const graph=page.locator(".react-flow");
  await graph.evaluate(element=>element.scrollIntoView({block:"center"}));
  const graphNode=id=>graph.locator(`.react-flow__node[data-id="${id}"]`);
  const layoutOnly=page.getByRole("button",{name:"Save layout only"});
  const drag=async (from, dx, dy) => {
    await from.hover();
    const bounds=await from.boundingBox();
    assert.ok(bounds);
    const x=bounds.x+bounds.width/2, y=bounds.y+bounds.height/2;
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x+dx,y+dy,{steps:8});
    await page.mouse.up();
  };
  await graphNode("decision").waitFor();
  const nodeTransform=await graphNode("decision").evaluate(node=>node.style.transform);
  await drag(graphNode("decision"),0,65);
  assert.notEqual(await graphNode("decision").evaluate(node=>node.style.transform),nodeTransform);
  const waypoint=graph.getByRole("button",{name:"Move waypoint for connection agent-decision"});
  await drag(graph.getByRole("button",{name:"Add waypoint for connection agent-decision"}),0,-40);
  await waypoint.waitFor();
  await drag(waypoint,0,-20);
  const viewport=graph.locator(".react-flow__viewport");
  const originalViewport=await viewport.evaluate(node=>node.style.transform);
  await graph.getByRole("button",{name:"Zoom In",exact:false}).click();
  await page.waitForFunction(original=>document.querySelector(".react-flow__viewport").style.transform!==original,originalViewport);
  await page.getByText("Workflow changes are pending.",{exact:false}).waitFor({state:"hidden"});
  const [savedLayout]=await Promise.all([
    page.waitForResponse(response=>response.url().endsWith("/api/workflow-definitions/condition-editor/layout")&&response.request().method()==="PUT"),
    layoutOnly.click(),
  ]);
  assert.equal(savedLayout.status(),200);
  const {layout}=savedLayout.request().postDataJSON();
  assert.equal(layout.edgeWaypoints["agent-decision"].length,1);
  await page.getByText("Layout saved. No Workflow definition changes were pending.").waitFor();
  await page.reload();
  await waypoint.waitFor();
  await page.waitForFunction(({x,y,zoom})=>{
    const transform=getComputedStyle(document.querySelector(".react-flow__viewport")).transform;
    const matrix=new DOMMatrix(transform);
    return Math.abs(matrix.a-zoom)<0.001&&Math.abs(matrix.e-x)<0.01&&Math.abs(matrix.f-y)<0.01;
  },layout.viewport);
  const restoredNode=await graphNode("decision").evaluate(node=>new DOMMatrix(getComputedStyle(node).transform).f);
  assert.ok(Math.abs(restoredNode-layout.positions.decision.y)<0.01);

  const connections=page.getByRole("region",{name:"Connections"});
  await connections.getByRole("listitem").filter({hasText:/decision via true.*result/}).getByRole("button",{name:"Remove connection"}).click();
  const source=graphNode("decision").locator('.react-flow__handle.source[data-handleid="true"]');
  const target=graphNode("agent").locator('.react-flow__handle.target[data-handleid="in"]');
  await graph.scrollIntoViewIfNeeded();
  const start=await source.boundingBox(), end=await target.boundingBox();
  assert.ok(start&&end);
  await page.mouse.move(start.x+start.width/2,start.y+start.height/2);
  await page.mouse.down();
  await page.mouse.move(end.x+end.width/2,end.y+end.height/2,{steps:12});
  await page.mouse.up();
  await connections.getByRole("listitem").filter({hasText:/decision via true.*agent/}).waitFor();
  assert.equal(await layoutOnly.isEnabled(),false, "Adding a loop is a Workflow change");
  await page.getByRole("complementary",{name:"Workflow block palette"}).getByRole("button",{name:"Add Condition block",exact:true}).click();
  await graph.locator('.react-flow__node[data-id^="condition-"]').waitFor();
  assert.equal(await layoutOnly.isEnabled(),false, "Adding a block is a Workflow change");
  assert.ok(!fixture.calls.some(call=>call.pathname.startsWith("/v1/agents/")||call.hostname==="api.openai.com"));
  console.log("Workflow Condition and Agent team browser authoring passed.");
} finally {
  await browser?.close();
  await fixture.worker.dispose();
}
