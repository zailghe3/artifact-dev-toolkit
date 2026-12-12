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
  let storageQueries = 0, knowledgeQueries = 0, validations = 0;
  const revision = "c".repeat(40);
  await page.route("**/api/advisor/knowledge/index", route => {
    knowledgeQueries++;
    return route.fulfill({ json: { revision, indexedRevision: revision, lexical: "available", semantic: "index_incomplete",
      documents: 4, chunks: 4, embedded: 2, failed: 0, indexing: 0, retryAt: null, configuration: null } });
  });
  await page.route("**/api/diagnostics/repository/validation", route => {
    validations++;
    return route.fulfill({ json: { validation: { state: "invalid", revision, validCount: 0, invalidCount: 1,
      errors: [{ path: "fixture.md", code: "invalid_metadata", message: "Missing title" }] } } });
  });
  await page.route("**/api/files?action=readiness", route => {
    storageQueries++;
    return route.fulfill({ json: { state: storageQueries <= 2 ? "storage_not_configured" : "bucket_accessible",
      settings: { bucket: "private-storage-fingerprint-".repeat(12), region: "eu-west-2", pathStyle: false, maxFileBytes: 5000 },
      metrics: { files: 2, bytes: "40", pending: 0, unconfirmed: 0, failed: 0, extractionFailures: 0, integrityFailures: 0 } } });
  });
  await page.goto(fixture.origin + "/diagnostics");
  await page.getByRole("heading", { level: 1, name: "Diagnostics & maintenance" }).waitFor();
  const overview = page.getByRole("navigation", { name: "System overview" });
  assert.equal(await overview.count(), 1);
  assert.equal(await page.getByRole("navigation", { name: "Diagnostic domains" }).count(), 0);
  const names = ["Core operational health", "Authentication & access", "Artifact Library", "Application / control plane", "ADT Runtime",
    "Codex Runner", "Knowledge retrieval", "Object storage", "Maintenance"];
  for (const name of names) {
    const section = page.getByRole("region", { name, exact: true });
    await section.getByRole("heading", { level: 2, name, exact: true }).waitFor();
    assert.equal(await section.locator("header").getByRole("button", { name: "Copy technical details", exact: true }).count(), 1);
    const tileName = name === "Maintenance" ? "Infrastructure updates" : name;
    assert.equal(await overview.getByRole("link", { name: new RegExp(`^${tileName}, `) }).count(), 1);
  }
  const core = overview.getByRole("link", { name: "Core operational health, Healthy", exact: true });
  await core.waitFor();
  await overview.getByRole("link", { name: "Knowledge retrieval, Degraded", exact: true }).waitFor();
  const storageNotConfigured = overview.getByRole("link", { name: "Object storage, Not configured", exact: true });
  await storageNotConfigured.waitFor();
  const copyAll = page.getByRole("button", { name: "Copy all technical details", exact: true });
  assert.equal(await copyAll.count(), 1);
  await copyAll.focus();
  await page.keyboard.press("Enter");
  await page.getByText("Technical details copied.", { exact: true }).waitFor();
  const readClipboard = async () => JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  const initial = await readClipboard();
  assert.equal(initial.sections.length, 9);
  assert.equal(storageQueries, 1);
  assert.equal(knowledgeQueries, 1);
  assert.equal(initial.sections.find(item => item.domain === "object-storage").evidence[0].details.state, "storage_not_configured");
  await page.keyboard.press("Tab");
  assert.equal(await core.evaluate(node => node === document.activeElement && getComputedStyle(node).outlineStyle !== "none"), true);
  await page.keyboard.press("Enter");
  await page.waitForURL("**/diagnostics#overall");
  assert.equal(await page.evaluate(() => document.activeElement.id), "overall");

  const storage = page.getByRole("region", { name: "Object storage", exact: true });
  assert.equal(await storage.getByRole("button", { name: "Reconcile file operations" }).count(), 1);
  await storageNotConfigured.press("Enter");
  await page.waitForURL("**/diagnostics#object-storage");
  assert.equal(await page.evaluate(() => document.activeElement.id), "object-storage");
  const [storageRefresh] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith("/api/files?action=readiness")),
    storage.getByRole("button", { name: "Check readiness", exact: true }).press("Enter"),
  ]);
  assert.equal(storageRefresh.status(), 200);
  await storageNotConfigured.waitFor();
  await core.waitFor();
  assert.equal(await overview.getByRole("link").filter({ hasText: "Object storage is not configured" }).count(), 0);

  await overview.getByRole("link", { name: /Knowledge retrieval.*Semantic indexing is incomplete/ }).press("Enter");
  await page.waitForURL("**/diagnostics#knowledge-index-readiness");
  await page.locator("#knowledge-index-readiness").getByText("Semantic indexing is incomplete", { exact: true }).waitFor();

  const library = page.getByRole("region", { name: "Artifact Library", exact: true });
  await library.getByRole("button", { name: "Validate artifacts", exact: true }).press("Enter");
  const issue = overview.getByRole("link", { name: /Artifact Library.*Content validation invalid/ });
  await issue.waitFor();
  const validationResult = library.locator("#artifact-validation-result");
  assert.equal(await validationResult.isVisible(), false);
  await issue.press("Enter");
  await page.waitForURL("**/diagnostics#artifact-validation-result");
  await validationResult.getByText("Invalid artifacts", { exact: true }).waitFor();
  assert.equal(await validationResult.evaluate(node => node === document.activeElement &&
    node.getBoundingClientRect().top >= document.querySelector(".adt-topbar").getBoundingClientRect().bottom), true);
  assert.equal(validations, 1);

  const runtime = page.getByRole("region", { name: "ADT Runtime", exact: true });
  const runtimeProbes = () => fixture.calls.filter(call => call.pathname === "/v1/readiness").length;
  const previousRuntimeProbes = runtimeProbes();
  const [serverAction] = await Promise.all([
    page.waitForResponse(response => response.request().method() === "POST" &&
      response.request().headers()["next-action"] && new URL(response.url()).pathname === "/diagnostics"),
    runtime.getByRole("button", { name: "Check Runtime readiness", exact: true }).press("Enter"),
  ]);
  assert.equal(serverAction.status(), 200);
  await serverAction.finished();
  assert.equal(runtimeProbes(), previousRuntimeProbes + 1);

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
  assert.equal(storageQueries, 3);
  assert.equal(knowledgeQueries, 1);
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
