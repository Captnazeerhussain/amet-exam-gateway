import test from 'node:test';
import assert from 'node:assert/strict';

import { openStudentPage, indexHtml, makeExamUrl, tick, KEYS } from './helpers/student-dom.js';

const FIREFOX_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';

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

const noticeText = (page) =>
  page.el('signin-blocked-notice').children.map((child) => child.textContent).join(' ');

// An examiner link for a paper whose Google Form itself demands a sign-in.
const signInExamUrl = () => makeExamUrl({ requiresSignIn: true });

const tagOf = (id) => indexHtml().match(new RegExp(`<[a-z]+\\b[^<>]*?\\sid="${id}"[^<>]*>`))?.[0] || '';

test('a normal paper never asks the candidate to sign in to Google', async () => {
  const page = await openStudentPage();
  assert.equal(page.el('signin-block').hidden, true);
  assert.equal(page.el('signin-blocked-notice').hidden, true);

  await toRules(page);
  await begin(page);
  // No checkbox, no link, no error: the exam just starts.
  assert.equal(page.el('exam-stage').hidden, false);
});

test('the sign-in and sign-out links open Google in a new tab without the form address', () => {
  for (const id of ['google-signin-link', 'google-signout-link']) {
    const tag = tagOf(id);
    assert.match(tag, /href="https:\/\/accounts\.google\.com\//);
    assert.match(tag, /target="_blank"/);
    assert.match(tag, /rel="noopener noreferrer"/);
    assert.doesNotMatch(tag, /forms\/d\//);
  }
  // Sign in for the property the paper is served from, not the account dashboard.
  assert.match(tagOf('google-signin-link'), /continue=https:\/\/docs\.google\.com\//);
});

test('a paper that requires sign-in shows the step and refuses Begin until it is confirmed', async () => {
  const page = await openStudentPage({ examUrl: await signInExamUrl() });
  assert.equal(page.el('signin-block').hidden, false);
  assert.equal(page.el('signin-blocked-notice').hidden, true);
  // Chrome can carry the session, so the step stays usable.
  assert.equal(page.el('google-signin-link').hidden, false);
  assert.equal(page.el('google-signin-check-row').hidden, false);

  await toRules(page);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, true);
  assert.match(page.el('start-error').textContent, /Sign in to Google first/);

  await signIn(page);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, false);
});

test('the signed-in box stays locked until the sign-in link is opened', async () => {
  const page = await openStudentPage({ examUrl: await signInExamUrl() });
  assert.equal(page.el('google-signin-checkbox').disabled, true);
  await page.click('google-signin-link');
  assert.equal(page.el('google-signin-checkbox').disabled, false);
});

test('opening the link with the middle button also unlocks the box, a right click does not', async () => {
  const middle = await openStudentPage({ examUrl: await signInExamUrl() });
  await middle.el('google-signin-link').dispatch('auxclick', { button: 1 });
  assert.equal(middle.el('google-signin-checkbox').disabled, false);

  const right = await openStudentPage({ examUrl: await signInExamUrl() });
  await right.el('google-signin-link').dispatch('auxclick', { button: 2 });
  assert.equal(right.el('google-signin-checkbox').disabled, true);
});

test('iPhone is told up front that an embedded form can never reuse a Google sign-in', async () => {
  const page = await openStudentPage({ examUrl: await signInExamUrl(), userAgent: IPHONE_UA });
  assert.equal(page.el('signin-block').hidden, false);
  assert.equal(page.el('signin-blocked-notice').hidden, false);
  assert.match(noticeText(page), /iPhone and iPad cannot pass a Google sign-in/);
  // The link and the promise box are withdrawn: nothing to click, nothing to promise.
  assert.equal(page.el('google-signin-link').hidden, true);
  assert.equal(page.el('google-signin-check-row').hidden, true);

  await toRules(page);
  await signIn(page);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, true, 'the exam must not start with an impossible step');
  assert.match(page.el('start-error').textContent, /cannot pass to the embedded form/);
  assert.deepEqual(page.log, ['camera']);
});

test('Firefox and a cookies-off browser are blocked the same way', async () => {
  const firefox = await openStudentPage({ examUrl: await signInExamUrl(), userAgent: FIREFOX_UA });
  assert.equal(firefox.el('signin-blocked-notice').hidden, false);
  assert.match(noticeText(firefox), /Firefox isolates third-party cookies/);

  const noCookies = await openStudentPage({ examUrl: await signInExamUrl(), cookiesEnabled: false });
  assert.equal(noCookies.el('signin-blocked-notice').hidden, false);
  assert.match(noticeText(noCookies), /Cookies are switched off/);
});

test('teacher reset clears the sign-in step for the next candidate', async () => {
  const page = await openStudentPage({ examUrl: await signInExamUrl() });
  await toRules(page);
  await signIn(page);
  page.el('teacher-reset-pin').value = KEYS.unlockPin;
  await page.click('teacher-reset-btn');
  assert.equal(page.el('google-signin-checkbox').checked, false);
  assert.equal(page.el('google-signin-checkbox').disabled, true);
  assert.match(page.el('teacher-reset-success').textContent, /Sign out of Google/);
});
