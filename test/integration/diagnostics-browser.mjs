import assert from "node:assert/strict";
import { resolve } from "node:path";
import { chromium } from "playwright";
import { createFixture } from "../fixtures/worker-ui-fixture.mjs";

const workerScript = process.argv[2];
if (!workerScript) throw new Error("Provide the built Worker script path.");

const fixture = await createFixture(resolve(workerScript));
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.ADT_TEST_CHROMIUM_PATH, timeout: 15_000 });
  const context = await browser.newContext({ viewport: { width: 360, height: 760 }, permissions: ["clipboard-read", "clipboard-write"] });
  await context.addCookies([{ name: "__Host-adt_session", value: fixture.session,
    url: fixture.origin.replace("http:", "https:") + "/", secure: true, httpOnly: true }]);
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  let storageQueries = 0;
  await page.route("**/api/files?action=readiness", route => {
    storageQueries++;
    return route.fulfill({ json: { state: "bucket_accessible",
      settings: { bucket: "private-storage-fingerprint-".repeat(12), region: "eu-west-2", pathStyle: false, maxFileBytes: 5000 },
      metrics: { files: 2, bytes: "40", pending: 0, unconfirmed: 0, failed: 0, extractionFailures: 0, integrityFailures: 0 } } });
  });
  await page.goto(fixture.origin + "/diagnostics");
  await page.getByRole("heading", { level: 1, name: "Diagnostics & maintenance" }).waitFor();
  const names = ["Overall health", "Authentication & access", "Artifact Library", "Application / control plane", "ADT Runtime",
    "Codex Runner", "Knowledge retrieval", "Object storage", "Maintenance"];
  for (const name of names) {
    const section = page.getByRole("region", { name, exact: true });
    await section.getByRole("heading", { level: 2, name, exact: true }).waitFor();
    assert.equal(await section.locator("header").getByRole("button", { name: "Copy technical details", exact: true }).count(), 1);
  }
  const copyAll = page.getByRole("button", { name: "Copy all technical details", exact: true });
  assert.equal(await copyAll.count(), 1);
  await copyAll.focus();
  await page.keyboard.press("Enter");
  await page.getByText("Technical details copied.", { exact: true }).waitFor();
  const readClipboard = async () => JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  const initial = await readClipboard();
  assert.equal(initial.sections.length, 9);
  assert.equal(storageQueries, 0);
  assert.equal(initial.sections.find(item => item.domain === "object-storage").evidence[0].state, "not_queried");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement.closest("nav")?.getAttribute("aria-label")), "Diagnostic domains");

  const storage = page.getByRole("region", { name: "Object storage", exact: true });
  assert.equal(await storage.getByRole("button", { name: "Reconcile file operations" }).count(), 0);
  await storage.getByRole("button", { name: "Check readiness", exact: true }).press("Enter");
  await storage.getByText("Bucket access verified", { exact: true }).waitFor();
  const details = storage.getByText("Storage configuration and metrics", { exact: true });
  await details.press("Enter");
  assert.equal(await storage.locator("details").getAttribute("open"), "");
  await storage.getByRole("button", { name: "Copy technical details", exact: true }).press("Enter");
  await storage.getByText("Technical details copied.", { exact: true }).waitFor();
  const copied = await readClipboard();
  assert.deepEqual(copied.sections.map(item => item.domain), ["object-storage"]);
  assert.equal(copied.sections[0].evidence[0].details.metrics.files, 2);
  assert.doesNotMatch(JSON.stringify(copied), /private-storage-fingerprint/);
  assert.equal(storageQueries, 1);
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 760 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true,
      `Diagnostics fits the ${width}px viewport with details open`);
  }
  console.log("Diagnostics browser checks passed for section headings, keyboard navigation, clipboard, permissions, and responsive layout.");
} finally {
  await browser?.close();
  await fixture.worker.dispose();
}
