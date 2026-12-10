import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const templates = new URL('../.github/ISSUE_TEMPLATE/', import.meta.url);
const form = parse(readFileSync(new URL('feature.yml', templates), 'utf8'));
const contract = readFileSync(new URL('shared/codex-execution-contract.md', templates), 'utf8').trim();
const inline = form.body.filter(field => field.type === 'markdown' && field.attributes.value.startsWith('## Codex execution contract'));
if (inline.length !== 1 || inline[0].attributes.value.trim() !== contract)
  throw new Error('Update the manually filed feature issue form and its shared execution contract together.');
const inputs = form.body.filter(field => field.id);
if (new Set(inputs.map(field => field.id)).size !== inputs.length || inputs.some(field => !field.attributes?.label))
  throw new Error('Feature issue inputs need unique IDs and nonempty labels.');
for (const id of ['feature-id', 'objective', 'user-context', 'current-behaviour', 'required-behaviour', 'functional-requirements', 'acceptance-criteria']) {
  if (inputs.find(field => field.id === id)?.validations?.required !== true)
    throw new Error(`The ${id} field must be required in a manually filed feature issue.`);
}
const completion = inputs.find(field => field.id === 'implementation-completion');
if (completion?.type !== 'checkboxes' || completion.attributes.options.length !== 5 ||
    completion.attributes.options.some(option => option.required !== true))
  throw new Error('Feature issue completion checks must all be required.');
console.log('Feature issue template validation passed.');
