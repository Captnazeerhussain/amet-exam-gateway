import test from 'node:test';
import assert from 'node:assert/strict';

import { openStudentPage, makeStream, makeExamUrl, tick, KEYS } from './helpers/student-dom.js';

const WEBHOOK = 'https://script.google.com/macros/s/test/exec';
const reply = (body) => ({ ok: true, json: async () => body });

async function begin(page, roll = 'R-01') {
  page.fill('Riya Patel', roll);
  await page.submit();
  await page.submit();
  await page.submit();
  page.el('google-signin-checkbox').checked = true;
  page.el('confirm-environment-checkbox').checked = true;
  await page.submit();
  await tick(20);
}

/** An exam page that records every timer and page listener, so leftovers can be counted. */
async function openExam(t, { getUserMedia } = {}) {
  const state = { submitted: false, statusCalls: 0 };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (new URL(url).searchParams.get('action') === 'status') {
      state.statusCalls += 1;
      return reply({ ok: true, submitted: state.submitted });
    }
    return reply({ ok: true, allowed: true });
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const streams = [];
  const examUrl = await makeExamUrl({ webhookUrl: WEBHOOK });
  const page = await openStudentPage({
    examUrl,
    getUserMedia:
      getUserMedia ||
      (async () => {
        streams.push(makeStream());
        return streams.at(-1);
      }),
  });

  const intervals = new Map();
  const timeouts = [];
  let nextId = 0;
  page.win.setInterval = (fn, ms) => {
    nextId += 1;
    intervals.set(nextId, { fn, ms });
    return nextId;
  };
  page.win.clearInterval = (id) => intervals.delete(id);
  page.win.setTimeout = (fn, ms) => {
    nextId += 1;
    timeouts.push({ id: nextId, fn, ms, cleared: false });
    return nextId;
  };
  page.win.clearTimeout = (id) => {
    for (const x of timeouts) if (x.id === id) x.cleared = true;
  };

  const listeners = [];
  for (const target of [page.win, page.doc]) {
    target.addEventListener = (type, fn) => listeners.push({ target, type, fn });
    target.removeEventListener = (type, fn) => {
      const at = listeners.findIndex((l) => l.target === target && l.type === type && l.fn === fn);
      if (at >= 0) listeners.splice(at, 1);
    };
  }
  /** Fire a page event and report whether the page blocked it. */
  const fire = (type, extra = {}) => {
    let blocked = false;
    const event = { preventDefault: () => (blocked = true), ...extra };
    for (const l of [...listeners]) if (l.type === type) l.fn(event);
    return blocked;
  };
  const runIntervals = async (ms) => {
    for (const timer of [...intervals.values()]) if (timer.ms === ms) timer.fn();
    await tick(20);
  };
  const submitForm = async () => {
    state.submitted = true;
    await runIntervals(15000);
  };
  return { page, examUrl, streams, state, intervals, timeouts, listeners, fire, runIntervals, submitForm };
}

test('submitting removes every exam timer and page listener', async (t) => {
  const exam = await openExam(t);
  await begin(exam.page);
  assert.ok(exam.intervals.size >= 5);
  assert.equal(exam.fire('contextmenu'), true);
  await exam.submitForm();
  assert.equal(exam.page.el('recorded-view').hidden, false);
  assert.equal(exam.intervals.size, 0);
  assert.deepEqual(exam.listeners.map((l) => l.type), []);
});

test('after submitting, copy, right click and shortcuts work normally again', async (t) => {
  const exam = await openExam(t);
  await begin(exam.page);
  await exam.submitForm();
  assert.equal(exam.fire('contextmenu'), false);
  assert.equal(exam.fire('copy'), false);
  assert.equal(exam.fire('keydown', { key: 'F12' }), false);
});

test('closing with View Score ends everything too', async (t) => {
  const exam = await openExam(t);
  await begin(exam.page);
  await exam.page.click('view-score-btn');
  exam.page.el('view-score-teacher-pin').value = KEYS.unlockPin;
  await exam.page.click('confirm-view-score-btn');
  await tick(20);
  assert.equal(exam.page.el('submitted-view').hidden, false);
  assert.equal(exam.intervals.size, 0);
  assert.equal(exam.listeners.length, 0);
});

test('a second exam in the same tab watches with one set of monitors', async (t) => {
  const exam = await openExam(t);
  await begin(exam.page);
  const timers = exam.intervals.size;
  const types = exam.listeners.map((l) => l.type).sort();
  await exam.submitForm();
  exam.state.submitted = false;
  exam.page.el('teacher-reset-pin').value = KEYS.unlockPin;
  await exam.page.click('teacher-reset-btn');
  await begin(exam.page, 'R-02');
  assert.equal(exam.page.el('exam-stage').hidden, false);
  assert.equal(exam.intervals.size, timers);
  assert.deepEqual(exam.listeners.map((l) => l.type).sort(), types);
});

test('a camera that reconnects after submission is switched off again', async (t) => {
  const streams = [];
  let release;
  const exam = await openExam(t, {
    getUserMedia: () => {
      streams.push(makeStream());
      if (streams.length === 1) return Promise.resolve(streams[0]);
      return new Promise((resolve) => {
        release = () => resolve(streams[1]);
      });
    },
  });
  await begin(exam.page);
  streams[0].video.readyState = 'ended';
  await exam.runIntervals(2000);
  assert.equal(streams.length, 2);
  await exam.submitForm();
  release();
  await tick(20);
  assert.equal(streams[1].video.stopped, true);
  assert.equal(streams[1].audio.stopped, true);
  assert.equal(exam.page.el('hud-video').srcObject, null);
});

test('a screen wake lock granted after submission is released', async (t) => {
  const exam = await openExam(t);
  let grant;
  let released = false;
  exam.page.win.navigator.wakeLock = {
    request: () =>
      new Promise((resolve) => {
        grant = () =>
          resolve({
            released: false,
            release: async () => {
              released = true;
            },
          });
      }),
  };
  await begin(exam.page);
  await exam.submitForm();
  grant();
  await tick(20);
  assert.equal(released, true);
});

test('submitting silences a spoken warning', async (t) => {
  const exam = await openExam(t);
  let cancelled = 0;
  exam.page.win.speechSynthesis = { cancel: () => (cancelled += 1), speak() {} };
  await begin(exam.page);
  await exam.submitForm();
  assert.equal(cancelled, 1);
});

test('a form page change makes the app check for submission straight away', async (t) => {
  const exam = await openExam(t);
  await begin(exam.page);
  const frame = exam.page.el('exam-iframe');
  await frame.dispatch('load');
  assert.equal(exam.timeouts.filter((x) => [2000, 6000, 11000].includes(x.ms)).length, 0);

  await frame.dispatch('load');
  const quick = exam.timeouts.filter((x) => [2000, 6000, 11000].includes(x.ms));
  assert.deepEqual(quick.map((x) => x.ms), [2000, 6000, 11000]);

  exam.state.submitted = true;
  quick[0].fn();
  await tick(20);
  assert.equal(exam.page.el('recorded-view').hidden, false);
  assert.ok(quick.every((x) => x.cleared));
});

test('a form page change alone never closes the exam', async (t) => {
  const exam = await openExam(t);
  await begin(exam.page);
  const frame = exam.page.el('exam-iframe');
  await frame.dispatch('load');
  await frame.dispatch('load');
  for (const timer of exam.timeouts.filter((x) => x.ms <= 11000 && x.ms >= 2000)) timer.fn();
  await tick(20);
  assert.equal(exam.page.el('exam-stage').hidden, false);
});

test('reloading after submission goes straight to the recorded screen', async (t) => {
  const exam = await openExam(t);
  await begin(exam.page);
  await exam.submitForm();
  const reloaded = await openStudentPage({ examUrl: exam.examUrl, store: exam.page.store });
  assert.equal(reloaded.el('recorded-view').hidden, false);
  assert.equal(reloaded.el('start-gate').hidden, true);
});

test('reloading in the middle of an exam still shows check-in', async (t) => {
  const exam = await openExam(t);
  await begin(exam.page);
  const reloaded = await openStudentPage({ examUrl: exam.examUrl, store: exam.page.store });
  assert.equal(reloaded.el('start-gate').hidden, false);
  assert.equal(reloaded.el('recorded-view').hidden, true);
});
