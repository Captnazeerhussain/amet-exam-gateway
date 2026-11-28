import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { initSetupPage } from '../src/ui/setup-app.js';

const html = fs.readFileSync(new URL('../setup.html', import.meta.url), 'utf8');
const FORM_URL = 'https://docs.google.com/forms/d/e/1FAIpQLScSetup/viewform';

/** Build the setup page from the IDs actually present in setup.html. */
function openSetupPage() {
  const elements = new Map();
  for (const match of html.matchAll(/<[a-z]+\b[^<>]*?\sid="([^"]+)"[^<>]*>/g)) {
    const listeners = new Map();
    const attrs = new Map();
    elements.set(match[1], {
      value: '',
      textContent: '',
      href: '',
      hidden: /\shidden\b/.test(match[0].replace(/"[^"]*"/g, '""')),
      disabled: false,
      focused: 0,
      focus() {
        this.focused += 1;
      },
      scrolls: [],
      scrollIntoView(options) {
        this.scrolls.push(options);
      },
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener(type, fn) {
        listeners.set(type, [...(listeners.get(type) || []), fn]);
      },
      async dispatch(type) {
        for (const fn of listeners.get(type) || []) await fn({ preventDefault() {} });
      },
    });
  }
  initSetupPage({
    location: { href: 'https://example.github.io/exam-proctor/setup.html' },
    getElementById: (id) => elements.get(id) || null,
  });

  const el = (id) => {
    const found = elements.get(id);
    if (!found) throw new Error(`setup.html has no element #${id}`);
    return found;
  };
  const page = {
    el,
    step: () =>
      ['setup-step-paper', 'setup-step-rules', 'setup-step-link'].findIndex((id) => !el(id).hidden) + 1,
    submit: () => el('setup-form').dispatch('submit'),
    click: (id) => el(id).dispatch('click'),
    fillPaper() {
      el('exam-title').value = 'Physics Final';
      el('form-url').value = FORM_URL;
    },
    fillRules() {
      el('exam-pin').value = 'EXM-SET-2026';
      el('unlock-pin').value = 'TCH-7M2P-9Q4W-K3HD';
      el('max-strikes').value = '4';
      el('lock-mode').value = 'warn-only';
      el('device-policy').value = 'phones-only';
    },
    async toLink() {
      page.fillPaper();
      await page.submit();
      page.fillRules();
      await page.submit();
    },
  };
  return page;
}

test('paper step blocks a blank title, a bad form link and a broken class list', async () => {
  const page = openSetupPage();
  page.fillPaper();

  page.el('exam-title').value = '  ';
  await page.submit();
  assert.equal(page.step(), 1);
  assert.match(page.el('paper-error').textContent, /title/i);

  page.el('exam-title').value = 'Physics Final';
  page.el('form-url').value = 'https://forms.gle/short';
  await page.submit();
  assert.equal(page.step(), 1);
  assert.match(page.el('paper-error').textContent, /forms\.gle/);

  page.el('form-url').value = FORM_URL;
  page.el('roster-input').value = 'only-a-roll';
  await page.submit();
  assert.equal(page.step(), 1);
  assert.match(page.el('paper-error').textContent, /Class list problem/);

  page.el('roster-input').value = '';
  await page.submit();
  assert.equal(page.step(), 2);
  assert.equal(page.el('paper-error').hidden, true);
});

test('rules step blocks a blank exam key and a weak teacher key', async () => {
  const page = openSetupPage();
  page.fillPaper();
  await page.submit();
  page.fillRules();

  page.el('exam-pin').value = ' ';
  await page.submit();
  assert.equal(page.step(), 2);
  assert.match(page.el('rules-error').textContent, /Exam Access Key/);

  page.el('exam-pin').value = 'EXM-SET-2026';
  page.el('unlock-pin').value = 'short1';
  await page.submit();
  assert.equal(page.step(), 2);
  assert.match(page.el('rules-error').textContent, /Teacher Unlock Key/);
});

test('Enter on step 1 or 2 continues and creates no link', async () => {
  const page = openSetupPage();
  await page.toLink();
  assert.equal(page.step(), 3);
  assert.equal(page.el('result-panel').hidden, true);
  assert.equal(page.el('student-link-output').value, '');
});

test('link step shows the summary and creates the link', async () => {
  const page = openSetupPage();
  await page.toLink();
  const summary = page.el('setup-summary').textContent;
  assert.match(summary, /Physics Final/);
  assert.match(summary, /4 strikes/);
  assert.match(summary, /Warn only/);
  assert.match(summary, /Phones only/);
  assert.doesNotMatch(summary, /TCH-7M2P/);

  await page.submit();
  assert.equal(page.el('result-panel').hidden, false);
  assert.match(page.el('student-link-output').value, /\?exam=/);
});

test('a failed full check shows its error on the link step', async () => {
  const page = openSetupPage();
  await page.toLink();
  page.el('max-strikes').value = '0';
  await page.submit();
  assert.equal(page.step(), 3);
  assert.equal(page.el('setup-error').hidden, false);
  assert.equal(page.el('result-panel').hidden, true);
});

test('editing any field or pressing Generate Key hides the link', async () => {
  const fields = [
    'exam-title', 'form-url', 'roster-input', 'exam-pin', 'unlock-pin',
    'max-strikes', 'lock-mode', 'device-policy', 'webhook-url',
  ];
  const page = openSetupPage();
  await page.toLink();
  for (const id of fields) {
    for (const type of ['input', 'change']) {
      await page.submit();
      assert.equal(page.el('result-panel').hidden, false);
      await page.el(id).dispatch(type);
      assert.equal(page.el('result-panel').hidden, true, `${type} on ${id}`);
      assert.equal(page.el('student-link-output').value, '');
    }
  }
  for (const id of ['gen-exam-key-btn', 'gen-unlock-key-btn']) {
    await page.submit();
    await page.click(id);
    assert.equal(page.el('result-panel').hidden, true, id);
  }
});

test('an edit while the link is being created discards that link', async () => {
  const page = openSetupPage();
  await page.toLink();
  const pending = page.submit();
  page.el('exam-title').value = 'Chemistry Final';
  await page.el('exam-title').dispatch('input');
  await pending;
  assert.equal(page.el('result-panel').hidden, true);
  assert.equal(page.el('generate-link-btn').disabled, false);
});

test('Back keeps the values and the summary follows an edit', async () => {
  const page = openSetupPage();
  await page.toLink();
  await page.click('setup-link-back-btn');
  assert.equal(page.step(), 2);
  await page.click('setup-rules-back-btn');
  assert.equal(page.step(), 1);
  assert.equal(page.el('exam-title').value, 'Physics Final');
  page.el('exam-title').value = 'Chemistry Final';
  await page.submit();
  await page.submit();
  assert.match(page.el('setup-summary').textContent, /Chemistry Final/);
});

test('Tools tab shows the decoder and sets aria-selected', async () => {
  const page = openSetupPage();
  assert.equal(page.el('decoder-panel').hidden, true);
  await page.click('tab-tools-btn');
  assert.equal(page.el('decoder-panel').hidden, false);
  assert.equal(page.el('create-panel').hidden, true);
  assert.equal(page.el('tab-tools-btn').getAttribute('aria-selected'), 'true');
  assert.equal(page.el('tab-create-btn').getAttribute('aria-selected'), 'false');
  await page.click('tab-create-btn');
  assert.equal(page.el('create-panel').hidden, false);
  assert.equal(page.el('decoder-panel').hidden, true);
});

test('a step error is scrolled into view', async () => {
  const page = openSetupPage();
  page.fillPaper();
  await page.submit();
  await page.submit();
  assert.deepEqual(page.el('rules-error').scrolls, [{ block: 'nearest' }]);
});

test('a new link is scrolled into view and focus returns to the main button', async () => {
  const page = openSetupPage();
  await page.toLink();
  const before = page.el('generate-link-btn').focused;
  await page.submit();
  assert.deepEqual(page.el('result-panel').scrolls, [{ block: 'start' }]);
  assert.equal(page.el('generate-link-btn').focused, before + 1);
});

test('warn-only summary does not promise a lockout', async () => {
  const page = openSetupPage();
  await page.toLink();
  const summary = page.el('setup-summary').textContent;
  assert.doesNotMatch(summary, /Lockout after/);
  assert.match(summary, /Strike limit: 4 strikes/);
});
