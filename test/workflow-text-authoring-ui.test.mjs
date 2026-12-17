import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {act,create} from 'react-test-renderer';
import Module from 'node:module';
import {installTsxHook} from './render-tsx.mjs';
import {renderToStaticMarkup} from 'react-dom/server';

globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const originalLoad=Module._load,navigations=[];
Module._load=function(request,parent,isMain){
 if(request==='next/navigation')return{useRouter:()=>({push:path=>navigations.push(path),refresh(){}})};
 if(request==='@xyflow/react')return{ReactFlow:props=>React.createElement('mock-flow',props),Background:()=>null,Controls:()=>null,Handle:()=>null,Position:{Left:'left',Right:'right'},addEdge:(edge,edges)=>[...edges,edge]};
 return originalLoad.call(this,request,parent,isMain);
};
const requireTsx=installTsxHook(),{WorkflowDefinitionEditor}=requireTsx('../components/WorkflowDefinitionEditor.tsx');
const {WorkflowTextAuthoring}=requireTsx('../components/WorkflowTextAuthoring.tsx');
const agents=[{id:'available',name:'Available',adapter:'codex-runner',connectionKey:'private',environmentKey:'private-env',managedGit:true,publishEligible:true}],reusableWorkflows=[{id:'reusable',name:'Reusable',description:''}];
const transfer=(id='imported',agentId='available',workflowId='reusable')=>({format:'adt-workflow-transfer',version:1,definition:{schemaVersion:2,id,name:'Imported workflow',description:'Imported description',status:'draft',runInputTemplate:'Input template',exposableAsBlock:true,nodes:[{id:'start',blockType:'agent',blockVersion:2,config:{agentId,context:{publishOutput:true,includeRunInput:true,includeNodeOutputs:[]}}},{id:'call',blockType:'subworkflow',blockVersion:1,config:{workflowId}},{id:'finish',blockType:'agent',blockVersion:3,config:{agentId,context:{publishOutput:false,includeRunInput:false,includeNodeOutputs:['start']},conversation:{sourceNodeId:'start'}}},{id:'publish',blockType:'publish-github-pr',blockVersion:1,config:{sourceNodeId:'finish',title:'Exact title',body:'Exact body',draft:false}}],edges:[{id:'one',source:'start',target:'call'},{id:'two',source:'call',target:'finish'},{id:'three',source:'finish',target:'publish',targetPort:'managed-result'}],limits:{maxStepExecutions:64}},layout:{schemaVersion:1,workflowId:id,positions:{start:{x:123,y:45}},edgeWaypoints:{one:[{x:10,y:20}]},viewport:{x:-33,y:77,zoom:1.8}}});
const text=node=>node.findAll(item=>typeof item.type==='string').flatMap(item=>item.children).filter(item=>typeof item==='string').join(' ');
const button=(view,label)=>view.root.findAllByType('button').find(item=>item.props['aria-label']===label||text(item)===label);
const input=(view,name)=>view.root.findByProps({name});
const graphNode=(view,id)=>view.root.findByType('mock-flow').props.nodes.find(node=>node.id===id);
const pasteField=view=>view.root.findAllByType('textarea').find(item=>!item.props.name&&!item.props.readOnly);
async function mount(extra={}){let view;await act(async()=>{view=create(React.createElement(WorkflowDefinitionEditor,{agents,reusableWorkflows,authoringContext:'{"safe":true}',...extra}))});return view}
async function paste(view,value){await act(async()=>pasteField(view).props.onChange({target:{value:JSON.stringify(value)}}))}
async function load(view,value){await paste(view,value);await act(async()=>button(view,'Load into editor').props.onClick())}
async function change(view,name,value){await act(async()=>input(view,name).props.onChange({target:{value}}))}

test('New Workflow authoring disclosure starts closed and retains all context and import controls',()=>{
 const html=renderToStaticMarkup(React.createElement(WorkflowTextAuthoring,{context:'safe context',onLoad(){},onTextChange(){},error:'',disabled:false}));
 assert.match(html,/<details><summary[^>]*>Import \/ AI authoring context<\/summary>/);
 assert.doesNotMatch(html,/<details[^>]*\bopen(?:[=>\s])/);
 assert.match(html,/Copy authoring context/);
 assert.match(html,/Workflow Authoring Context/);
 assert.match(html,/ADT Workflow Transfer JSON/);
 assert.match(html,/Load into editor/);
});

test('load is explicit, creates no request, hydrates layout/settings and Create uses existing endpoints with edited ID',async()=>{
 const prior=globalThis.fetch,calls=[];globalThis.fetch=async(url,init)=>{calls.push({url,method:init.method,body:JSON.parse(init.body)});return Response.json({fileSha:'new-sha'})};let view;
 try{
  view=await mount();const payload=transfer();await paste(view,payload);assert.equal(input(view,'name').props.value,'');assert.equal(calls.length,0);
  await act(async()=>button(view,'Load into editor').props.onClick());assert.equal(calls.length,0);assert.equal(input(view,'id').props.value,'imported');assert.equal(input(view,'name').props.value,'Imported workflow');assert.equal(input(view,'description').props.value,'Imported description');assert.equal(input(view,'runInputTemplate').props.value,'Input template');
  const graph=view.root.findByType('mock-flow');assert.equal(graph.props.nodes.length,4);assert.equal(graph.props.edges.length,3);assert.deepEqual(graph.props.nodes[0].position,{x:123,y:45});assert.deepEqual(graph.props.edges[0].data.waypoints,[{x:10,y:20}]);assert.deepEqual(graph.props.viewport,payload.layout.viewport);assert.equal(graph.props.nodes[2].data.conversationSourceNodeId,'start');assert.deepEqual(graph.props.nodes[2].data.includeNodeOutputs,['start']);assert.equal(graph.props.nodes[3].data.draft,false);
  await change(view,'id','renamed');await change(view,'name','Edited workflow');assert.equal(input(view,'id').props.value,'renamed');
  await act(async()=>view.root.findByType('form').props.onSubmit({preventDefault(){}}));
  assert.deepEqual(calls.map(call=>[call.url,call.method]),[['/api/workflow-definitions','POST'],['/api/workflow-definitions/renamed/layout','PUT']]);assert.equal(calls[0].body.id,'renamed');assert.equal(calls[0].body.name,'Edited workflow');assert.equal(calls[1].body.layout.workflowId,'renamed');assert.equal(calls[1].body.workflowFileSha,'new-sha');assert.deepEqual(calls[1].body.layout.edgeWaypoints,payload.layout.edgeWaypoints);assert.ok(navigations.includes('/workflows/definitions/renamed'));
 }finally{globalThis.fetch=prior;if(view)await act(async()=>view.unmount())}
});

test('meaningful manual work needs explicit replacement; cancellation and invalid input preserve it',async()=>{
 const view=await mount();try{
  await change(view,'name','Manual');await act(async()=>button(view,'Add Agent block').props.onClick());await load(view,transfer());assert.equal(input(view,'name').props.value,'Manual');assert.ok(button(view,'Replace unsaved draft'));
  await act(async()=>button(view,'Cancel').props.onClick());assert.equal(input(view,'name').props.value,'Manual');assert.equal(view.root.findByType('mock-flow').props.nodes.length,1);
  await load(view,transfer());await act(async()=>button(view,'Replace unsaved draft').props.onClick());assert.equal(input(view,'name').props.value,'Imported workflow');
  await load(view,{format:'wrong'});assert.equal(input(view,'name').props.value,'Imported workflow');assert.match(text(view.root),/Wrong format/);
 }finally{await act(async()=>view.unmount())}
});

test('missing references and collision remain visible, disable creation, and are repairable',async()=>{
 const prior=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return Response.json({fileSha:'unused'})};const view=await mount({existingWorkflowIds:['imported']});try{
  await load(view,transfer('imported','unknown-agent','unknown-workflow'));assert.equal(button(view,'Create workflow').props.disabled,true);for(const fragment of ['Missing Agent: unknown-agent','Missing reusable Workflow: unknown-workflow','already exists'])assert.match(text(view.root),new RegExp(fragment));
  assert.equal(graphNode(view,'call').data.missing,true);
  await act(async()=>view.root.findByType('form').props.onSubmit({preventDefault(){}}));assert.equal(calls,0);
  for(const select of view.root.findAllByType('select').filter(item=>item.props.value==='unknown-agent'))await act(async()=>select.props.onChange({target:{value:'available'}}));
  assert.equal(graphNode(view,'call').data.missing,true);
  const missing=view.root.findAllByType('select').find(item=>item.props.value==='unknown-workflow');await act(async()=>missing.props.onChange({target:{value:'reusable'}}));
  assert.equal(graphNode(view,'call').data.missing,false);assert.equal(graphNode(view,'call').data.label,'Reusable');assert.doesNotMatch(text(view.root),/Missing reusable Workflow: unknown-workflow/);
  assert.equal(button(view,'Create workflow').props.disabled,true);await change(view,'id','unique');assert.equal(button(view,'Create workflow').props.disabled,false);assert.equal(calls,0);
 }finally{globalThis.fetch=prior;await act(async()=>view.unmount())}
});

test('persisted Workflow repair updates reusable node presentation and retains missing state for unresolved selections',async()=>{
 const view=await mount({initial:transfer('saved','available','unknown-workflow').definition,fileSha:'saved-sha'});
 try{
  assert.equal(graphNode(view,'call').data.missing,true);assert.match(graphNode(view,'call').data.label,/unknown-workflow/);assert.equal(button(view,'Save all changes').props.disabled,true);
  const select=()=>view.root.findAllByType('select').find(item=>item.props.value===graphNode(view,'call').data.workflowId);
  // Retaining the unavailable option must never clear the missing treatment.
  await act(async()=>select().props.onChange({target:{value:'unknown-workflow'}}));
  assert.equal(graphNode(view,'call').data.missing,true);assert.match(text(view.root),/Missing reusable Workflow: unknown-workflow/);
  await act(async()=>select().props.onChange({target:{value:'reusable'}}));
  assert.equal(graphNode(view,'call').data.missing,false);assert.equal(graphNode(view,'call').data.label,'Reusable');assert.doesNotMatch(text(view.root),/Missing reusable Workflow: unknown-workflow/);assert.equal(button(view,'Save all changes').props.disabled,false);
 }finally{await act(async()=>view.unmount())}
});

test('clipboard copy is explicit and failure offers manual context selection; persisted editor excludes creation controls',async()=>{
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'navigator');let copies=0;Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{writeText:async text=>{copies++;assert.equal(text,'{"safe":true}');throw new Error('PRIVATE FAILURE')}}}});let view;
 try{view=await mount();assert.equal(copies,0);await act(async()=>button(view,'Copy authoring context').props.onClick());assert.equal(copies,1);assert.match(text(view.root),/copy the text manually/);assert.doesNotMatch(text(view.root),/PRIVATE FAILURE/);assert.equal(view.root.findByProps({'aria-label':'Workflow Authoring Context'}).props.readOnly,true);await act(async()=>view.unmount());view=await mount({initial:transfer().definition,fileSha:'saved'});assert.equal(button(view,'Load into editor'),undefined);assert.equal(button(view,'Copy authoring context'),undefined)}finally{if(descriptor)Object.defineProperty(globalThis,'navigator',descriptor);else delete globalThis.navigator;if(view)await act(async()=>view.unmount())}
});

test('registry inventory is represented by searchable palette entries with intentional version choices', () => {
 const { workflowBlockRegistry } = requireTsx('../lib/workflow-block-registry.ts');
 const { workflowPaletteBlocks } = requireTsx('../components/WorkflowGraphNodeStyles.ts');
 const blocks = workflowPaletteBlocks();
 assert.deepEqual(new Set(blocks.map(block => block.type)), new Set(workflowBlockRegistry.metadata().map(block => block.type)));
 assert.equal(blocks.filter(block => block.type === 'agent').length, 1);
 assert.deepEqual(blocks.filter(block => block.type === 'human-input').map(block => block.label), ['Human Input', 'Human form']);
 assert.equal(blocks.find(block => block.type === 'publish-github-pr').category, 'Publication');
 assert.ok(blocks.every(block => block.icon && block.description));
});

test('existing cards start collapsed and keep their data when independently expanded and collapsed', async t => {
 const initial = transfer().definition;
 const view = await mount({ initial, fileSha: 'semantic' });
 t.after(() => act(() => view.unmount()));
 const disclosure = id => view.root.findByProps({ id: `configure-${id}` });
 assert.ok(initial.nodes.every(node => disclosure(node.id).props['aria-expanded'] === false));
 await act(async () => button(view, 'Expand all').props.onClick());
 assert.ok(initial.nodes.every(node => disclosure(node.id).props['aria-expanded'] === true));
 const title = () => view.root.findByProps({ 'aria-label': 'publish PR title' });
 await act(async () => title().props.onChange({ target: { value: 'Reviewed change' } }));
 await act(async () => disclosure('publish').props.onClick());
 assert.equal(disclosure('publish').props['aria-expanded'], false);
 assert.equal(disclosure('start').props['aria-expanded'], true);
 await act(async () => view.root.findByType('mock-flow').props.onNodeDoubleClick({}, { id: 'publish' }));
 assert.equal(disclosure('publish').props['aria-expanded'], true);
 assert.equal(title().props.value, 'Reviewed change');
 await act(async () => button(view, 'Collapse all').props.onClick());
 assert.ok(initial.nodes.every(node => disclosure(node.id).props['aria-expanded'] === false));
});

test('dropping a palette block uses the graph coordinate transform and opens its configuration', async t => {
 const view = await mount();
 t.after(() => act(() => view.unmount()));
 const graph = () => view.root.findByType('mock-flow').props;
 const viewport = { x: -120, y: 70, zoom: 1.5 };
 const clientPoint = { x: 720, y: 370 };
 const converted = { x: 410, y: 154 };
 await act(async () => graph().onViewportChange(viewport));
 graph().onInit({
  screenToFlowPosition(point) { assert.deepEqual(point, clientPoint); return converted; },
 });
 const data = new Map();
 await act(async () => button(view, 'Add Condition block').props.onDragStart({
  dataTransfer: { setData: (type, value) => data.set(type, value) },
 }));
 const target = view.root.find(item => typeof item.props.onDrop === 'function');
 await act(async () => target.props.onDrop({ clientX: clientPoint.x, clientY: clientPoint.y,
  dataTransfer: { getData: type => data.get(type) }, preventDefault() {} }));
 const [node] = graph().nodes;
 assert.equal(node.type, 'condition');
 assert.deepEqual(node.position, converted);
 assert.equal(node.data.blockVersion, 2);
 assert.equal(node.data.config.operator, 'contains');
 assert.equal(view.root.findByProps({ id: `configure-${node.id}` }).props['aria-expanded'], true);
 assert.deepEqual(graph().viewport, viewport);
});

test('diagnostics are copyable, multiple errors retain the original paste, and correction loads the loop',async()=>{
 const {revisionTransfer}=await import('./support/workflow-authoring-fixture.mjs');
 const descriptor=Object.getOwnPropertyDescriptor(globalThis,'navigator');let copied;
 Object.defineProperty(globalThis,'navigator',{configurable:true,value:{clipboard:{writeText:async value=>{copied=value}}}});
 const view=await mount({agents:revisionTransfer().definition.nodes.map(({id})=>({id,name:id}))});
 try{
  const invalid=revisionTransfer();
  invalid.definition.nodes[2].config.context.includeNodeOutputs.push('missing');
  invalid.definition.description='PRIVATE_PAYLOAD';
  await load(view,invalid);
  assert.equal(pasteField(view).props.value,JSON.stringify(invalid));
  assert.match(text(view.root),/architect.*router.*does not publish/);
  await act(async()=>button(view,'Copy diagnostics').props.onClick());
  assert.equal(JSON.parse(copied).diagnostics.length,2);
  assert.doesNotMatch(copied,/PRIVATE_PAYLOAD/);
  await load(view,revisionTransfer(true));
  assert.equal(button(view,'Copy diagnostics'),undefined);
  assert.equal(graphNode(view,'router').data.publishOutput,true);
  assert.equal(view.root.findByType('mock-flow').props.edges.length,6);
  assert.equal(button(view,'Create workflow').props.disabled,false);
 }finally{await act(async()=>view.unmount());Object.defineProperty(globalThis,'navigator',descriptor)}
});

test('a proposed edit requires matching identity, protects changes and retains the saved revision and omitted layout',async()=>{
 const prior=globalThis.fetch,calls=[];
 globalThis.fetch=async(url,init)=>{calls.push({url,body:JSON.parse(init.body)});return Response.json({fileSha:'updated'})};
 const initial=transfer('existing'),view=await mount({initial:initial.definition,fileSha:'original',initialLayout:{definition:initial.layout,fileSha:'layout'}});
 const edit=async value=>{await paste(view,value);await act(async()=>button(view,'Load proposed edit').props.onClick())};
 try{
  await edit(transfer('another'));
  assert.match(text(view.root),/Keep the ID/);
  await change(view,'name','Manual');
  const next=transfer('existing');delete next.layout;next.definition.name='Proposed';
  await edit(next);
  assert.equal(input(view,'name').props.value,'Manual');
  await act(async()=>button(view,'Replace unsaved draft').props.onClick());
  assert.equal(input(view,'name').props.value,'Proposed');
  assert.equal(calls.length,0);
  await act(async()=>view.root.findByType('form').props.onSubmit({preventDefault(){}}));
  assert.equal(calls[0].url,'/api/workflow-definitions/existing');
  assert.equal(calls[0].body.fileSha,'original');
  assert.equal(calls[1].body.fileSha,'layout');
  assert.deepEqual(calls[1].body.layout.positions.start,initial.layout.positions.start);
 }finally{await act(async()=>view.unmount());globalThis.fetch=prior}
});
