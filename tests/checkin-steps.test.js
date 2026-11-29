import test from 'node:test';
import assert from 'node:assert/strict';

import {
  openStudentPage,
  makeStream,
  makeExamUrl,
  indexHtml,
  tick,
  KEYS,
  IPHONE_UA,
} from './helpers/student-dom.js';

const step = (page) =>
  ['step-details', 'step-camera', 'step-rules'].findIndex((id) => !page.el(id).hidden) + 1;

async function toCamera(page) {
  page.fill();
  await page.submit();
}

async function toRules(page) {
  await toCamera(page);
  await page.submit();
  await page.submit();
  page.el('google-signin-checkbox').checked = true;
  page.el('confirm-environment-checkbox').checked = true;
}

async function begin(page) {
  await page.submit();
  await tick(20);
}

/** A page whose getUserMedia hands out fresh streams and remembers them. */
async function openWithStreams(options = {}) {
  const streams = [];
  const page = await openStudentPage({
    getUserMedia: async () => {
      streams.push(makeStream(options.stream));
      return streams.at(-1);
    },
    ...options,
  });
  return { page, streams };
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test('index.html has no fullscreen gate', () => {
  assert.doesNotMatch(indexHtml(), /enter-fullscreen-gate-btn|fullscreen-gate-status/);
});

test('blank details block Continue', async () => {
  const page = await openStudentPage();
  page.fill('Riya', '', KEYS.examPin);
  await page.submit();
  assert.equal(step(page), 1);
  assert.equal(page.el('details-error').textContent, 'Enter your full name, roll number and exam key.');
});

test('camera step asks once and then continues', async () => {
  const page = await openStudentPage();
  await toCamera(page);
  assert.equal(step(page), 2);
  assert.equal(page.cameraCalls(), 0);
  await page.submit();
  assert.equal(page.el('camera-btn').textContent, 'Continue');
  assert.equal(step(page), 2);
  await page.submit();
  assert.equal(step(page), 3);
  assert.equal(page.cameraCalls(), 1);
});

test('double submit while the camera prompt is open asks once', async () => {
  const gate = deferred();
  const page = await openStudentPage({ getUserMedia: () => gate.promise });
  await toCamera(page);
  const first = page.submit();
  const second = page.submit();
  await tick();
  assert.equal(page.cameraCalls(), 1);
  assert.equal(page.el('camera-btn').disabled, true);
  gate.resolve(makeStream());
  await Promise.all([first, second]);
  assert.equal(page.el('camera-btn').disabled, false);
});

test('denied camera shows permission help and stays on step 2', async () => {
  const page = await openStudentPage({
    getUserMedia: async () => {
      throw new Error('NotAllowedError');
    },
  });
  await toCamera(page);
  await page.submit();
  assert.equal(step(page), 2);
  assert.match(page.el('camera-error').textContent, /permission is required/);
  assert.equal(page.el('camera-btn').disabled, false);
});

test('virtual camera is refused on step 2 and its stream is stopped', async () => {
  const { page, streams } = await openWithStreams({ stream: { videoLabel: 'OBS Virtual Camera' } });
  await toCamera(page);
  await page.submit();
  await page.submit();
  assert.equal(step(page), 2);
  assert.match(page.el('camera-error').textContent, /Virtual camera/);
  assert.equal(streams[0].video.stopped, true);
});

test('begin reuses the step 2 stream', async () => {
  const { page, streams } = await openWithStreams();
  await toRules(page);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, false);
  assert.equal(page.cameraCalls(), 1);
  assert.equal(page.el('hud-video').srcObject, streams[0]);
  assert.equal(streams[0].video.stopped, false);
});

test('begin requests fullscreen before awaiting anything', async () => {
  const page = await openStudentPage();
  await toRules(page);
  const pending = page.submit();
  assert.equal(page.log.at(-1), 'fullscreen');
  await pending;
});

test('refused fullscreen does not start the exam', async () => {
  const page = await openStudentPage({ fullscreen: 'refused' });
  await toRules(page);
  await begin(page);
  await tick(200);
  assert.equal(page.el('exam-stage').hidden, true);
  assert.match(page.el('start-error').textContent, /Fullscreen did not start/);
  assert.equal(step(page), 3);
});

test('devices without fullscreen support can still start', async () => {
  const page = await openStudentPage({ userAgent: IPHONE_UA, fullscreen: 'refused' });
  await toRules(page);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, false);
});

test('unticked rules box does not start the exam', async () => {
  const page = await openStudentPage();
  await toRules(page);
  page.el('confirm-environment-checkbox').checked = false;
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, true);
  assert.match(page.el('start-error').textContent, /Tick the box/);
});

test('stream ended before Begin returns to step 2 without starting', async () => {
  const { page, streams } = await openWithStreams();
  await toRules(page);
  streams[0].video.readyState = 'ended';
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, true);
  assert.equal(step(page), 2);
  assert.equal(page.el('camera-error').hidden, false);
});

test('a track ending on step 3 withdraws Continue and returns to step 2', async () => {
  const { page, streams } = await openWithStreams();
  await toRules(page);
  streams[0].audio.end();
  assert.equal(step(page), 2);
  assert.equal(page.el('camera-btn').textContent, 'Turn on camera and microphone');
  assert.equal(streams[0].video.stopped, true);
});

test('wrong exam key returns to step 1, keeps the camera on and then succeeds', async () => {
  const { page, streams } = await openWithStreams();
  await toRules(page);
  page.el('exam-pin').value = 'EXM-NOPE-0000';
  await begin(page);
  assert.equal(step(page), 1);
  assert.match(page.el('details-error').textContent, /Incorrect Exam Access Key/);
  assert.equal(streams[0].video.stopped, false);

  page.el('exam-pin').value = KEYS.examPin;
  await page.submit();
  await page.submit();
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, false);
  assert.equal(page.cameraCalls(), 1);
});

test('values edited after Back are the ones used', async () => {
  const page = await openStudentPage();
  await toRules(page);
  await page.click('rules-back-btn');
  assert.equal(step(page), 2);
  await page.click('camera-back-btn');
  assert.equal(step(page), 1);
  page.el('student-name').value = 'Arjun Kumar';
  page.el('roll-id').value = 'R-02';
  await page.submit();
  await page.submit();
  await begin(page);
  assert.match(page.el('active-candidate-badge').textContent, /Arjun Kumar • R-02/);
});

test('already used key reveals the resume box on step 1', async () => {
  const examUrl = await makeExamUrl();
  const first = await openStudentPage({ examUrl });
  await toRules(first);
  await begin(first);

  const again = await openStudentPage({ examUrl, store: first.store });
  await toRules(again);
  await begin(again);
  assert.equal(step(again), 1);
  assert.equal(again.el('resume-field-group').hidden, false);
});

test('name not on the class list shows on step 1', async () => {
  const examUrl = await makeExamUrl({ rosterText: 'R-77, Meera Nair' });
  const page = await openStudentPage({ examUrl });
  await toRules(page);
  await begin(page);
  assert.equal(step(page), 1);
  assert.match(page.el('details-error').textContent, /class list/);
});

test('reset stops the camera and returns to step 1', async () => {
  const { page, streams } = await openWithStreams();
  await toCamera(page);
  await page.submit();
  await page.click('camera-back-btn');
  page.el('teacher-reset-pin').value = KEYS.unlockPin;
  await page.click('teacher-reset-btn');
  assert.equal(streams[0].video.stopped, true);
  assert.equal(streams[0].audio.stopped, true);
  assert.equal(step(page), 1);
  assert.deepEqual(page.popups, []);
});

test('reset discards a camera stream that arrives late', async () => {
  const gate = deferred();
  const page = await openStudentPage({ getUserMedia: () => gate.promise });
  await toCamera(page);
  const pending = page.submit();
  await page.click('camera-back-btn');
  page.el('teacher-reset-pin').value = KEYS.unlockPin;
  await page.click('teacher-reset-btn');
  const late = makeStream();
  gate.resolve(late);
  await pending;
  assert.equal(late.video.stopped, true);
  assert.equal(step(page), 1);
});

test('invigilator options show only on step 1', async () => {
  const page = await openStudentPage();
  assert.equal(page.el('teacher-reset-panel').hidden, false);
  await toCamera(page);
  assert.equal(page.el('teacher-reset-panel').hidden, true);
});

test('submitted view re-exam button opens invigilator options on step 1', async () => {
  const page = await openStudentPage();
  await toCamera(page);
  await page.click('submitted-reexam-btn');
  assert.equal(step(page), 1);
  assert.equal(page.el('teacher-reset-panel').open, true);
  assert.equal(page.el('teacher-reset-panel').hidden, false);
});

test('a step error is scrolled into view', async () => {
  const page = await openStudentPage();
  await page.submit();
  assert.deepEqual(page.el('details-error').scrolls, [{ block: 'nearest' }]);
});

test('focus returns to the camera button after the prompt, allowed or denied', async () => {
  let calls = 0;
  const page = await openStudentPage({
    getUserMedia: async () => {
      calls += 1;
      if (calls === 1) throw new Error('NotAllowedError');
      return makeStream();
    },
  });
  await toCamera(page);
  await page.submit();
  assert.equal(page.el('camera-btn').focused, 1);
  await page.submit();
  assert.equal(page.el('camera-btn').focused, 2);
});

test('focus returns to Begin after a refused fullscreen', async () => {
  const page = await openStudentPage({ fullscreen: 'refused' });
  await toRules(page);
  await begin(page);
  await tick(200);
  assert.equal(page.el('start-exam-btn').focused, 1);
});

test('after an exam, Continue says the invigilator must clear the browser', async () => {
  const page = await openStudentPage();
  await toRules(page);
  await begin(page);
  await page.click('submitted-reexam-btn');
  await page.submit();
  assert.equal(step(page), 1);
  assert.match(page.el('details-error').textContent, /clear this browser/);

  page.el('teacher-reset-pin').value = KEYS.unlockPin;
  await page.click('teacher-reset-btn');
  await toRules(page);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, false);
});

test('a track ending on step 2 withdraws Continue', async () => {
  const { page, streams } = await openWithStreams();
  await toCamera(page);
  await page.submit();
  streams[0].video.end();
  assert.equal(step(page), 2);
  assert.equal(page.el('camera-btn').textContent, 'Turn on camera and microphone');
  assert.equal(page.el('camera-error').hidden, false);
});

test('a wrong resume key shows on step 1', async () => {
  const examUrl = await makeExamUrl();
  const first = await openStudentPage({ examUrl });
  await toRules(first);
  await begin(first);

  const again = await openStudentPage({ examUrl, store: first.store });
  await toRules(again);
  await begin(again);
  again.el('resume-pin').value = 'TCH-WRONG-1111';
  await again.submit();
  await again.submit();
  await begin(again);
  assert.equal(step(again), 1);
  assert.match(again.el('details-error').textContent, /Invalid Invigilator Resume Key/);
});

test('an already submitted exam shows on step 1', async () => {
  const examUrl = await makeExamUrl();
  const first = await openStudentPage({ examUrl });
  await toRules(first);
  await begin(first);
  await first.click('view-score-btn');
  first.el('view-score-teacher-pin').value = KEYS.unlockPin;
  await first.click('confirm-view-score-btn');
  await tick(20);
  assert.equal(first.el('submitted-view').hidden, false);

  const again = await openStudentPage({ examUrl, store: first.store });
  await toRules(again);
  await begin(again);
  assert.equal(step(again), 1);
  assert.match(again.el('details-error').textContent, /already been saved and submitted/);
});

/** A 1920x1080 laptop at 150% Windows scaling, with the browser zoomed to the given level. */
function zoomTo(page, zoom) {
  page.win.screen = { width: 1280, height: 720 };
  page.win.innerWidth = Math.round(1280 / zoom);
  page.win.innerHeight = Math.round(720 / zoom);
}

for (const zoom of [0.8, 1.1]) {
  test(`browser zoomed to ${Math.round(zoom * 100)}% does not start the exam and says how to fix it`, async () => {
    const { page, streams } = await openWithStreams();
    await toRules(page);
    zoomTo(page, zoom);
    const focused = page.el('start-exam-btn').focused;
    await page.submit();
    assert.equal(page.el('exam-stage').hidden, true);
    assert.equal(step(page), 3);
    assert.match(page.el('start-error').textContent, /zoom to 100%.*Ctrl and 0/);
    assert.equal(page.el('start-exam-btn').disabled, false);
    assert.equal(page.el('start-exam-btn').focused, focused + 1);
    assert.equal(streams[0].video.stopped, false);
    assert.equal(page.store.size, 0);
  });
}

test('after the zoom is fixed, Begin starts the exam', async () => {
  const page = await openStudentPage();
  await toRules(page);
  zoomTo(page, 0.8);
  await page.submit();
  zoomTo(page, 1);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, false);
  assert.equal(page.el('start-error').hidden, true);
});

test('a page that fills the screen shortly after fullscreen still starts', async () => {
  const page = await openStudentPage();
  await toRules(page);
  page.win.innerHeight = 940;
  setTimeout(() => {
    page.win.innerHeight = 1080;
  }, 250);
  await page.submit();
  assert.equal(page.el('exam-stage').hidden, false);
});

test('phones are not held to the laptop zoom rule', async () => {
  const page = await openStudentPage({ userAgent: IPHONE_UA });
  await toRules(page);
  zoomTo(page, 0.8);
  await begin(page);
  assert.equal(page.el('exam-stage').hidden, false);
});
