import test from 'node:test';import assert from 'node:assert/strict';
import {agentDefinitionSchema,canonicalJson,persistedAgentDefinition,persistedAgentDefinitionSchema} from '../lib/workflow-definitions.ts';
import {parseArtifactMarkdown,serializeArtifactMarkdown} from '../lib/artifact-contract.ts';
import {searchArtifacts} from '../lib/search.ts';
import {searchWorkflowAgentPrompts} from '../lib/workflow-agent-prompts.ts';
const base={id:'reviewer',name:'Reviewer',description:'',status:'draft',connectionKey:'deterministic-test'};
test('current custom Agents separate strict persisted input from runtime prompt compatibility',()=>{assert.throws(()=>agentDefinitionSchema.parse({schemaVersion:1,...base,masterPrompt:'Legacy'}));const raw={schemaVersion:2,...base,prompt:{source:'custom',text:'Current'}},a=agentDefinitionSchema.parse(raw),json=canonicalJson(persistedAgentDefinition(a));assert.equal(a.masterPrompt,'Current');assert.deepEqual(persistedAgentDefinitionSchema.parse(raw).prompt,{source:'custom',text:'Current'});assert.match(json,/"schemaVersion": 2/);assert.doesNotMatch(json,/masterPrompt/);assert.throws(()=>persistedAgentDefinitionSchema.parse({...raw,masterPrompt:'Client value'}))});
test('referenced Agents persist only the Artifact ID and do not use compatibility text as prompt data',()=>{const raw={schemaVersion:2,...base,prompt:{source:'artifact',artifactId:'role-narrative-framer'}},a=agentDefinitionSchema.parse(raw),json=canonicalJson(persistedAgentDefinition(a));assert.equal(a.masterPrompt,'');assert.deepEqual(persistedAgentDefinitionSchema.parse(raw).prompt,{source:'artifact',artifactId:'role-narrative-framer'});assert.match(json,/"artifactId": "role-narrative-framer"/);assert.doesNotMatch(json,/masterPrompt|secret body/)});
test('Artifact description is backward compatible, serialized, and centrally searchable',()=>{const old=parseArtifactMarkdown('---\nid: old\ntitle: Old\ntype: prompt\n---\nBody','prompts/old.md');assert.equal(old.description,'');assert.match(serializeArtifactMarkdown(old,old.body),/description: ''/);const raw=serializeArtifactMarkdown({...old,description:'Security review guidance'},old.body);assert.match(raw,/description: Security review guidance/);const described={...old,description:'unique threat modeling phrase'};assert.deepEqual(searchArtifacts([described],'threat modeling').map(x=>x.id),['old']);const summaries=searchWorkflowAgentPrompts([described],'unique threat');assert.equal(summaries[0].description,described.description);assert.equal('body' in summaries[0],false)});

test('Agent prompt copy renders the bounded Artifact cause without changing its reference', async t => {
 const { installTsxHook } = await import('./render-tsx.mjs');
 const require = installTsxHook(), React = require('react'), { create, act } = require('react-test-renderer');
 const { WorkflowAgentPromptSelector } = require('../components/WorkflowAgentPromptSelector.tsx');
 const savedAct = globalThis.IS_REACT_ACT_ENVIRONMENT;
 globalThis.IS_REACT_ACT_ENVIRONMENT = true;
 t.mock.method(globalThis, 'fetch', async url => {
  assert.equal(url, '/api/artifacts/fixture');
  return Response.json({
   error: 'The Artifact could not be decoded.', code: 'artifact_repository_invalid',
   executionDiagnostic: { cause: 'invalid_front_matter', component: 'github' }, raw: 'synthetic-private-markdown',
  }, { status: 422 });
 });
 let view;
 t.after(async () => {
  if (view) await act(() => view.unmount());
  globalThis.IS_REACT_ACT_ENVIRONMENT = savedAct;
 });
 const changes = [];
 await act(async () => {
  view = create(React.createElement(WorkflowAgentPromptSelector, {
   prompt: { source: 'artifact', artifactId: 'fixture' }, setPrompt: value => changes.push(value),
   initialArtifact: { id: 'fixture', title: 'Fixture', description: '', tags: [], excerpt: '' },
  }));
 });
 await act(async () => view.root.findByProps({ role: 'switch' }).props.onChange({ target: { checked: true } }));
 assert.deepEqual(changes, []);
 const output = JSON.stringify(view.toJSON());
 assert.match(output, /front matter/i);
 assert.doesNotMatch(output, /synthetic-private-markdown/);
});
