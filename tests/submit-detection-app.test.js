import test from 'node:test';
import assert from 'node:assert/strict';

import { openStudentPage, makeStream, makeExamUrl, indexHtml, tick, KEYS } from './helpers/student-dom.js';

const WEBHOOK = 'https://script.google.com/macros/s/test/exec';
const reply = (body, ok = true) => ({ ok, json: async () => body });

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

async function begin(page, roll = 'R-01') {
  page.fill('Riya Patel', roll);
  await page.submit();
  await page.submit();
  await page.submit();
  page.el('confirm-environment-checkbox').checked = true;
  await page.submit();
  await tick(20);
}

/** Open a page whose Google script is faked; `status` answers the status requests. */
async function openExam(t, { status = () => reply({ ok: true, submitted: false }), webhookUrl = WEBHOOK } = {}) {
  const statusCalls = [];
  const events = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const parsed = new URL(url);
    if (parsed.searchParams.get('action') === 'status') {
      statusCalls.push(parsed);
      return status(statusCalls.length);
    }
    if (init.method === 'POST') events.push(JSON.parse(init.body));
    return reply({ ok: true, allowed: true });
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const examUrl = await makeExamUrl({ webhookUrl });
  const streams = [];
  const page = await openStudentPage({
    examUrl,
    getUserMedia: async () => {
      streams.push(makeStream());
      return streams.at(-1);
    },
  });
  const timers = [];
  page.win.setInterval = (fn, ms) => timers.push({ fn, ms });
  /** Let every 15 second timer fire once. */
  const poll = async () => {
    for (const timer of timers.filter((x) => x.ms === 15000)) timer.fn();
    await tick(20);
  };
  return { page, examUrl, streams, statusCalls, events, poll };
}

const submitted = () => reply({ ok: true, submitted: true });

test('the recorded screen shows recorded and viva notification without score or iframe', () => {
  const view = indexHtml().match(/<main id="recorded-view"[\s\S]*?<\/main>/)?.[0] || '';
  assert.match(view, /Your response has been recorded/);
  assert.match(view, /Thank you\. YOU WILL BE NOTIFIED FOR VIVA/);
  assert.doesNotMatch(view, /<iframe|score/i);
});

test('a reported submission closes the form, stops the camera, attempts window.close and shows the message', async (t) => {
  const exam = await openExam(t, { status: submitted });
  let closed = false;
  exam.page.win.close = () => {
    closed = true;
  };
  await begin(exam.page);
  assert.equal(exam.page.el('exam-stage').hidden, false);
  await exam.poll();

  assert.equal(exam.page.el('recorded-view').hidden, false);
  assert.equal(exam.page.el('exam-stage').hidden, true);
  assert.equal(exam.page.el('submitted-view').hidden, true);
  assert.equal(exam.page.el('exam-iframe').src, 'about:blank');
  assert.equal(exam.streams[0].video.stopped, true);
  assert.equal(closed, true);
  assert.equal(exam.statusCalls[0].searchParams.get('rollId'), 'R-01');
  assert.ok(exam.statusCalls[0].searchParams.get('sessionId'));
  const event = exam.events.find((e) => e.eventType === 'SUBMITTED');
  assert.equal(event?.reason, 'FORM_SUBMITTED');
});

test('after an automatic close the same roll number cannot reopen the exam', async (t) => {
  const exam = await openExam(t, { status: submitted });
  await begin(exam.page);
  await exam.poll();

  const again = await openStudentPage({ examUrl: exam.examUrl, store: exam.page.store });
  await begin(again);
  assert.equal(again.el('exam-stage').hidden, true);
  assert.match(again.el('details-error').textContent, /already been saved and submitted/);
});

const KEEP_GOING = {
  'not submitted': () => reply({ ok: true, submitted: false }),
  'an older script': () => reply({ ok: true }),
  'a text value': () => reply({ ok: true, submitted: 'true' }),
  'an HTTP error': () => reply({ submitted: true }, false),
  'a network failure': () => Promise.reject(new Error('offline')),
  'a page that is not JSON': () => ({ ok: true, json: async () => JSON.parse('<html>') }),
};

for (const [name, status] of Object.entries(KEEP_GOING)) {
  test(`the exam carries on after ${name}`, async (t) => {
    const exam = await openExam(t, { status });
    await begin(exam.page);
    await exam.poll();
    await exam.poll();
    assert.equal(exam.page.el('exam-stage').hidden, false);
    assert.equal(exam.streams[0].video.stopped, false);
    assert.equal(exam.statusCalls.length, 2);
  });
}

test('only one status request runs at a time', async (t) => {
  const gate = deferred();
  const exam = await openExam(t, { status: () => gate.promise });
  await begin(exam.page);
  await exam.poll();
  await exam.poll();
  assert.equal(exam.statusCalls.length, 1);
  gate.resolve(submitted());
  await tick(20);
  assert.equal(exam.page.el('recorded-view').hidden, false);
});

test('nothing is asked when the exam link has no online check', async (t) => {
  const exam = await openExam(t, { status: submitted, webhookUrl: '' });
  await begin(exam.page);
  await exam.poll();
  assert.equal(exam.statusCalls.length, 0);
  assert.equal(exam.page.el('exam-stage').hidden, false);
});

test('nothing more is asked once the exam has closed', async (t) => {
  const exam = await openExam(t, { status: submitted });
  await begin(exam.page);
  await exam.poll();
  await exam.poll();
  assert.equal(exam.statusCalls.length, 1);
});

test('a late answer for an earlier candidate does not close the next exam', async (t) => {
  const gate = deferred();
  const exam = await openExam(t, {
    status: (n) => (n === 1 ? gate.promise : reply({ ok: true, submitted: false })),
  });
  await begin(exam.page);
  await exam.poll();
  await exam.page.click('view-score-btn');
  exam.page.el('view-score-teacher-pin').value = KEYS.unlockPin;
  await exam.page.click('confirm-view-score-btn');
  await tick(20);
  exam.page.el('teacher-reset-pin').value = KEYS.unlockPin;
  await exam.page.click('teacher-reset-btn');
  await begin(exam.page, 'R-02');
  gate.resolve(submitted());
  await tick(20);
  assert.equal(exam.page.el('exam-stage').hidden, false);
  assert.equal(exam.page.el('recorded-view').hidden, true);
});

test('the invigilator can clear the browser from the recorded screen', async (t) => {
  const exam = await openExam(t, { status: submitted });
  await begin(exam.page);
  await exam.poll();
  await exam.page.click('recorded-reexam-btn');
  assert.equal(exam.page.el('start-gate').hidden, false);
  assert.equal(exam.page.el('recorded-view').hidden, true);
  assert.equal(exam.page.el('teacher-reset-panel').open, true);
  assert.equal(exam.page.el('teacher-reset-panel').hidden, false);
});
