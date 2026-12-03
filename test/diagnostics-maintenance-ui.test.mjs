import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { installTsxHook } from "./render-tsx.mjs";
const require = installTsxHook();

test("control-plane diagnostics uses the canonical bounded freshness parser and endpoint", async () => {
  const source = await readFile(new URL("../components/ApplicationControlPlaneDiagnostics.tsx", import.meta.url), "utf8");
  const shared = await readFile(new URL("../components/InfrastructureFreshnessIndicator.tsx", import.meta.url), "utf8");
  assert.match(shared, /\/api\/infrastructure-freshness/);
  assert.match(shared, /parseInfrastructureFreshnessSnapshot/);
  assert.match(source, /queryInfrastructureFreshness/);
  assert.match(source, /infrastructureFreshnessLabel/);
  assert.match(source, /application-control-plane/);
  assert.doesNotMatch(source, /github\.com\/compare|compareCommits|evaluateRunnerCompatibility/);
});

test("Maintenance due includes only confirmed component-aware supersession", () => {
  const { infrastructureMaintenanceItem } = require("../components/DiagnosticsMaintenance.tsx");
  const components = { worker: { state: "current", deployedRevision: "a".repeat(40) }, runtime: { state: "current" }, runner: { state: "current" } };
  assert.equal(infrastructureMaintenanceItem(), undefined);
  assert.equal(infrastructureMaintenanceItem({ state: "current", checkedAt: "2026-09-22T00:00:00.000Z", components }), undefined);
  assert.equal(infrastructureMaintenanceItem({ state: "unknown", checkedAt: "2026-09-22T00:00:00.000Z", components: { ...components, runtime: { state: "unknown" } } }), undefined);
  const item = infrastructureMaintenanceItem({ state: "superseded", checkedAt: "2026-09-22T00:00:00.000Z", components: { ...components, worker: { state: "superseded", deployedRevision: "a".repeat(40) }, runtime: { state: "unknown" } } });
  assert.equal(item.href, "#application-control-plane");
  assert.equal(item.message, "App update available");
});

test("freshness re-query keeps historical revisions and clears actionable maintenance until verified", async () => {
  const React = require("react"), renderer = require("react-test-renderer");
  const { DiagnosticCopyAction, DiagnosticReportsProvider } = require("../components/DiagnosticCopyActions.tsx");
  const { ApplicationControlPlaneDiagnostics } = require("../components/ApplicationControlPlaneDiagnostics.tsx");
  const { DiagnosticsMaintenanceProvider, MaintenanceDuePanel } = require("../components/DiagnosticsMaintenance.tsx");
  const { DiagnosticsOverview } = require("../components/DiagnosticsOverview.tsx");
  const current = { state: "current", checkedAt: "2026-09-22T00:00:00.000Z", components: { worker: { state: "current", deployedRevision: "a".repeat(40) }, runtime: { state: "current" }, runner: { state: "current" } } };
  const superseded = { state: "superseded", checkedAt: "2026-09-22T00:01:00.000Z", components: { ...current.components, worker: { state: "superseded", deployedRevision: "b".repeat(40) } } };
  const results = [{ status: "loaded", snapshot: superseded }, { status: "unavailable" }, { status: "loaded", snapshot: superseded }, { status: "loaded", snapshot: current },
    { status: "loaded", snapshot: { ...current, checkedAt: "2026-09-22T00:02:00.000Z" } }];
  let queries = 0;
  const queryFreshness = async () => { queries++; return results.shift(); };
  const initial = Promise.resolve(current);
  global.IS_REACT_ACT_ENVIRONMENT = true;
  let tree, copied;
  const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { async writeText(text) { copied = JSON.parse(text); } } });
  try {
  await renderer.act(async () => {
    tree = renderer.create(React.createElement(DiagnosticReportsProvider, null,
      React.createElement(DiagnosticCopyAction),
      React.createElement(DiagnosticsOverview),
      React.createElement(DiagnosticsMaintenanceProvider, null,
        React.createElement(MaintenanceDuePanel, { initial }),
        React.createElement(ApplicationControlPlaneDiagnostics, { initial, queryFreshness }))));
  });
  const render = () => JSON.stringify(tree.toJSON()), query = async () => renderer.act(async () => { const button = tree.root.findAllByType("button").find(item => item.props["aria-busy"] !== undefined); await button.props.onClick(); });
  const overview = tree.root.findByType("nav");
  const tile = () => overview.findAllByType("a").find(link => link.props.href === "#maintenance");
  const attention = () => overview.findAllByType("a").find(link => link.props.href === "#infrastructure-freshness");
  assert.equal(queries, 0);
  assert.match(tile().props["aria-label"], /Up to date/);
  assert.equal(attention(), undefined);
  await query();
  assert.match(tile().props["aria-label"], /Update required/);
  assert.ok(attention());
  assert.match(render(), /App update available/);
  assert.match(render(), /bbbbbbbbbbbb/);
  await query();
  assert.match(render(), /Freshness unavailable/);
  assert.match(render(), /Last observed[\s\S]*bbbbbbbbbbbb/);
  assert.match(tile().props["aria-label"], /Historical evidence/);
  assert.equal(attention(), undefined);
  await renderer.act(async () => tree.root.findAllByType("button").find(button => button.children.includes("Copy all technical details")).props.onClick());
  assert.equal(queries, 2);
  for (const [section, name] of [["application-control-plane", "freshness"], ["maintenance", "maintenance"]]) {
    const evidence = copied.sections.find(item => item.domain === section).evidence.find(item => item.name === name);
    assert.equal(evidence.state, "stale");
    assert.equal(evidence.observedAt, superseded.checkedAt);
    assert.ok(evidence.attemptedAt > evidence.observedAt);
  }
  await query(); assert.match(tile().props["aria-label"], /Update required/);
  await query(); assert.match(tile().props["aria-label"], /Update required/);
  await query(); assert.match(tile().props["aria-label"], /Up to date/);
  } finally {
    if (tree) renderer.act(() => tree.unmount());
    if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
    else delete navigator.clipboard;
  }
});

test("legacy Runner status route preserves query coordinates and targets canonical section", async () => {
  const source = await readFile(new URL("../app/(application)/workflows/connections/codex-runner/status/page.tsx", import.meta.url), "utf8");
  assert.match(source, /URLSearchParams/);
  assert.match(source, /\/diagnostics.*#codex-runner/);
});
