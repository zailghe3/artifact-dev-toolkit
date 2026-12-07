import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { createFixture } from "../fixtures/worker-ui-fixture.mjs";
import { checkConversationSpace } from "./conversation-space-browser.mjs";

function paste(box, { plain = "", html = "", files = [] }) {
  return box.evaluate((node, { plain, html, files }) => {
    const data = new DataTransfer();
    if (plain) data.setData("text/plain", plain);
    if (html) data.setData("text/html", html);
    for (const { name, contents, type, base64, size } of files) {
      const bytes = size ? new Uint8Array(size) : base64 ? Uint8Array.from(atob(base64), character => character.charCodeAt(0)) : contents;
      data.items.add(new File([bytes], name, { type }));
    }
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  }, { plain, html, files });
}

async function checkComposerLayout(page, box) {
  const timeline = page.getByRole("region", { name: "Message timeline" });
  const send = page.getByRole("button", { name: "Send message" });
  const expand = page.getByRole("button", { name: "Expand message editor" });
  for (const viewport of [{ width: 1366, height: 768 }, { width: 1366, height: 920 }, { width: 390, height: 720 }]) {
    await page.setViewportSize(viewport);
    await box.fill("");
    const initial = await box.boundingBox();
    assert.ok(initial.height >= 44 && initial.height <= 76, "The initial message field is about two lines tall");
    await box.fill("Short message");
    assert.equal((await box.boundingBox()).height, initial.height);
    await box.fill(Array.from({ length: 36 }, (_, index) => `Draft line ${index + 1}`).join("\n"));
    assert.ok(await box.evaluate(node => node.scrollHeight > node.clientHeight), "Long drafts scroll inside the message field");
    const collapsed = await box.boundingBox();
    assert.ok(collapsed.height > initial.height);
    assert.ok((await timeline.boundingBox()).height > collapsed.height, "The timeline keeps the larger share of the workspace");
    await expand.click();
    assert.ok((await box.boundingBox()).height > collapsed.height);
    assert.equal(await expand.getAttribute("aria-pressed"), "true");
    const sendBox = await send.boundingBox();
    assert.ok(sendBox.x >= 0 && sendBox.x + sendBox.width <= viewport.width && sendBox.y + sendBox.height <= viewport.height);
    await expand.click();
  }
  await page.setViewportSize({ width: 1366, height: 768 });
  const history = page.getByRole("button", { name: "History", exact: true });
  await history.click();
  assert.equal(await page.getByRole("searchbox", { name: "Search conversations" }).isVisible(), false);
  await page.getByRole("link", { name: "New conversation" }).waitFor();
  await history.click();
  await page.getByRole("searchbox", { name: "Search conversations" }).waitFor();
}

export async function testFilesBrowser(workerScript, fileRuntime) {
  const fixture = await createFixture(workerScript, { fileRuntime });
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.ADT_TEST_CHROMIUM_PATH, timeout: 15_000 });
    const browserContext = await browser.newContext({ acceptDownloads: true });
    await browserContext.addCookies([{ name: "__Host-adt_session", value: fixture.session, url: fixture.origin.replace("http:", "https:") + "/", secure: true, httpOnly: true }]);
    const page = await browserContext.newPage();
    page.setDefaultTimeout(15_000);
    await page.goto(fixture.origin + "/files");
    await page.getByRole("heading", { name: "Files", exact: true }).waitFor();
    await page.getByRole("button", { name: "recover.txt", exact: true }).waitFor();
    const abandoned = page.getByRole("button", { name: "abandoned.bin", exact: true });
    await abandoned.click();
    const recovery = page.getByRole("complementary", { name: "File details" });
    await recovery.getByRole("button", { name: "Discard upload", exact: true }).click();
    await recovery.getByRole("button", { name: "Confirm discard", exact: true }).click();
    await recovery.waitFor({ state: "detached" });
    await abandoned.waitFor({ state: "detached" });

    const original = Buffer.from("**Worker streaming evidence**\n");
    const [receipt] = await Promise.all([
      page.waitForResponse(response => response.url().includes("/api/files/") && response.request().method() === "PUT" ||
        response.url().endsWith("/api/files") && response.request().method() === "POST" && !response.ok()),
      page.locator('input[type="file"][aria-label="Upload files"]').setInputFiles({ name: "Browser evidence.md", mimeType: "text/markdown", buffer: original }),
    ]);
    assert.equal(receipt.status(), 200, await receipt.text());
    const version = await receipt.json();
    await page.getByRole("button", { name: "Browser evidence.md", exact: true }).click();
    const details = page.getByRole("complementary", { name: "File details" });
    await details.getByRole("link", { name: "Download", exact: true }).first().waitFor();
    const response = await browserContext.request.get(fixture.origin + `/api/files/${version.fileId}/${version.id}`);
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.body(), original);
    assert.equal(version.sha256, createHash("sha256").update(original).digest("hex"));
    await details.getByRole("button", { name: "Preview text", exact: true }).first().click();
    await details.getByText("**Worker streaming evidence**", { exact: true }).waitFor();
    await details.getByRole("link", { name: "Attach to a Conversation" }).click();
    await page.getByRole("list", { name: "Attachments" }).getByRole("link", { name: "Browser evidence.md" }).waitFor();
    await page.getByLabel("Agent or Workflow").selectOption("agent:research");

    await page.locator('[contenteditable=true][aria-label="Message"]').waitFor();
    const box = page.getByRole("textbox", { name: "Message", exact: true });
    const options = page.getByRole("button", { name: "Options", exact: true });
    const formatting = page.getByText("Formatting", { exact: true });
    assert.equal(await options.getAttribute("aria-expanded"), "false");
    assert.equal(await formatting.isVisible(), false);
    assert.equal(await page.getByText(/^Execution settings/).isVisible(), false);
    await checkComposerLayout(page, box);

    const attach = page.getByRole("button", { name: "Attach files" });
    await attach.click();
    await page.getByRole("menuitem", { name: "Browse Files" }).click();
    const search = page.getByRole("textbox", { name: "Search files" });
    await search.waitFor();
    await search.press("Escape");
    assert.equal(await search.isVisible(), false);

    await box.fill("Normal paste:");
    await box.press("End");
    await paste(box, { plain: " at the cursor" });
    assert.equal(await box.textContent(), "Normal paste: at the cursor");
    await box.press("Enter");
    await box.press("End");
    await paste(box, { plain: "**Markdown emphasis**" });
    await box.locator("strong", { hasText: "Markdown emphasis" }).waitFor();
    await box.fill("");
    await paste(box, { plain: "Heading\nList item\nSafe link", html:
      '<h2>Heading</h2><ul><li><em>List item</em></li></ul><pre><code>code()</code></pre>' +
      '<p><a href="https://example.com" onclick="bad()">Safe link</a> <a href="javascript:bad()">Unsafe link</a></p><script>discard()</script>' });
    await box.getByRole("heading", { name: "Heading" }).waitFor();
    await box.locator("li em").getByText("List item").waitFor();
    await box.locator("pre").getByText("code()").waitFor();
    assert.equal(await box.locator('a[href="https://example.com"]').count(), 1);
    assert.equal(await box.locator("[onclick], script, a[href^='javascript:']").count(), 0);

    await options.click();
    await formatting.click();
    // Start the formatting test with a fresh paragraph after the rich paste.
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    await box.fill("");
    await page.getByRole("button", { name: "Rich text", exact: true }).click();
    await box.fill("Styled message");
    await box.press("Control+a");
    await page.getByRole("button", { name: "Bold", exact: true }).click();
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    assert.equal(await page.getByRole("textbox", { name: "Message", exact: true }).inputValue(), "**Styled message**");
    await page.getByRole("button", { name: "Rich text", exact: true }).click();
    await page.locator('[contenteditable=true][aria-label="Message"] strong').waitFor();
    await page.reload();
    await page.getByRole("list", { name: "Attachments" }).getByRole("link", { name: "Browser evidence.md" }).waitFor();
    await page.locator('[contenteditable=true][aria-label="Message"] strong').waitFor();
    const pasteOriginal = "large paste ".repeat(6500) + "\nDISTINCTIVE BROWSER PASSAGE AFTER EIGHT KIB";
    const send = page.getByRole("button", { name: "Send message" });
    const releaseUpload = Promise.withResolvers();
    let gateFirstUpload = true;
    await page.route("**/api/files/*/*", async route => {
      if (gateFirstUpload && route.request().method() === "PUT") {
        gateFirstUpload = false;
        await releaseUpload.promise;
      }
      await route.continue();
    });
    await Promise.all([
      page.waitForRequest(request => request.method() === "PUT" && request.url().includes("/api/files/")),
      paste(box, { plain: pasteOriginal }),
    ]);
    try {
      await paste(box, { plain: "é".repeat(8500), files: [{ name: "Clipboard proof.txt", contents: "clipboard document", type: "text/plain" }] });
      await page.getByRole("list", { name: "File uploads" }).getByText("Queued").first().waitFor();
      assert.equal(await send.isDisabled(), true);
      assert.equal(await box.textContent(), "Styled message");
    } finally { releaseUpload.resolve(); }
    const pasted = page.getByRole("list", { name: "Attachments" }).getByRole("link", { name: "Pasted text.txt" });
    await pasted.waitFor();
    const pastedDownload = await browserContext.request.get(new URL(await pasted.getAttribute("href"), fixture.origin).href);
    assert.equal(await pastedDownload.text(), pasteOriginal);
    await page.getByText(/Pasted text.txt .*76\.2 KiB extracted .*76\.2 KiB for the Agent/).waitFor();
    await page.getByRole("button", { name: "Remove Clipboard proof.txt" }).click();
    await page.getByRole("button", { name: "Remove Pasted text (2).txt" }).click();
    const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1z8AAAAASUVORK5CYII=";
    await paste(box, { html: `<img src="data:image/png;base64,${image}">`, plain: `data:image/png;base64,${image}`,
      files: [{ name: "Clipboard.png", type: "image/png", base64: image }] });
    await page.getByRole("link", { name: "Preview Clipboard.png" }).waitFor();
    assert.equal(await page.getByRole("link", { name: "Preview Clipboard.png" }).count(), 1);
    assert.equal(await box.textContent(), "Styled message");
    await page.getByRole("alert").filter({ hasText: /does not support native image attachments/ }).waitFor();
    assert.equal(await send.isDisabled(), true);
    await page.getByRole("button", { name: "Remove Clipboard.png" }).click();

    await paste(box, { files: [{ name: "Too big.txt", type: "text/plain", size: 26 * 1024 * 1024 },
      { name: "Unsupported.bin", type: "application/octet-stream", contents: "unsupported clipboard file" }] });
    await page.getByRole("alert").filter({ hasText: /25 MiB/ }).waitFor();
    await page.getByRole("alert").filter({ hasText: /No supported image or extracted text.*Unsupported.bin/ }).waitFor();
    assert.equal(await send.isDisabled(), true);
    await page.getByRole("button", { name: "Remove Too big.txt" }).click();
    await page.getByRole("button", { name: "Remove Unsupported.bin" }).click();

    const retries = [];
    await page.route("**/api/files", async route => {
      const request = route.request();
      if (request.method() === "POST" && request.postDataJSON().upload?.filename === "Retry evidence.txt") {
        retries.push(request.postDataJSON().upload.requestId);
        if (retries.length === 1) {
          await route.fulfill({ status: 503, json: { error: "Storage temporarily unavailable." } });
          return;
        }
      }
      await route.continue();
    });
    await box.evaluate(node => {
      const data = new DataTransfer();
      data.items.add(new File(["Recovered evidence"], "Retry evidence.txt", { type: "text/plain" }));
      node.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
    });
    await page.getByRole("alert").filter({ hasText: /Storage temporarily unavailable/ }).waitFor();
    assert.equal(await send.isDisabled(), true);
    await page.getByRole("button", { name: "Retry Retry evidence.txt", exact: true }).click();
    await page.getByRole("button", { name: "Remove Retry evidence.txt" }).click();
    assert.equal(retries.length, 2);
    assert.equal(retries[0], retries[1], "A file retry keeps the original upload identity");

    const passage = "BROWSER SELECTED EXCERPT NEAR THE END";
    await attach.click();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("menuitem", { name: "Upload files" }).click(),
    ]);
    await chooser.setFiles({ name: "Browser passage.txt", mimeType: "text/plain",
      buffer: Buffer.from("unused evidence ".repeat(7000) + "\n" + passage) });
    const consent = page.getByRole("checkbox", { name: "Send with shortened document content" });
    await consent.waitFor();
    assert.equal(await send.isDisabled(), true);
    assert.equal(await options.getAttribute("aria-expanded"), "false");
    await consent.check();
    assert.equal(await send.isEnabled(), true);
    const passagePanel = page.locator("div.rounded").filter({ has: page.getByText(/Browser passage.txt .*original .*extracted/) }).last();
    await passagePanel.getByText("Choose a passage", { exact: true }).click();
    await page.getByRole("textbox", { name: "Extracted text from Browser passage.txt" }).evaluate((node, value) => {
      const start = node.value.indexOf(value);
      node.focus();
      node.setSelectionRange(start, start + value.length);
    }, passage);
    await passagePanel.getByRole("button", { name: "Use selected passage", exact: true }).click();
    await consent.waitFor({ state: "detached" });

    const [admitted] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/conversations") && response.request().method() === "POST"),
      box.press("Control+Enter"),
    ]);
    assert.equal(admitted.status(), 201, admitted.ok() ? undefined : await admitted.text().catch(() => undefined));
    await page.getByRole("heading", { name: "You", exact: true }).waitFor();
    const turn = page.getByRole("article", { name: "Turn 1" });
    await turn.getByRole("link", { name: "Browser evidence.md" }).waitFor();
    await turn.getByRole("link", { name: "Pasted text.txt" }).waitFor();
    await turn.locator("strong", { hasText: "Styled message" }).waitFor();
    const { conversationId, turnId } = admitted.request().postDataJSON();
    const saved = await browserContext.request.get(fixture.origin + `/api/conversations/${conversationId}`);
    assert.equal(saved.status(), 200);
    const run = (await saved.json()).turns.find(item => item.id === turnId);
    assert.ok(run?.runId, "The submitted turn has a persisted Run");

    const workspacePage = await browserContext.newPage();
    try {
      await checkConversationSpace(workspacePage, fixture.origin);
    } finally { await workspacePage.close(); }
    return run.runId;
  } finally {
    await browser?.close();
    await fixture.worker.dispose();
  }
}
