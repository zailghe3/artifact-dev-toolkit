import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { createFixture } from "../fixtures/worker-ui-fixture.mjs";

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
    await page.getByRole("textbox", { name: "Message", exact: true }).evaluate(node => {
      const data = new DataTransfer();
      data.setData("text/plain", "large paste ".repeat(6500));
      node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    const paste = page.getByRole("group", { name: "Large pasted text" });
    await paste.getByRole("button", { name: "Attach pasted text" }).click();
    const pasted = page.getByRole("list", { name: "Attachments" }).getByRole("link", { name: "Pasted text.txt" });
    await pasted.waitFor();
    const pastedDownload = await browserContext.request.get(new URL(await pasted.getAttribute("href"), fixture.origin).href);
    assert.equal(await pastedDownload.text(), "large paste ".repeat(6500));
    await page.getByRole("textbox", { name: "Message", exact: true }).evaluate(node => {
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1z8AAAAASUVORK5CYII="),
        character => character.charCodeAt(0));
      data.items.add(new File([bytes], "Clipboard.png", { type: "image/png" }));
      node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    });
    await page.getByRole("link", { name: "Preview Clipboard.png" }).waitFor();
    await page.getByRole("button", { name: "Remove Clipboard.png" }).click();

    const [admitted] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith("/api/conversations") && response.request().method() === "POST"),
      page.getByRole("button", { name: "Send message" }).click(),
    ]);
    assert.equal(admitted.status(), 201, admitted.ok() ? undefined : await admitted.text().catch(() => undefined));
    await page.getByRole("heading", { name: "You", exact: true }).waitFor();
    const turn = page.getByRole("article", { name: "Turn 1" });
    await turn.getByRole("link", { name: "Browser evidence.md" }).waitFor();
    await turn.getByRole("link", { name: "Pasted text.txt" }).waitFor();
    await turn.locator("strong", { hasText: "Styled message" }).waitFor();
  } finally {
    await browser?.close();
    await fixture.worker.dispose();
  }
}
