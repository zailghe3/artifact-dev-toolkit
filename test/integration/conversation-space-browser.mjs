import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { createFixture } from "../fixtures/worker-ui-fixture.mjs";

const desktop = { width: 1366, height: 768 };
const wide = { width: 1680, height: 900 };
const mobile = { width: 390, height: 720 };

async function assertWithinViewport(locator, viewport) {
  const box = await locator.boundingBox();
  assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height);
}

async function assertNoOverflow(page) {
  for (const item of [page.locator("html"), page.getByRole("region", { name: "Message timeline" })]) {
    assert.ok(await item.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  }
}

async function assertBefore(first, second) {
  const secondElement = await second.elementHandle();
  assert.ok(await first.evaluate((node, target) => Boolean(node.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING), secondElement));
}

async function assertFocus(locator) {
  await locator.and(locator.page().locator(":focus")).waitFor();
}

export async function checkConversationSpace(page, origin, captureDirectory) {
  const id = randomUUID(), turnId = randomUUID(), runId = randomUUID();
  const groupTurn = randomUUID(), groupRun = randomUUID(), alternateId = randomUUID();
  const fileId = randomUUID(), versionId = randomUUID();
  const now = new Date().toISOString();
  const target = { kind: "workflow", id: "advisor" };
  const conversation = { id, title: "Conversation layout fixture", target, createdAt: now, updatedAt: now };
  const markdown = "**Exact  passage.**\n\n" + ("A readable response with enough words to wrap across several lines. ".repeat(8)) +
    "\n\n" + ["| Column |".repeat(15), "| ---- |".repeat(15), "| Result |".repeat(15)].map(row => row.replaceAll("||", "|")).join("\n") +
    "\n\n~~~text\n" + "wide-code".repeat(38) + "\n~~~";
  const makeTurn = (ordinal, outputId, outputRun) => ({
    ordinal, id: outputId, runId: outputRun, status: "succeeded", generation: 1, createdAt: now, targetName: "Repository Advisor",
    message: "An example user message", definitionChanged: false, summaryUsed: false, omittedHistory: 0, requestedExactTurnIds: [], sections: [],
  });
  const first = { ...makeTurn(1, turnId, runId), sections: [{ id: `${runId}:output`, markdown }] };
  const sections = [
    { id: "summary", label: "Summary", contentSource: "display", markdown: "**First output**" },
    { id: "evidence", label: "Evidence", contentSource: "display", markdown: "_Second output_" },
  ];
  const group = { ...makeTurn(2, groupTurn, groupRun), content: {
    items: sections.map((section, index) => ({ kind: "display", sequence: index + 1, section })),
    before: null, revision: "1", observedAt: now,
  } };
  const detail = {
    conversation, turns: [first, group], earlier: null, head: null, retryEligible: false, awaitingToolReview: false,
    alternatives: [{ id: alternateId, title: "Existing branch", sourceTurnId: groupTurn, mode: "branch" }],
  };
  const version = { fileId, id: versionId, filename: "Library brief.txt", size: 24, mediaType: "text/plain", hasText: true, image: false };
  const forks = [];
  await page.route(/\/api\/conversations(?:[/?]|$)/, async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.endsWith("/targets"))
      return route.fulfill({ json: { targets: [{ ...target, name: "Repository Advisor" }] } });
    if (url.pathname.endsWith("/settings"))
      return route.fulfill({ json: [{ name: "Repository Advisor", adapter: "openai-agents", model: "gpt-5" }] });
    if (request.method() === "POST") {
      const body = request.postDataJSON();
      forks.push(body);
      return route.fulfill({ status: 201, json: {
        conversationId: body.conversationId ?? body.id, turnId: body.turnId ?? turnId, runId, replay: false,
      } });
    }
    if (url.pathname === "/api/conversations")
      return route.fulfill({ json: { items: [conversation], next: null } });
    return route.fulfill({ json: detail });
  });
  await page.route("**/api/workflow-runs/*/evidence?*", async route => {
    const url = new URL(route.request().url());
    assert.ok([runId, groupRun].some(run => url.pathname.endsWith(`/${run}/evidence`)));
    if (url.searchParams.get("view") === "outputs") return route.fulfill({ json: sections });
    return route.fulfill({ json: { entries: [], completed: 0, before: null, revision: "1" } });
  });
  await page.route("**/api/files?*", route =>
    route.fulfill({ json: new URL(route.request().url()).searchParams.get("action") === "excerpt"
      ? { text: "Text in the library file", limited: false }
      : { files: [{ id: fileId, name: version.filename, current: version }], nextOffset: null } }));

  await page.setViewportSize(desktop);
  await page.addInitScript(() => {
    localStorage.setItem("artifact-library-theme", new URLSearchParams(location.search).has("conversation") ? "dark" : "light");
  });
  await page.goto(origin + "/conversations");
  const main = page.getByRole("main");
  const heading = main.getByRole("heading", { name: "Conversations", exact: true });
  await heading.waitFor({ state: "attached" });
  assert.equal(await heading.count(), 1);
  assert.ok((await heading.boundingBox()).height <= 1, "The page title is available to assistive technology without a visible heading row");
  await main.getByRole("heading", { name: "Start a conversation" }).waitFor();
  assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
  const sidebar = page.getByRole("complementary", { name: "Conversation history" });
  const history = sidebar.getByRole("button", { name: "History", exact: true });
  const grip = sidebar.getByRole("separator", { name: "Resize conversation history" });
  const search = sidebar.getByRole("searchbox", { name: "Search conversations" });
  const saved = sidebar.getByRole("link", { name: conversation.title });
  const shortcuts = sidebar.getByRole("button", { name: "Conversation shortcuts" });
  await saved.waitFor();
  assert.equal(await sidebar.getByRole("link", { name: "Run history", exact: true }).getAttribute("href"), "/workflows/runs");

  await grip.press("Home");
  const min = Number(await grip.getAttribute("aria-valuemin"));
  assert.equal((await sidebar.boundingBox()).width, min);
  await grip.press("ArrowLeft");
  assert.equal((await sidebar.boundingBox()).width, min);
  await grip.press("End");
  const max = Number(await grip.getAttribute("aria-valuemax"));
  assert.equal((await sidebar.boundingBox()).width, max);
  await grip.press("ArrowRight");
  assert.equal((await sidebar.boundingBox()).width, max);

  const handle = await grip.boundingBox();
  const gripX = handle.x + handle.width / 2;
  const gripY = handle.y + handle.height / 2;
  await page.mouse.move(gripX, gripY);
  await page.mouse.down();
  await page.mouse.move(gripX - 88, gripY, { steps: 5 });
  await page.mouse.up();
  const chosen = (await sidebar.boundingBox()).width;
  assert.equal(chosen, max - 88);
  await history.press("Enter");
  assert.ok((await sidebar.boundingBox()).width <= 56);
  assert.equal(await search.isVisible(), false);
  await sidebar.getByRole("link", { name: "New conversation" }).waitFor();
  if (captureDirectory) await page.screenshot({ path: `${captureDirectory}/history-rail.png` });
  const timeline = page.getByRole("region", { name: "Message timeline" });
  assert.equal(Math.round((await timeline.boundingBox()).x), Math.round((await sidebar.boundingBox()).x + (await sidebar.boundingBox()).width));
  await shortcuts.press("ArrowDown");
  assert.equal(await page.getByRole("menuitem", { name: "Run history" }).getAttribute("href"), "/workflows/runs");
  await page.keyboard.press("Escape");
  await assertFocus(shortcuts);
  await page.reload();
  await shortcuts.waitFor();
  await history.click();
  assert.equal((await sidebar.boundingBox()).width, chosen);
  await search.fill("Layout");
  await history.click();
  await history.click();
  assert.equal(await search.inputValue(), "Layout");

  await page.goto(origin + "/advisor");
  await main.getByRole("heading", { name: "Ask Advisor" }).waitFor();
  assert.equal(await sidebar.getByRole("link", { name: "Knowledge library" }).getAttribute("href"), "/advisor/knowledge");
  assert.equal(await sidebar.getByRole("link", { name: "Configure Advisor" }).getAttribute("href"), "/settings#advisor");
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  await page.locator('[contenteditable=true][aria-label="Message"]').waitFor();
  if (captureDirectory) await page.screenshot({ path: `${captureDirectory}/advisor-empty.png` });
  for (const viewport of [desktop, wide, mobile]) {
    await page.setViewportSize(viewport);
    await message.fill(Array.from({ length: 42 }, (_, index) => `Draft line ${index + 1}`).join("\n"));
    assert.ok(await message.evaluate(node => node.scrollHeight > node.clientHeight));
    await assertWithinViewport(page.getByRole("button", { name: "Send message" }), viewport);
    await assertNoOverflow(page);
    const attach = page.getByRole("button", { name: "Attach files" });
    assert.equal(await attach.count(), 1);
    await attach.press("ArrowDown");
    await page.getByRole("menuitem", { name: "Upload files" }).waitFor();
    await assertWithinViewport(page.getByRole("menu"), viewport);
    await page.getByRole("menuitem", { name: "Browse Files" }).waitFor();
    if (captureDirectory && viewport === mobile) await page.screenshot({ path: `${captureDirectory}/mobile-draft-menu.png` });
    await page.keyboard.press("Escape");
    await assertFocus(attach);
  }
  assert.equal(await grip.isVisible(), false);
  await history.click();
  await search.waitFor();
  assert.equal(await sidebar.getByRole("link", { name: "New conversation" }).isVisible(), true);
  await shortcuts.click();
  await page.getByRole("menuitem", { name: "Knowledge library" }).waitFor();
  await page.getByRole("menuitem", { name: "Configure Advisor" }).waitFor();
  await page.keyboard.press("Escape");
  await assertFocus(shortcuts);
  await search.press("Escape");
  assert.equal(await search.isVisible(), false);
  await assertFocus(history);

  await page.goto(origin + `/advisor?conversation=${id}`);
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  const firstTurn = page.getByRole("article", { name: "Turn 1" });
  const secondTurn = page.getByRole("article", { name: "Turn 2" });
  const followup = page.getByRole("textbox", { name: "Follow-up message" });
  const firstActions = firstTurn.getByRole("group", { name: "Response actions" });
  const raw = firstActions.getByRole("button", { name: "Show raw Markdown" });
  const responseText = firstTurn.getByText("Exact passage.", { exact: false }).filter({ visible: true });
  await raw.waitFor();
  const code = firstTurn.locator("pre").first();
  const table = firstTurn.getByLabel("Markdown table");
  await assertBefore(code, firstActions);
  await assertBefore(table, firstActions);
  const detailsLink = firstTurn.getByRole("link", { name: "Run details" });
  const activity = firstTurn.getByRole("button", { name: /^Workflow activity/ });
  assert.equal(await detailsLink.count(), 1);
  assert.equal(await detailsLink.getAttribute("href"), `/workflows/runs/${runId}`);
  assert.equal(await activity.getAttribute("aria-expanded"), "false");
  await activity.click();
  assert.equal(await activity.getAttribute("aria-expanded"), "true");
  const runRoute = `**/workflows/runs/${runId}`;
  await page.context().route(runRoute, route => route.fulfill({ contentType: "text/plain", body: "Exact Run details fixture" }));
  try {
    await detailsLink.evaluate(node => node.setAttribute("target", "_blank"));
    const [runPage] = await Promise.all([page.waitForEvent("popup"), detailsLink.click()]);
    await runPage.getByText("Exact Run details fixture").waitFor();
    assert.equal(new URL(runPage.url()).pathname, `/workflows/runs/${runId}`);
    await runPage.close();
  } finally { await page.context().unroute(runRoute); }
  assert.equal(await activity.getAttribute("aria-expanded"), "true");
  await activity.click();
  await detailsLink.waitFor();
  assert.equal(await activity.getAttribute("aria-expanded"), "false");

  const quote = firstActions.getByRole("button", { name: "Quote response passage" });
  await quote.click();
  const passage = page.getByRole("textbox", { name: "Select passage from response passage" });
  const textRange = await passage.evaluate(node => {
    const style = getComputedStyle(node);
    const bounds = node.getBoundingClientRect();
    const context = document.createElement("canvas").getContext("2d");
    context.font = `${style.fontSize} ${style.fontFamily}`;
    const x = bounds.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
    return {
      start: x + context.measureText("**").width,
      end: x + context.measureText("**Exact  passage.").width,
      y: bounds.top + parseFloat(style.borderTopWidth) + parseFloat(style.paddingTop) + parseFloat(style.fontSize) / 2,
    };
  });
  await page.mouse.move(textRange.start, textRange.y);
  await page.mouse.down();
  await page.mouse.move(textRange.end, textRange.y, { steps: 8 });
  await page.mouse.up();
  assert.equal(await passage.evaluate(node => node.value.slice(node.selectionStart, node.selectionEnd)), "Exact  passage.");
  await page.getByRole("button", { name: "Add selected quote" }).click();
  await assertFocus(quote);
  await page.getByText("1 reference", { exact: true }).waitFor();
  await raw.click();
  assert.equal(await firstTurn.locator("pre").textContent(), markdown);
  await firstActions.getByRole("button", { name: "Show rendered" }).click();
  await responseText.waitFor();
  await page.getByText("1 reference", { exact: true }).waitFor();
  const options = page.getByRole("button", { name: "Options", exact: true });
  await options.click();
  const quoted = page.getByRole("list", { name: "Selected references" }).getByText("“Exact passage.”");
  assert.equal(await quoted.getAttribute("title"), "Exact  passage.");
  await options.click();

  const workflowActions = secondTurn.getByRole("group", { name: "Workflow output actions" });
  const firstSection = secondTurn.getByRole("group", { name: "Actions for Summary" });
  const secondSection = secondTurn.getByRole("group", { name: "Actions for Evidence" });
  await assertBefore(secondSection, workflowActions);
  await firstSection.getByRole("button", { name: "Show raw Markdown" }).click();
  assert.equal(await secondTurn.locator("pre").textContent(), sections[0].markdown);
  await secondSection.getByRole("button", { name: "Show raw Markdown" }).waitFor();
  await firstSection.getByRole("button", { name: "Show rendered" }).click();
  const alternative = workflowActions.getByRole("button", { name: "Conversation alternatives (1)" });
  await alternative.click();
  await assertWithinViewport(page.getByRole("menu"), mobile);
  await page.getByRole("menuitem", { name: "Existing branch" }).waitFor();
  await page.getByRole("menuitem", { name: "Edit message" }).click();
  const edit = secondTurn.getByRole("region", { name: "Edit message" });
  await assertFocus(edit);
  const revised = edit.getByRole("textbox", { name: "Revised message" });
  await revised.press("ControlOrMeta+a");
  await page.keyboard.insertText("An edited historical message");
  await firstSection.getByRole("button", { name: "Show raw Markdown" }).click();
  assert.equal(await revised.textContent(), "An edited historical message");
  await firstSection.getByRole("button", { name: "Show rendered" }).click();
  await edit.getByRole("button", { name: "Attach files" }).click();
  await page.getByRole("menuitem", { name: "Browse Files" }).click();
  const browser = page.getByRole("dialog", { name: "Browse Files" });
  await assertWithinViewport(browser, mobile);
  await assertFocus(browser.getByRole("textbox", { name: "Search files" }));
  await browser.getByRole("button", { name: /Library brief.txt/ }).click();
  await assertFocus(edit.getByRole("button", { name: "Attach files" }));
  await edit.getByRole("link", { name: version.filename }).waitFor();
  await edit.getByRole("button", { name: "Send in new branch" }).click();
  await page.waitForURL(url => url.searchParams.get("conversation") === forks[0]?.conversationId);
  assert.deepEqual(forks[0].fork.point, { id: groupTurn, generation: 1 });
  assert.equal(forks[0].fork.mode, "edit");
  assert.equal(forks[0].message, "An edited historical message");
  assert.deepEqual(forks[0].files, [{ id: fileId, versionId }]);
  for (const [name, mode] of [["Regenerate response", "regenerate"], ["Branch from here", "branch"]]) {
    await page.goto(origin + `/conversations?conversation=${id}`);
    await alternative.click();
    const forkIndex = forks.length;
    await page.getByRole("menuitem", { name }).click();
    await page.waitForURL(url => url.searchParams.get("conversation") === (forks[forkIndex]?.conversationId ?? forks[forkIndex]?.id));
    const targetFork = forks[forkIndex];
    assert.equal(targetFork.fork.mode, mode);
    assert.deepEqual(targetFork.fork.point, { id: groupTurn, generation: 1 });
  }

  for (const viewport of [wide, mobile]) {
    await page.setViewportSize(viewport);
    await followup.waitFor();
    await assertNoOverflow(page);
    assert.ok(await code.evaluate(node => node.scrollWidth > node.clientWidth));
    const { x, width } = await timeline.boundingBox();
    const composer = await followup.boundingBox();
    assert.ok(composer.x - x >= 0 && composer.x - x < 30 && width - composer.width < 60);
    await code.scrollIntoViewIfNeeded();
    if (captureDirectory) await page.screenshot({ path: `${captureDirectory}/conversation-${viewport.width}.png` });
  }
}

if (import.meta.main) {
  const fixture = await createFixture(process.argv[2]);
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.ADT_TEST_CHROMIUM_PATH, timeout: 15_000 });
    const context = await browser.newContext();
    await context.addCookies([{ name: "__Host-adt_session", value: fixture.session,
      url: fixture.origin.replace("http:", "https:") + "/", secure: true, httpOnly: true }]);
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    await checkConversationSpace(page, fixture.origin, process.env.ADT_CONVERSATION_SCREENSHOTS);
    console.log("Conversation workspace browser checks passed.");
  } finally {
    await browser?.close();
    await fixture.worker.dispose();
  }
}
