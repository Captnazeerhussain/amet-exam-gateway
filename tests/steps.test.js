import test from 'node:test';
import assert from 'node:assert/strict';

import { createStepFlow } from '../src/ui/steps.js';

function makeFlow() {
  const focused = [];
  const els = new Map();
  for (const id of ['a', 'b', 'c', 'a-heading', 'b-heading', 'c-heading', 'ind']) {
    els.set(id, { id, hidden: false, textContent: '', focus: () => focused.push(id) });
  }
  const doc = { getElementById: (id) => els.get(id) || null };
  const flow = createStepFlow(doc, { panels: ['a', 'b', 'c'], indicatorId: 'ind' });
  const hidden = () => ['a', 'b', 'c'].map((id) => els.get(id).hidden);
  return { flow, els, focused, hidden };
}

test('createStepFlow starts on step 1 without moving focus', () => {
  const { flow, focused, hidden, els } = makeFlow();
  assert.equal(flow.current(), 1);
  assert.deepEqual(hidden(), [false, true, true]);
  assert.equal(els.get('ind').textContent, 'Step 1 of 3');
  assert.deepEqual(focused, []);
});

test('go shows only the chosen panel', () => {
  const { flow, hidden } = makeFlow();
  flow.go(2);
  assert.deepEqual(hidden(), [true, false, true]);
  assert.equal(flow.current(), 2);
});

test('go writes "Step N of 3" to the indicator', () => {
  const { flow, els } = makeFlow();
  flow.go(3);
  assert.equal(els.get('ind').textContent, 'Step 3 of 3');
});

test('go focuses the panel heading', () => {
  const { flow, focused } = makeFlow();
  flow.go(2);
  assert.deepEqual(focused, ['b-heading']);
});

test('go clamps to the available steps', () => {
  const { flow } = makeFlow();
  flow.go(0);
  assert.equal(flow.current(), 1);
  flow.go(9);
  assert.equal(flow.current(), 3);
});

test('missing elements are tolerated', () => {
  const flow = createStepFlow({ getElementById: () => null }, { panels: ['a', 'b', 'c'], indicatorId: 'x' });
  assert.doesNotThrow(() => flow.go(3));
  assert.equal(flow.current(), 3);
});

test('Enter on a step heading presses the main button of its form', () => {
  let submits = 0;
  let prevented = 0;
  const handlers = [];
  const heading = {
    focus() {},
    addEventListener: (type, fn) => type === 'keydown' && handlers.push(fn),
    closest: (selector) => (selector === 'form' ? { requestSubmit: () => (submits += 1) } : null),
  };
  const doc = { getElementById: (id) => (id === 'b-heading' ? heading : null) };
  createStepFlow(doc, { panels: ['a', 'b'], indicatorId: 'x' });
  for (const fn of handlers) fn({ key: 'a', preventDefault: () => (prevented += 1) });
  assert.equal(submits, 0);
  for (const fn of handlers) fn({ key: 'Enter', preventDefault: () => (prevented += 1) });
  assert.equal(submits, 1);
  assert.equal(prevented, 1);
});
