import assert from 'node:assert/strict';
import test from 'node:test';
import { observe } from '../lib/diagnostic-observations.ts';
import { controlPlaneDiagnosticDomain, operationalOverall, runtimeDiagnosticDomain } from '../lib/operational-diagnostics.ts';

test('a failed observation returns bounded evidence without exposing an upstream exception', async () => {
  const result = await observe(async () => { throw new Error('private upstream error'); });
  assert.equal(result.value, null);
  assert.ok(result.diagnostic.requestId);
  assert.doesNotMatch(JSON.stringify(result), /private upstream/);
});

test('overall health stays pending until required observations have completed', () => {
  const domains = [controlPlaneDiagnosticDomain(false)];
  assert.equal(operationalOverall(domains, 3).state, 'pending');
  assert.equal(operationalOverall([...domains, runtimeDiagnosticDomain()], 1).state, 'pending');
  assert.equal(operationalOverall([...domains, runtimeDiagnosticDomain()]).state, 'failed');
  assert.equal(operationalOverall(domains).state, 'healthy');
});
