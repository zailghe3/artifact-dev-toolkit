import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const fixtures = new Set(['test/auth-hotfix.test.mjs', 'test/auth-security.test.mjs']);
const files = execFileSync('git', ['ls-files', '-z']).toString().split('\0').filter(Boolean);
const checks = [
  new RegExp('s' + 'k-(?:proj-)?[A-Za-z0-9_-]{16,}'),
  new RegExp('gh' + '[pousr]_[A-Za-z0-9]{20,}'),
  new RegExp('-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----'),
];
const assignment = /WORKFLOW_(?:OPENAI_API_KEY|PROVIDER_SECRET_ENCRYPTION_KEY)\s*=\s*([^\s#]+)/;
const readFailures = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ELOOP', 'EIO']);
const violations = new Set();
const unreadable = [];
let inspected = 0;

for (const file of files) {
  if (fixtures.has(file)) continue;
  let source;
  try { source = readFileSync(file, 'utf8'); }
  catch (error) {
    unreadable.push(`${JSON.stringify(file)} (${readFailures.has(error.code) ? error.code : 'read failed'})`);
    continue;
  }
  if (source.includes('\0')) continue;
  inspected++;
  if (checks.some(pattern => pattern.test(source))) violations.add(file);
  const match = source.match(assignment);
  if (match && !/^<.*>$/.test(match[1]) && !/^(?:test-|dummy|example)/i.test(match[1])) violations.add(file);
}

if (violations.size) console.error(`Secret safety validation failed for ${Array.from(violations, file => JSON.stringify(file)).join(', ')}.`);
if (unreadable.length) console.error(`Secret safety validation could not read tracked files ${unreadable.join(', ')}.`);
if (violations.size || unreadable.length) process.exitCode = 1;
else console.log(`Secret safety validation passed (${inspected} tracked text files inspected).`);
