import test from 'node:test';
import assert from 'node:assert/strict';

import { openStudentPage, indexHtml, tick, KEYS } from './helpers/student-dom.js';

async function toRules(page) {
  page.fill();
  await page.submit();
  await page.submit();
  await page.submit();
  page.el('confirm-environment-checkbox').checked = true;
}

async function begin(page) {
  await page.submit();
  await tick(20);
}

async function signIn(page) {
  await page.click('google-signin-link');
  page.el('google-signin-checkbox').checked = true;
}

const tagOf = (id) => indexHtml().match(new RegExp(`<[a-z]+\\b[^<>]*?\\sid="${id}"[^<>]*>`))?.[0] || '';

test('the sign-in and sign-out links open Google in a new tab without the form address', () => {
  for (const id of ['google-signin-link', 'google-signout-link']) {
    const tag = tagOf(id);
    assert.match(tag, /href="https:\/\/accounts\.google\.com\//);
    assert.match(tag, /target="_blank"/);
    assert.match(tag, /rel="noopener noreferrer"/);
    assert.doesNotMatch(tag, /forms\/d\//);
  }
});

test('the signed-in box is locked until the sign-in link is opened', async () => {
  const page = await openStudentPage();
  assert.equal(page.el('google-signin-checkbox').disabled, true);
  await page.click('google-signin-link');
  assert.equal(page.el('google-signin-checkbox').disabled, false);
});

test('opening the link with the middle button also unlocks the box', async () => {
  const page = await openStudentPage();
  await page.el('google-signin-link').dispatch('auxclick', { button: 1 });
  assert.equal(page.el('google-signin-checkbox').disabled, false);
});

test('a right click on the link does not unlock the box', async () => {
  const page = await openStudentPage();
  await page.el('google-signin-link').dispatch('auxclick', { button: 2 });
  assert.equal(page.el('google-signin-checkbox').disabled, true);
});

test('Begin is refused until the candidate confirms the Google sign-in', async () => {
  const page = await openStudentPage();
  await toRules(page);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, true);
  assert.match(page.el('start-error').textContent, /Sign in to Google first/);
  assert.deepEqual(page.log, ['camera']);

  await signIn(page);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, false);
});

test('teacher reset clears the sign-in step for the next candidate', async () => {
  const page = await openStudentPage();
  await toRules(page);
  await signIn(page);
  page.el('teacher-reset-pin').value = KEYS.unlockPin;
  await page.click('teacher-reset-btn');
  assert.equal(page.el('google-signin-checkbox').checked, false);
  assert.equal(page.el('google-signin-checkbox').disabled, true);
  assert.match(page.el('teacher-reset-success').textContent, /Sign out of Google/);
});
