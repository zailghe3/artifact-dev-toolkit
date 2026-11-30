#!/usr/bin/env node
import { readFileSync, appendFileSync } from 'node:fs';
import {
  isCanonicalFeaturePath,
  isDocumentationOrRequestPath,
  isGovernancePath,
  isWorkflowAutomationPath,
  normalizePath,
} from './change-policy.mjs';
import {
  isAppBuildPath,
  isAdrianImagePath,
  isKnownDeploymentClassificationPath,
  isRuntimeImagePath,
  isRunnerImagePath,
} from '../lib/deployment-component-impact.js';

const exactSensitive = new Set(['package.json', 'package-lock.json', 'wrangler.jsonc']);
const exactLockfileRepairRelevant = new Set(['package.json', 'package-lock.json', '.nvmrc', '.node-version', '.npmrc', 'npm-shrinkwrap.json']);
const rootVerificationExtras = new Set(['.node-version', 'cloudflare-env.d.ts', 'next-env.d.ts', 'eslint.config.mjs']);

export { isCanonicalFeaturePath, isDocumentationOrRequestPath };

function normalize(path) { return normalizePath(path); }

export function isSensitivePath(path) {
  const p = normalize(path);
  return isGovernancePath(p)
    || isWorkflowAutomationPath(p)
    || p.startsWith('scripts/')
    || p.startsWith('lib/')
    || p === 'test/integration/workflow-runtime-integration.test.mjs'
    || p === 'test/integration/postgres-runtime-integration.test.mjs'
    || exactSensitive.has(p)
    || /^open-next\.config\..+$/.test(p);
}

export function isLockfileRepairRelevantPath(path) {
  const p = normalize(path);
  return exactLockfileRepairRelevant.has(p)
    || p === '.github/dependabot.yml'
    || p.startsWith('.github/dependabot/')
    || isWorkflowAutomationPath(p);
}

function isWorkerDeployPath(path) {
  const p = normalize(path);
  return isAppBuildPath(p) || p === '.github/workflows/reusable-deploy-cloudflare.yml';
}

function isMigrationPath(path) {
  return normalize(path).startsWith('migrations/');
}

function isRuntimePath(path) {
  const p = normalize(path);
  return p.startsWith('adt-runtime/') && !isDocumentationOrRequestPath(p);
}

function isRuntimeImageSmokePath(path) {
  const p = normalize(path);
  return isRuntimeImagePath(p) || p === 'adt-runtime/scripts/smoke-image.sh';
}

function isRunnerPath(path) {
  const p = normalize(path);
  return p.startsWith('codex-runner/') && !isDocumentationOrRequestPath(p);
}

function isRunnerImageSmokePath(path) {
  const p = normalize(path);
  return isRunnerImagePath(p) || p === 'codex-runner/scripts/smoke-image.sh';
}

function isRunnerProxyPolicySmokePath(path) {
  const p = normalize(path);
  return /^codex-runner\/squid(?:-executor)?\.conf$/.test(p)
    || p === 'codex-runner/docker-stack.split.example.yml'
    || p === 'codex-runner/scripts/smoke-proxy-policy.sh';
}

function isAdrianPath(path) {
  const p = normalize(path);
  return p.startsWith('third_party/adrian/')
    || p === 'third_party/adrian-upstream.json'
    || p.startsWith('adrian/')
    || p === 'scripts/verify-adrian-provenance.sh';
}

function isAdrianImageSmokePath(path) {
  const p = normalize(path);
  return isAdrianImagePath(p) || p === 'adrian/scripts/smoke-image.sh';
}

function isRootVerificationPath(path) {
  const p = normalize(path);
  return rootVerificationExtras.has(p)
    || isAppBuildPath(p)
    || isMigrationPath(p)
    || p.startsWith('.github/')
    || p.startsWith('scripts/')
    || p.startsWith('test/')
    || p.startsWith('test-fixtures/');
}

function isIntegrationPath(path) {
  const p = normalize(path);
  return p.startsWith('lib/')
    || isRuntimePath(p)
    || p === 'test/integration/workflow-runtime-integration.test.mjs'
    || p === 'test/integration/postgres-runtime-integration.test.mjs'
    || p === 'package.json'
    || p === 'package-lock.json'
    || p === '.nvmrc';
}

function isKnownPath(path) {
  return isKnownDeploymentClassificationPath(normalize(path));
}

function unique(values) { return [...new Set(values.filter(Boolean).map(normalize))].sort(); }

export function classifyChanges(files) {
  const normalized = files
    .map((file) => ({
      filename: normalize(file.filename ?? file.path),
      previous_filename: file.previous_filename ? normalize(file.previous_filename) : undefined,
      status: file.status ?? 'modified',
    }))
    .filter((file) => file.filename);

  const allPaths = unique(normalized.flatMap((file) => [file.filename, file.previous_filename]));
  const canonicalFeatureFiles = unique(allPaths.filter(isCanonicalFeaturePath));
  const sensitiveFiles = unique(allPaths.filter(isSensitivePath));
  const lockfileRepairFiles = unique(allPaths.filter(isLockfileRepairRelevantPath));
  const unclassifiedFiles = unique(allPaths.filter((path) => !isKnownPath(path)));

  const documentationRequestOnly = allPaths.length > 0 && allPaths.every(isDocumentationOrRequestPath);
  const verifyRoot = allPaths.some(isRootVerificationPath);
  const verifyApp = allPaths.some(path => isWorkerDeployPath(path) || path === 'scripts/smoke-test-worker.mjs');
  const verifyRuntime = allPaths.some(isRuntimePath);
  const verifyRunner = allPaths.some(isRunnerPath);
  const verifyAdrian = allPaths.some(isAdrianPath);
  const verifyIntegration = allPaths.some(isIntegrationPath);
  const smokeRuntimeImage = allPaths.some(isRuntimeImageSmokePath);
  const smokeRunnerImage = allPaths.some(isRunnerImageSmokePath);
  const smokeRunnerProxyPolicy = allPaths.some(isRunnerProxyPolicySmokePath);
  const smokeAdrianImage = allPaths.some(isAdrianImageSmokePath);
  const deployWorker = allPaths.some(isWorkerDeployPath);
  const applyMigrations = deployWorker || allPaths.some(isMigrationPath);
  const deployCloudflare = deployWorker || applyMigrations;
  const publishRuntime = allPaths.some(isRuntimeImagePath);
  const publishRunner = allPaths.some(isRunnerImagePath);
  const publishAdrian = allPaths.some(isAdrianImagePath);
  const runnerReleaseBarrier = allPaths.includes('codex-runner/release.json');

  return {
    changed_files: allPaths.join('\n'),
    canonical_feature_files: canonicalFeatureFiles.join('\n'),
    sensitive_files: sensitiveFiles.join('\n'),
    has_changes: allPaths.length > 0,
    has_feature_request_changes: canonicalFeatureFiles.length > 0,
    has_sensitive_changes: sensitiveFiles.length > 0,
    lockfile_repair_files: lockfileRepairFiles.join('\n'),
    has_lockfile_repair_changes: lockfileRepairFiles.length > 0,
    documentation_request_only: documentationRequestOnly,
    verify_root: verifyRoot,
    verify_app: verifyApp,
    verify_runtime: verifyRuntime,
    verify_runner: verifyRunner,
    verify_adrian: verifyAdrian,
    verify_integration: verifyIntegration,
    smoke_runtime_image: smokeRuntimeImage,
    smoke_runner_image: smokeRunnerImage,
    smoke_runner_proxy_policy: smokeRunnerProxyPolicy,
    smoke_adrian_image: smokeAdrianImage,
    deploy_worker: deployWorker,
    apply_migrations: applyMigrations,
    deploy_cloudflare: deployCloudflare,
    publish_runtime: publishRuntime,
    publish_runner: publishRunner,
    publish_adrian: publishAdrian,
    runner_release_barrier: runnerReleaseBarrier,
    unclassified_files: unclassifiedFiles.join('\n'),
    has_unclassified_changes: unclassifiedFiles.length > 0,
    deployable_changes: deployCloudflare,
  };
}

function parseInput(path) {
  const text = readFileSync(path, 'utf8').trim();
  if (!text) return [];
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}
function writeOutput(name, value) {
  const out = process.env.GITHUB_OUTPUT;
  const stringValue = typeof value === 'boolean' ? String(value) : String(value ?? '');
  if (out) appendFileSync(out, `${name}<<EOF\n${stringValue}\nEOF` + '\n');
  else console.log(`${name}=${JSON.stringify(stringValue)}`);
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
  const input = process.argv[2];
  if (!input) throw new Error('Usage: node scripts/classify-changes.mjs files.jsonl');
  const result = classifyChanges(parseInput(input));
  for (const [key, value] of Object.entries(result)) writeOutput(key, value);
  console.log(JSON.stringify(result, null, 2));
}
