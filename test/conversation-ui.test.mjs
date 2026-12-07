import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { act, create } from 'react-test-renderer';
import { renderToStaticMarkup } from 'react-dom/server';
import { installTsxHook } from './render-tsx.mjs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
globalThis.self = globalThis;
const requireTsx = installTsxHook();
const { AppRouterContext } = requireTsx('next/dist/shared/lib/app-router-context.shared-runtime');
const { WorkflowResponse } = requireTsx('../components/WorkflowResponse.tsx');
const { WorkflowInteraction } = requireTsx('../components/WorkflowInteraction.tsx');
const { WorkflowRunActivity } = requireTsx('../components/WorkflowRunActivity.tsx');
const { WorkflowRunContentView } = requireTsx('../components/WorkflowRunContent.tsx');
const { WorkflowResponseStream } = requireTsx('../components/WorkflowResponseStream.tsx');
const { ConversationWorkspace } = requireTsx('../components/ConversationWorkspace.tsx');
const wrap = (child, value = {}) => React.createElement(AppRouterContext.Provider,
  { value: { push() {}, replace() {}, refresh() {}, prefetch() {}, ...value } }, child);

test('rendered Markdown uses semantic tables and omits executable content and generated actions', () => {
  const markdown = [
    '# Finding', '', '> Evidence', '', '- A reason', '',
    '| Region | State |', '| --- | --- |', '| One | OK |', '',
    '[Good](https://example.com) [Bad](java&#x73;cript:alert%281%29)',
    '<script>dangerous_source()</script>', '', '<img src=x onerror=trigger()>', '',
    'Review & save to knowledge', '',
  ].join('\n');
  const html = renderToStaticMarkup(wrap(React.createElement(WorkflowResponse, {
    runId: 'run-id', sections: [{ id: 'answer', markdown }],
  })));
  assert.match(html, /<h3>Finding<\/h3>/);
  assert.match(html, /<blockquote>/);
  assert.match(html, /<ul><li>/);
  assert.match(html, /<th scope="col">Region<\/th>/);
  assert.match(html, /<td>OK<\/td>/);
  assert.ok(html.indexOf('Review &amp; save to knowledge') < html.indexOf('aria-label="Copy complete response"'));
  assert.ok(html.indexOf('aria-label="Copy complete response"') < html.indexOf('Show raw Markdown'));
  assert.match(html, /href="https:\/\/example.com\/"[^>]*rel="noopener noreferrer"/);
  assert.doesNotMatch(html, /javascript:|<script|<img|dangerous_source|trigger\(\)/i);
  assert.doesNotMatch(html, /<button[^>]*>Review &amp; save to knowledge/);
});

test('a human decision explicitly confirms one selection and reconciles a lost acknowledgement', async t => {
  const runId = crypto.randomUUID();
  const item = { id: crypto.randomUUID(), nodeId: 'route', activationId: 'visit', sequence: 2, generation: 1,
    requestedAt: new Date().toISOString(), actionable: true, request: { version: 1, kind: 'decision',
      question: 'Choose a direction', allowGuidance: true, routing: 'branches', options: [
        { id: 'one', title: 'Use one approach' }, { id: 'two', title: 'Use a second approach', value: 'Frame the proposal around **measured outcomes**.' },
      ] } };
  const accepted = { ...item, actionable: false,
    response: { kind: 'decision', optionId: 'two', guidance: 'Keep the exact spacing.  \n' } };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, method: init?.method ?? 'GET', ...(init?.body ? { body: JSON.parse(init.body) } : {}) });
    if (init?.method === 'POST') return Response.json({ error: 'Interaction response is unavailable.',
      executionDiagnostic: { component: 'adt_runtime', cause: 'postgres_query_failed', outcome: 'unconfirmed' } }, { status: 400 });
    return Response.json(accepted);
  });
  const Demo = () => {
    const [current, update] = React.useState(item);
    return React.createElement(WorkflowInteraction, { runId, item: current, onAccepted: update });
  };
  let view;
  try {
    await act(async () => { view = create(wrap(React.createElement(Demo))); });
    assert.ok(view.root.findAllByProps({ type: 'radio' }).every(radio => !radio.props.checked));
    assert.equal(view.root.findByProps({ type: 'submit' }).props.disabled, true);
    await act(async () => {
      view.root.findAllByProps({ type: 'radio' })[1].props.onChange();
      view.root.findByType('textarea').props.onChange({ target: { value: accepted.response.guidance } });
    });
    assert.equal(calls.length, 0);
    assert.equal(view.root.findByProps({ type: 'submit' }).props.disabled, false);
    await act(async () => { await view.root.findByType('form').props.onSubmit({ preventDefault() {} }); });
    assert.deepEqual(calls.map(({ method, body }) => [method, body]), [['POST', accepted.response], ['GET', undefined]]);
    assert.ok(calls.every(call => call.url.endsWith(`/workflow-runs/${runId}/interactions/${item.id}`)));
    assert.equal(view.root.findAllByType('form').length, 0);
    assert.ok(JSON.stringify(view.toJSON()).includes('Response recorded'));
    assert.equal(view.root.findByProps({ 'aria-label': 'Selected content for Use a second approach' }).type, 'summary');
  } finally { if (view) await act(async () => view.unmount()); }
});

test('an invalid interaction receipt leaves the original response available for exact retry', async t => {
  const item = { id: crypto.randomUUID(), nodeId: 'choice', activationId: 'visit', sequence: 1, generation: 1,
    requestedAt: new Date().toISOString(), actionable: true, request: { version: 1, kind: 'decision',
      question: 'Choose a direction', allowGuidance: false, routing: 'branches', options: [
        { id: 'one', title: 'First path' }, { id: 'two', title: 'Second path' },
      ] } };
  const requests = [], accepted = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (init?.method !== 'POST') return Response.json(item);
    const response = JSON.parse(init.body);
    requests.push(response);
    return Response.json({ ...item, id: requests.length === 1 ? crypto.randomUUID() : item.id, actionable: false, response });
  });
  let view;
  try {
    await act(async () => { view = create(wrap(React.createElement(WorkflowInteraction, {
      runId: crypto.randomUUID(), item, onAccepted: result => accepted.push(result),
    }))); });
    await act(async () => view.root.findAllByProps({ type: 'radio' })[0].props.onChange());
    const submit = () => view.root.findByType('form').props.onSubmit({ preventDefault() {} });
    await act(async () => { await submit(); });
    assert.equal(view.root.findByType('fieldset').props.disabled, true);
    assert.equal(accepted.length, 0);
    await act(async () => view.root.findAllByProps({ type: 'radio' })[1].props.onChange());
    await act(async () => { await submit(); });
    assert.deepEqual(requests, [{ kind: 'decision', optionId: 'one' }, { kind: 'decision', optionId: 'one' }]);
    assert.equal(accepted[0].id, item.id);
  } finally { if (view) await act(async () => view.unmount()); }
});

test('option values are inspectable Markdown before selection and in the recorded decision', () => {
  const item = { id: crypto.randomUUID(), nodeId: 'decision', actionable: true, request: {
    kind: 'decision', question: 'Which narrative?', allowGuidance: true, options: [
      { id: 'measure', title: 'Evidence route', description: 'Start with a survey.', value: '# Survey results\n\n- Three findings\n\n<script>bad()</script>' },
      { id: 'story', title: 'Story route', value: '**Customer story**' },
      { id: 'table', title: 'Summary route', description: 'Use the results table.', value: 'Use the results table.' },
      { id: 'fallback', title: 'Use the original title' },
    ],
  } };
  const render = current => renderToStaticMarkup(wrap(React.createElement(WorkflowInteraction, { runId: 'run', item: current, onAccepted() {} })));
  const pending = render(item);
  assert.match(pending, /<summary[^>]*aria-label="Option content for Evidence route"/);
  assert.match(pending, /<h3>Survey results<\/h3>/);
  assert.match(pending, /<strong>Customer story<\/strong>/);
  assert.match(pending, /Start with a survey\./);
  assert.equal(pending.match(/Use the results table\./g).length, 1);
  assert.equal(pending.match(/Use the original title/g).length, 1);
  assert.doesNotMatch(pending, /<script|bad\(\)|<label[^>]*>(?:(?!<\/label>)[\s\S])*<details/);

  const history = render({ ...item, actionable: false, response: { kind: 'decision', optionId: 'measure', guidance: 'Confirm sample size.' } });
  assert.match(history, /<summary[^>]*aria-label="Selected content for Evidence route"/);
  assert.match(history, /<h3[^>]*>Human guidance<\/h3>/);
  assert.match(history, /Confirm sample size\./);
  assert.match(history, /View offered options[\s\S]*<strong>Customer story<\/strong>/);
  assert.equal(history.match(/Survey results/g).length, 1);
  assert.doesNotMatch(history, /type="radio"|type="submit"/);
});

const buttonNamed = (view, label) => view.root.findAllByType('button').find(button => button.children.includes(label));

test('the interaction quote picker identifies each offered option and retains exact selected whitespace', async () => {
  const references = { conversationId: crypto.randomUUID(), turnId: crypto.randomUUID(), add: option => added.push(option.reference) };
  const added = [];
  const item = { id: crypto.randomUUID(), nodeId: 'decision', actionable: false, response: { kind: 'decision', optionId: 'selected' },
    request: { kind: 'decision', question: 'Which route?', options: [
      { id: 'selected', title: 'Primary', value: 'First approach' },
      { id: 'other', title: 'Alternative', value: 'prefix\r\nExact  \r\nTail' },
    ] } };
  let view;
  try {
    await act(async () => { view = create(wrap(React.createElement(WorkflowInteraction, { runId: 'run', item, references, onAccepted() {} }))); });
    assert.ok(view.root.findAllByType('option').some(option => option.children.join('').includes('Primary (selected)')));
    await act(async () => view.root.findByType('select').props.onChange({ target: { value: 'decision-value:other' } }));
    const textarea = view.root.findByType('textarea');
    assert.equal(textarea.props.value, item.request.options[1].value);
    await act(async () => textarea.props.onSelect({ currentTarget: { selectionStart: 7, selectionEnd: 15 } }));
    await act(async () => buttonNamed(view, 'Add selected quote').props.onClick());
    assert.deepEqual(added, [{ kind: 'section', conversationId: references.conversationId, turnId: references.turnId,
      sectionId: item.id, part: 'decision-value', itemId: 'other', quote: 'Exact  \r\n' }]);
  } finally { if (view) await act(async () => view.unmount()); }
});

test('a connected response view applies state-only snapshots and refuses out-of-order remnants', async () => {
  const oldDocument = globalThis.document;
  const oldEventSource = globalThis.EventSource;
  let receive, view;
  const urls = [];
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.EventSource = class {
    constructor(url) { receive = event => this.onmessage(event); urls.push(url); }
    close() {}
  };
  const entry = { activationId: 'first', nodeId: 'agent', iteration: 1, attempt: 1, turn: 1, generation: 1, text: 'Only a draft' };
  const publish = batch => act(async () => receive({ data: JSON.stringify(batch) }));
  try {
    await act(async () => { view = create(wrap(React.createElement(WorkflowResponseStream, { runId: 'run', generation: 1, status: 'running' }))); });
    await publish({ revision: 1, snapshot: true, entries: [{ ...entry, revision: 1, state: 'provisional' }] });
    assert.equal(view.root.findByType('h4').children[0], 'Response in progress');
    await publish({ revision: 2, snapshot: true, entries: [{ ...entry, revision: 2, state: 'interrupted' }] });
    assert.equal(view.root.findByType('h4').children[0], 'Interrupted response');
    await publish({ revision: 3, snapshot: true, entries: [] });
    await publish({ revision: 2, snapshot: true, entries: [{ ...entry, revision: 2, state: 'provisional' }] });
    assert.equal(view.root.findAllByType('section').length, 0);
    assert.deepEqual(urls, ['/api/workflow-runs/run/response-stream?after=0']);
  } finally {
    if (view) await act(async () => view.unmount());
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldEventSource === undefined) delete globalThis.EventSource; else globalThis.EventSource = oldEventSource;
  }
});
test('response polling shows the specific safe failure even before a provisional response exists', async t => {
  const oldDocument = globalThis.document;
  const oldEventSource = globalThis.EventSource;
  const reference = 'p'.repeat(32);
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.EventSource = undefined;
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    error: 'Response storage is unavailable.', requestId: reference,
    executionDiagnostic: { component: 'adt_runtime', cause: 'postgres_permission_denied' },
    privateSql: 'private SQL and credentials',
  }, { status: 503 }));
  let view;
  try {
    await act(async () => { view = create(wrap(React.createElement(WorkflowResponseStream, { runId: 'run', generation: 1, status: 'running' }))); });
    const status = view.root.findByProps({ role: 'status' }).children.join('');
    assert.match(status, /PostgreSQL denied the Runtime query/);
    assert.match(status, new RegExp(reference));
    assert.doesNotMatch(status, /private SQL/);
  } finally {
    if (view) await act(async () => view.unmount());
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldEventSource === undefined) delete globalThis.EventSource; else globalThis.EventSource = oldEventSource;
  }
});
const digits = count => Array.from({ length: count }, (_, index) => index + 1);
const outputId = index => `display-${String(index).padStart(3, '0')}`;
const displayItem = index => ({ kind: 'display', sequence: index,
  section: { id: outputId(index), label: `Display ${index}`, contentSource: 'display', preview: 'Excerpt only' } });
const outputText = index => `  Output ${index}\r\n`;

test('Run content reconciles a burst across moving pages and copies the committed snapshot independently', async t => {
  let latest = 30, leapWhileReading = false;
  const copied = [], hydrated = [], earlierReads = [];
  const page = (before = Infinity) => {
    const items = digits(latest).filter(index => index < before).slice(-12).map(displayItem);
    return { items, before: items[0]?.sequence > 1 ? { sequence: items[0].sequence, id: items[0].section.id } : null,
      revision: `revision-${latest}`, observedAt: new Date(latest * 1000).toISOString() };
  };
  t.mock.method(globalThis, 'fetch', async url => {
    const query = new URL(url, 'https://fixture.example').searchParams;
    if (query.get('view') === 'outputs') return Response.json(digits(latest).map(index => ({
      id: outputId(index), contentSource: 'display',
    })));
    if (query.get('view') === 'display') {
      const index = Number(query.get('activationId').split('-').at(-1));
      hydrated.push(index);
      return Response.json({ markdown: outputText(index) });
    }
    assert.equal(query.get('view'), 'content');
    const before = query.has('beforeSequence') ? Number(query.get('beforeSequence')) : undefined;
    if (before !== undefined) earlierReads.push(before);
    if (leapWhileReading && before !== undefined) { leapWhileReading = false; latest++; }
    return Response.json(page(before));
  });
  t.mock.getter(globalThis, 'navigator', () => ({ clipboard: { writeText: async text => copied.push(text) } }));
  const oldWindow = globalThis.window;
  globalThis.window = { setTimeout() {} };
  let view;
  const displayLabels = () => view.root.findAllByType('h3').map(node => node.children.join('')).filter(text => /^Display \d+$/.test(text));
  const render = head => wrap(React.createElement(WorkflowRunContentView, { runId: 'run', page: head, sections: [] }));
  try {
    const initial = page();
    await act(async () => { view = create(render(initial)); });
    await act(async () => { await buttonNamed(view, 'Load earlier Run content').props.onClick(); });
    assert.deepEqual(displayLabels(), digits(30).slice(6).map(n => `Display ${n}`));
    latest = 61;
    await act(async () => { await view.root.findByProps({ 'aria-label': 'Copy all Workflow outputs' }).props.onClick(); });
    assert.deepEqual(copied, [digits(61).map(outputText).join('\n\n')]);
    assert.equal(hydrated.length, 61);
    assert.deepEqual(displayLabels(), digits(30).slice(6).map(n => `Display ${n}`));

    leapWhileReading = true;
    await act(async () => { view.update(render(page())); });
    assert.equal(latest, 62);
    assert.deepEqual(displayLabels(), digits(62).slice(6).map(n => `Display ${n}`));
    const beforeUnchanged = earlierReads.length;
    await act(async () => { view.update(render(initial)); });
    assert.deepEqual(displayLabels(), digits(62).slice(6).map(n => `Display ${n}`));
    await act(async () => { view.update(render(page())); });
    assert.equal(earlierReads.length, beforeUnchanged);
    await act(async () => { await buttonNamed(view, 'Load earlier Run content').props.onClick(); });
    assert.deepEqual(displayLabels(), digits(62).map(n => `Display ${n}`));
    assert.equal(hydrated.length, 61);

    await act(async () => {
      view.update(wrap(React.createElement(WorkflowRunContentView, { key: 'empty-timeline', runId: 'run',
        page: { items: [], before: null, revision: 'older-empty-page' }, sections: [{ id: 'run:output', markdown: 'Cached final response' }],
      })));
    });
    await act(async () => { await view.root.findByProps({ 'aria-label': 'Copy all Workflow outputs' }).props.onClick(); });
    assert.equal(copied.at(-1), digits(62).map(outputText).join('\n\n'));
  } finally {
    if (view) await act(async () => view.unmount());
    if (oldWindow === undefined) delete globalThis.window; else globalThis.window = oldWindow;
  }
});

const committed = index => {
  const item = displayItem(index);
  return { ...item, section: { ...item.section, markdown: `Committed output ${index}` } };
};
const streamEntry = (revision, text, state = 'provisional', activationId = 'streaming-agent') => ({
  revision, text, state, activationId, nodeId: 'agent', generation: 1, iteration: 1, attempt: 1, turn: 1,
});
const batch = (revision, ...entries) => ({ revision, snapshot: true, entries });

async function withConversationRun(t, { status, items, sections = [], poll = async () => batch(1) }, check) {
  const id = crypto.randomUUID(), turnId = crypto.randomUUID(), runId = crypto.randomUUID();
  const conversation = { id, title: 'Response actions fixture', target: { kind: 'workflow', id: 'advisor' } };
  let turn = { id: turnId, runId, status, ordinal: 1, generation: 1, message: 'Run the Workflow', targetName: 'Advisor',
    sections, ...(items && { content: { items, before: null, revision: '1' } }) };
  const intervals = new Map();
  t.mock.method(globalThis, 'setInterval', (callback, ms) => {
    const timer = {};
    intervals.set(timer, { callback, ms });
    return timer;
  });
  t.mock.method(globalThis, 'clearInterval', timer => intervals.delete(timer));
  const oldDocument = globalThis.document, oldEventSource = globalThis.EventSource;
  const connections = [];
  globalThis.document = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };
  globalThis.EventSource = class {
    constructor(url) { this.url = url; connections.push(this); }
    close() { this.closed = true; }
  };
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('/api/conversations?')) return Response.json({ items: [], next: null });
    if (url === `/api/conversations/${id}`) return Response.json({ conversation, turns: [turn], head: { id: turnId }, earlier: null });
    if (url.includes('/response-stream?')) return Response.json(await poll());
    if (url.endsWith('/evidence?view=activity')) return Response.json({ entries: [], before: null, revision: '1' });
    throw new Error(`Unexpected request ${url}`);
  });
  let view;
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  try {
    await act(async () => {
      view = create(wrap(React.createElement(ConversationWorkspace, { view: '/advisor', id, preselected: conversation.target, draftScope: 'fixture' })));
    });
    await act(tick);
    await check({
      order: () => responseOrder(view.toJSON()),
      connections,
      publish: value => act(async () => connections.at(-1).onmessage({ data: JSON.stringify(value) })),
      reload: async content => {
        turn = { ...turn, ...content };
        await act(async () => {
          for (const { callback, ms } of [...intervals.values()]) if (ms === 2000) callback();
          await tick();
        });
      },
    });
  } finally {
    if (view) await act(async () => view.unmount());
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldEventSource === undefined) delete globalThis.EventSource; else globalThis.EventSource = oldEventSource;
  }
}

const textOf = node => typeof node === 'string' ? node : (node.children ?? []).map(textOf).join('');
function responseOrder(tree) {
  if (!tree || typeof tree === 'string') return [];
  if (Array.isArray(tree)) return tree.flatMap(responseOrder);
  if (tree.type === 'p' && /^(Committed output \d+|Partial response)/.test(textOf(tree))) return [textOf(tree)];
  const label = tree.props['aria-label'];
  if (tree.props.role === 'group' && /^(Actions for |Response actions|Workflow output actions|Conversation actions)/.test(label)) {
    return [[label, ...tree.children.filter(node => node.type === 'button').map(node => node.props['aria-label'] ?? textOf(node))]];
  }
  return (tree.children ?? []).flatMap(responseOrder);
}
const sectionActions = ['Show raw Markdown', 'Quote response passage'];
const copyAll = 'Copy all Workflow outputs';
const alternatives = 'Conversation alternatives';

test('a successful Run with one committed output groups all actions after the content', t =>
  withConversationRun(t, { status: 'succeeded', items: [committed(1)] }, async ({ order }) => {
    assert.deepEqual(order(), ['Committed output 1', ['Actions for Display 1', copyAll, ...sectionActions, alternatives]]);
  }));

test('a rejected Run with no visible stream keeps alternatives with its committed output actions', t =>
  withConversationRun(t, {
    status: 'rejected', items: [committed(1)],
    poll: async () => batch(2, streamEntry(1, 'Partial response already committed', 'interrupted', outputId(1)),
      streamEntry(2, 'Partial response discarded', 'discarded')),
  }, async ({ order }) => {
    assert.deepEqual(order(), ['Committed output 1', ['Actions for Display 1', copyAll, ...sectionActions, alternatives]]);
  }));

test('a rejected Run places its whole-Workflow footer after an interrupted response', async t => {
  const pending = Promise.withResolvers();
  await withConversationRun(t, { status: 'rejected', items: [committed(1)], poll: () => pending.promise }, async ({ order }) => {
    assert.deepEqual(order(), ['Committed output 1', ['Actions for Display 1', copyAll, ...sectionActions, alternatives]]);
    await act(async () => { pending.resolve(batch(1, streamEntry(1, 'Partial response interrupted', 'interrupted'))); });
    assert.deepEqual(order(), [
      'Committed output 1', ['Actions for Display 1', ...sectionActions],
      'Partial response interrupted', ['Workflow output actions', copyAll, alternatives],
    ]);
  });
});

test('an active Run keeps its stream connection and visible output as committed evidence arrives', t =>
  withConversationRun(t, { status: 'running' }, async ({ order, publish, reload, connections }) => {
    await publish(batch(1, streamEntry(1, 'Partial response')));
    assert.deepEqual(order(), ['Partial response']);
    await reload({ content: { items: [committed(1)], before: null, revision: '2' } });
    assert.deepEqual(order(), [
      'Committed output 1', ['Actions for Display 1', ...sectionActions], 'Partial response', ['Workflow output actions', copyAll],
    ]);
    await publish(batch(2, streamEntry(2, 'Partial response continues')));
    assert.deepEqual(order(), [
      'Committed output 1', ['Actions for Display 1', ...sectionActions], 'Partial response continues', ['Workflow output actions', copyAll],
    ]);
    assert.equal(connections.length, 1);
    assert.equal(connections[0].closed, undefined);

    await reload({ generation: 2 });
    assert.deepEqual(order(), ['Committed output 1', ['Actions for Display 1', copyAll, ...sectionActions]]);
    assert.equal(connections.length, 2);
    assert.equal(connections[0].closed, true);
    assert.equal(new URL(connections[1].url, 'https://fixture.example').searchParams.get('after'), '0');
    await publish(batch(1, { ...streamEntry(1, 'Partial response from the retry'), generation: 2 }));
    assert.deepEqual(order(), [
      'Committed output 1', ['Actions for Display 1', ...sectionActions],
      'Partial response from the retry', ['Workflow output actions', copyAll],
    ]);
  }));

test('multiple outputs keep section actions and a single whole-Workflow footer', t =>
  withConversationRun(t, {
    status: 'rejected', items: [committed(1), committed(2)],
    poll: async () => batch(1, streamEntry(1, 'Partial response interrupted', 'interrupted')),
  }, async ({ order }) => {
    assert.deepEqual(order(), [
      'Committed output 1', ['Actions for Display 1', 'Copy section', ...sectionActions],
      'Committed output 2', ['Actions for Display 2', 'Copy section', ...sectionActions],
      'Partial response interrupted', ['Workflow output actions', copyAll, alternatives],
    ]);
  }));

for (const status of ['failed', 'cancelled']) {
  test(`a ${status} Run with historical output keeps copy after interrupted text`, t =>
    withConversationRun(t, { status, sections: [{ id: 'legacy', markdown: 'Committed output 1' }],
      poll: async () => batch(1, streamEntry(1, 'Partial response interrupted', 'interrupted')),
    }, async ({ order }) => {
      assert.deepEqual(order(), [
        'Committed output 1', ['Response actions', ...sectionActions],
        'Partial response interrupted', ['Workflow output actions', 'Copy complete response'],
      ]);
    }));
}

test('activity refresh preserves loaded visits and reconciles their final states during retries and cancellation', async t => {
  const epoch = Date.parse('2026-11-28T12:00:00.000Z');
  const entry = (n, state = 'completed') => ({
    id: `attempt-${n}`, nodeId: `node-${n}`, name: `Step ${n}`, state, at: new Date(epoch + n * 1000).toISOString(),
  });
  let activity = digits(21).map(n => entry(n, n === 3 ? 'running' : 'completed'));
  let revision = 0, poll;
  t.mock.method(globalThis, 'setInterval', (callback, interval) => { assert.equal(interval, 2000); poll = callback; return 1; });
  t.mock.method(globalThis, 'fetch', async url => {
    const query = new URL(url, 'https://fixture.example').searchParams;
    assert.equal(query.get('view'), 'activity');
    const before = query.get('beforeAt');
    const visible = [...activity].filter(item => !before || item.at < before).reverse();
    const entries = visible.slice(0, 14);
    return Response.json({ entries, before: visible.length > entries.length ? { at: entries.at(-1).at, id: entries.at(-1).id } : null,
      completed: activity.filter(item => item.state === 'completed').length, revision: String(revision) });
  });
  const oldDocument = globalThis.document;
  globalThis.document = { visibilityState: 'visible' };
  let view;
  const render = status => wrap(React.createElement(WorkflowRunActivity, { runId: 'run', status, showRunLink: true }));
  const rows = () => view.root.findAllByType('li').map(node => node.findAllByType('p').map(p => p.children.join('')));
  try {
    await act(async () => { view = create(render('running')); });
    const activityToggle = () => view.root.findAllByType('button').find(button => button.props['aria-controls']);
    const runLink = () => view.root.findByType('a');
    assert.equal(activityToggle().props['aria-expanded'], true);
    assert.equal(runLink().props.href, '/workflows/runs/run');
    assert.equal(runLink().parent.parent, activityToggle().parent);
    await act(async () => { await buttonNamed(view, 'Load earlier activity').props.onClick(); });
    assert.equal(rows().length, 21);
    assert.deepEqual(rows().at(-3), ['Step 3', 'Running']);

    activity = digits(54).map(n => entry(n));
    revision++;
    await act(async () => { poll(); });
    assert.deepEqual(rows().map(row => row[0]), digits(54).reverse().map(n => `Step ${n}`));
    assert.deepEqual(rows().at(-3), ['Step 3', 'Completed']);

    activity[5] = entry(6, 'failed');
    activity.push({ ...entry(55, 'running'), name: 'Step 6', nodeId: 'node-6', attempt: 2 });
    revision++;
    await act(async () => { poll(); });
    assert.deepEqual(rows().filter(row => row[0] === 'Step 6').map(row => row[1]), ['Running · Attempt 2', 'Failed']);

    activity.at(-1).state = 'cancelled';
    revision++;
    await act(async () => { view.update(render('cancelled')); });
    assert.equal(rows().length, 55);
    assert.deepEqual(rows().filter(row => row[0] === 'Step 6').map(row => row[1]), ['Cancelled · Attempt 2', 'Failed']);
    assert.equal(activityToggle().props['aria-expanded'], false);
    assert.equal(runLink().props.href, '/workflows/runs/run');
  } finally {
    if (view) await act(async () => view.unmount());
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
  }
});

test('code copy preserves exact parsed code and raw mode preserves the full original Markdown', async t => {
  const code = '  first  \r\n\tsecond\r\n';
  const markdown = `~~~ts\r\n${code}\r\n~~~`;
  const writes = [];
  t.mock.getter(globalThis, 'navigator', () => ({ clipboard: { writeText: async text => writes.push(text) } }));
  const priorWindow = globalThis.window;
  globalThis.window = { setTimeout() {} };
  let view;
  try {
    await act(async () => { view = create(wrap(React.createElement(WorkflowResponse, { runId: 'run', sections: [{ id: 'answer', markdown }] }))); });
    await act(async () => { await view.root.findByProps({ 'aria-label': 'Copy code block' }).props.onClick(); });
    await act(async () => { await view.root.findByProps({ 'aria-label': 'Copy complete response' }).props.onClick(); });
    assert.deepEqual(writes, [code, markdown]);
    await act(async () => { view.root.findByProps({ 'aria-pressed': false }).props.onClick(); });
    assert.deepEqual(view.root.findByType('pre').children, [markdown]);
  } finally {
    if (view) await act(async () => view.unmount());
    if (priorWindow === undefined) delete globalThis.window; else globalThis.window = priorWindow;
  }
});

test('complete response copies every authorised section in order without eager loading or trimming', async t => {
  const first = '  First finding with spacing. \r\n';
  const second = '~~~txt\nSecond finding.  \n~~~';
  const final = 'Final answer.  \n';
  const requestIds = [], writes = [];
  const inline = id => ({ id, label: 'Finding', actions: [{ id, kind: 'knowledge-proposal' }] });
  t.mock.method(globalThis, 'fetch', async url => {
    const id = url.split('/').at(-1);
    requestIds.push(id);
    return Response.json({ markdown: id === 'first-visit' ? first : second });
  });
  t.mock.getter(globalThis, 'navigator', () => ({ clipboard: { writeText: async text => writes.push(text) } }));
  const priorWindow = globalThis.window;
  globalThis.window = { setTimeout() {} };
  let view;
  try {
    await act(async () => { view = create(wrap(React.createElement(WorkflowResponse, {
      runId: 'run', sections: [inline('first-visit'), inline('second-visit'), { id: 'run:output', markdown: final }],
    }))); });
    assert.deepEqual(requestIds, []);
    const preview = view.root.findAllByType('button').filter(button => button.children.join('') === 'View output');
    assert.equal(preview.length, 2);
    await act(async () => { preview[0].props.onClick(); });
    const firstSection = view.root.findAllByProps({ role: 'group', 'aria-label': 'Actions for Finding' })[0];
    await act(async () => { await firstSection.findByProps({ 'aria-label': 'Copy section' }).props.onClick(); });
    await act(async () => { await view.root.findByProps({ 'aria-label': 'Copy complete response' }).props.onClick(); });
    assert.deepEqual(requestIds, ['first-visit', 'second-visit']);
    assert.deepEqual(writes, [first, [first, second, final].join('\n\n')]);
  } finally {
    if (view) await act(async () => view.unmount());
    if (priorWindow === undefined) delete globalThis.window; else globalThis.window = priorWindow;
  }
});

test('the shared composer applies a Workflow template and retries an uncertain submission by its original identity', async t => {
  const requests = [];
  const workflow = { kind: 'workflow', id: 'repository-review', name: 'Repository Review', starter: 'Review:\n- ' };
  const target = { kind: workflow.kind, id: workflow.id };
  const reference = { kind: 'artifact', id: 'review-checklist' };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url.startsWith('/api/conversations/targets')) return Response.json({ targets: [workflow] });
    if (url.startsWith('/api/conversations/settings')) return Response.json([{
      nodeId: 'review', name: 'Reviewer', connectionKey: 'review-provider', adapter: 'openai-responses', eligible: ['model'], tools: [],
      model: 'gpt-5',
    }]);
    if (url.startsWith('/api/conversations/resources')) return Response.json([{ reference, label: 'Review checklist' }]);
    if (url === '/api/conversations?view=advisor' && init.method === 'POST') {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (requests.length === 1) return Response.json({ error: 'Runtime temporarily unavailable', requestId: 'c'.repeat(32) }, { status: 500 });
      return Response.json({ conversationId:body.conversationId,turnId:body.turnId,runId:crypto.randomUUID(),replay:true });
    }
    return Response.json({ items: [], next: null });
  });
  let view, opened;
  const previousDocument = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  try {
    await act(async () => {
      view = create(wrap(React.createElement(ConversationWorkspace, { view: '/advisor', preselected: target, draftScope: 'fixture' }),
        { replace(href) { opened = href; } }));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    assert.equal(view.root.findByType('textarea').props.value, workflow.starter);
    assert.ok(!view.root.findAllByType('option').some(option => option.children.includes('Select a target')));
    const options = () => view.root.findByProps({ 'aria-label': 'Options' });
    const advanced = () => view.root.findByProps({ id: options().props['aria-controls'] });
    const openDetails = name => advanced().findAllByType('details')
      .find(detail => detail.findByType('summary').children[0].startsWith(name)).props.onToggle({ currentTarget: { open: true } });
    assert.equal(advanced().props.hidden, true);
    await act(async () => { options().props.onClick(); openDetails('Execution settings'); openDetails('Add reference'); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); });
    const model = () => advanced().findByProps({ list: 'adt-models-review' });
    await act(async () => model().props.onChange({ target: { value: 'gpt-5-mini' } }));
    await act(async () => { options().props.onClick(); });
    assert.equal(advanced().props.hidden, true);
    await act(async () => { options().props.onClick(); });
    assert.equal(model().props.value, 'gpt-5-mini');
    await act(async () => buttonNamed(view, 'Apply settings').props.onClick());
    await act(async () => advanced().findAllByType('button').find(button =>
      button.findAllByType('span').some(span => span.children.includes('Review checklist'))).props.onClick());
    await act(async () => { options().props.onClick(); });
    assert.equal(advanced().props.hidden, true);
    const submit = () => view.root.findAllByType('form').at(-1).props.onSubmit({ preventDefault() {} });
    await act(submit);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].target, target);
    assert.deepEqual(requests[0].settings, [{ nodeId: 'review', model: 'gpt-5-mini' }]);
    assert.deepEqual(requests[0].references, [reference]);
    assert.ok(view.root.findByProps({ role: 'alert' }).children.join('').includes('Submission unconfirmed'));
    assert.ok(view.root.findAllByType('summary').some(item => item.children.includes('Submission details')));
    assert.equal(view.root.findByType('textarea').props.disabled, true);
    await act(submit);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], requests[1]);
    assert.equal(opened, `/advisor?conversation=${requests[0].conversationId}`);
  } finally {
    if (view) await act(async () => view.unmount());
    if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument;
  }
});

test("structured responses render a sortable table and keep the exact raw source", async () => {
  const data = JSON.stringify({ version: 1, kind: "table", columns: ["Name", "Count"],
    rows: [["Zulu", 3], ["Alpha", 0], ["<script>raw()</script>", 2]] });
  const view = wrap(React.createElement(WorkflowResponse, { runId: "run",
    sections: [{ id: "table", markdown: data, presentation: { mode: "structured", kind: "table" } }],
  }));
  const html = renderToStaticMarkup(view);
  assert.match(html, /<table/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /&lt;script&gt;raw\(\)&lt;\/script&gt;/);
  let renderer;
  try {
    await act(async () => { renderer = create(view); });
    await act(async () => buttonNamed(renderer, "Count").props.onClick());
    const table = renderer.root.findByType("tbody");
    assert.deepEqual(table.findAllByType("tr").map(row => row.findAllByType("td")[1].children[0]), ["0", "2", "3"]);
    await act(async () => buttonNamed(renderer, "Show raw Markdown").props.onClick());
    assert.equal(renderer.root.findByType("pre").children[0], data);
  } finally { if (renderer) await act(async () => renderer.unmount()); }
});
