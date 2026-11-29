import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { installTsxHook } from './render-tsx.mjs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.self = globalThis;
const requireTsx = installTsxHook();
const { AdvisorImprovements } = requireTsx('../components/AdvisorImprovements.tsx');
const { AppRouterContext } = requireTsx('next/dist/shared/lib/app-router-context.shared-runtime');

test('historical findings remain inspectable and each record gets its own currentness result', async () => {
  const id = 'd'.repeat(64), head = 'a'.repeat(40), newer = 'b'.repeat(40);
  const now = '2026-11-28T12:00:00.000Z';
  const observation = { head, observedAt: now, pullRequestNumber: 43, state: 'open', merged: false, codeRunStatus: 'succeeded',
    checks: [{ name: 'Runtime tests', status: 'completed', conclusion: 'failure' }], checkCoverage: 'truncated', totalChecks: 32 };
  const proposal = { kind: 'improvement-proposal', title: 'Record diagnostics', target: { kind: 'code', id: 'runtime', repository: 'acme/project', revision: head },
    summary: 'Record timings', problem: 'Missing timing data', proposedChange: 'Add scoped metrics', expectedBenefit: 'Compare timings',
    acceptanceCriteria: ['Runtime tests pass'], verificationApproach: 'Read tests', risks: [], dependencies: [] };
  const record = suffix => ({ id: `review-${suffix}`, requestId: `attempt-${suffix}`, proposalRevision: 1,
    implementationRevision: head, createdAt: now, evidence: observation,
    results: [{ criterion: 1, outcome: 'not-satisfied', findings: 'The recorded check failed.' }] });
  const detail = { id, revision: 1, acceptedRevision: 1, state: 'accepted', kind: proposal.kind, document: proposal,
    runId: 'origin-run', workflowId: 'investigate', workflowRevision: head, evidence: [], history: [], attempts: [],
    verification: ['current', 'outdated', 'unavailable'].map(record), verificationRuns: [], nextVerificationOffset: null, definitionObservations: [] };
  const old = fetch;
  let view;
  globalThis.fetch = async url => {
    const { searchParams } = new URL(url, 'https://adt.test');
    const verification = searchParams.get('verificationHead');
    if (!verification) return Response.json(searchParams.has('id') ? detail : []);
    if (verification === 'review-unavailable') return Response.json({ error: 'Current revision evidence is unavailable.' }, { status: 503 });
    return Response.json({ ...observation, head: verification === 'review-outdated' ? newer : head });
  };
  const text = () => JSON.stringify(view.toJSON());
  const checks = () => view.root.findAllByType('button').filter(button => button.children.join('') === 'Check current revision');
  try {
    await act(async () => { view = create(React.createElement(AppRouterContext.Provider, { value: { push() {}, refresh() {} } },
      React.createElement(AdvisorImprovements, { initial: id }))); });
    assert.equal((text().match(/Current revision unchecked/g) ?? []).length, 3);
    assert.match(text(), /Coverage is incomplete/);
    assert.match(text(), /Runtime tests/);
    for (let index = 0; index < 3; index++) await act(async () => checks()[index].props.onClick());
    assert.match(text(), /Current at the observed revision/);
    assert.match(text(), /Outdated\. The implementation revision changed/);
    assert.match(text(), /Current revision evidence unavailable/);
    const retain = view.root.findAllByType('button').filter(button => button.children.join('') === 'Review findings as knowledge');
    assert.deepEqual(retain.map(button => button.props.disabled), [false, true, true]);
  } finally { if (view) await act(async () => view.unmount()); globalThis.fetch = old; }
});
