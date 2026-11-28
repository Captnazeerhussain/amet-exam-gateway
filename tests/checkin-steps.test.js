import test from 'node:test';
import assert from 'node:assert/strict';

import { openStudentPage, indexHtml, tick, KEYS, IPHONE_UA } from './helpers/student-dom.js';

async function begin(page) {
  page.fill();
  page.el('confirm-environment-checkbox').checked = true;
  await page.submit();
  await tick(20);
}

test('begin requests fullscreen before asking for the camera', async () => {
  const page = await openStudentPage();
  await begin(page);
  assert.deepEqual(page.log.slice(0, 2), ['fullscreen', 'camera']);
  assert.equal(page.el('exam-stage').hidden, false);
});

test('refused fullscreen does not start the exam', async () => {
  const page = await openStudentPage({ fullscreen: 'refused' });
  page.el('exam-stage').hidden = true;
  await begin(page);
  await tick(200);
  assert.equal(page.el('exam-stage').hidden, true);
  assert.match(page.el('start-error').textContent, /Fullscreen did not start/);
  assert.equal(page.cameraCalls(), 0);
});

test('devices without fullscreen support can still start', async () => {
  const page = await openStudentPage({ userAgent: IPHONE_UA, fullscreen: 'refused' });
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, false);
});

test('index.html has no sign-in or fullscreen gate', () => {
  assert.doesNotMatch(indexHtml(), /google-signin|enter-fullscreen-gate-btn|fullscreen-gate-status/);
});

test('re-exam reset opens no popup', async () => {
  const page = await openStudentPage();
  page.el('teacher-reset-pin').value = KEYS.unlockPin;
  await page.click('teacher-reset-btn');
  assert.equal(page.el('teacher-reset-success').hidden, false);
  assert.deepEqual(page.popups, []);
});
