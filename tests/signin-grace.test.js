import test from 'node:test';
import assert from 'node:assert/strict';

import { isAllowedAuthOrigin } from '../src/core/environment-guard.js';
import { buildStudentExamUrl } from '../src/ui/setup-app.js';
import { createExamSessionController } from '../src/ui/student-app.js';
import { openStudentPage, makeExamUrl, indexHtml, tick } from './helpers/student-dom.js';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WEBHOOK = 'https://script.google.com/macros/s/test/exec';
const EXAM_PIN = 'EXM-GRC-2026';
const GOOGLE_SIGNIN_URL =
  'https://accounts.google.com/ServiceLogin?continue=https://docs.google.com/';

const LIVE_TRACKS = {
  videoLabel: 'HD Webcam',
  videoReadyState: 'live',
  videoMuted: false,
  audioLabel: 'Mic',
  audioReadyState: 'live',
  audioMuted: false,
};

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

/** Fullscreen, focused, visible: a clean tick. */
const cleanSnap = () => ({
  isFullscreen: true,
  hasFocus: true,
  visibilityState: 'visible',
  screenWidth: 1920,
  screenHeight: 1080,
  innerWidth: 1920,
  innerHeight: 1080,
});

/** The candidate has left this tab, which is exactly what a sign-in detour looks like. */
const awaySnap = () => ({ ...cleanSnap(), hasFocus: false, visibilityState: 'hidden' });

async function startExam() {
  const sent = [];
  const fetchFn = async (url, init) => {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
    sent.push({ url: String(url), body });
    return { ok: true, json: async () => ({ ok: true, allowed: true }) };
  };
  const { token } = await buildStudentExamUrl('https://proctor.example/setup.html', {
    title: 'Google Sign-In Grace Exam',
    formUrl: 'https://docs.google.com/forms/d/e/1FAIpQLScGrace/viewform',
    webhookUrl: WEBHOOK,
    examPin: EXAM_PIN,
    unlockPin: 'TCH-GRC-9999',
    maxStrikes: 3,
    lockMode: 'hard-lock',
    devicePolicy: 'all-devices',
  });
  const controller = createExamSessionController({ token, storage: createMemoryStorage(), fetchFn });
  controller.checkEnvironment({ userAgent: DESKTOP_UA, webdriver: false });
  await controller.startExam({
    studentName: 'Riya Patel',
    rollId: 'R-01',
    examPin: EXAM_PIN,
    tracks: LIVE_TRACKS,
  });
  const eventsSent = () =>
    sent.map((entry) => entry.body?.eventType).filter((type) => typeof type === 'string');
  return { controller, eventsSent };
}

test('a Google sign-in pause counts nothing, alerts nothing, and logs one informational event', async () => {
  const { controller, eventsSent } = await startExam();

  const granted = await controller.beginSignInGrace(1_000);
  assert.equal(granted.granted, true);
  assert.equal(granted.graceSeconds, 90);
  assert.equal(granted.attemptsLeft, 1);

  // Leaving the tab is normally a strike; inside the pause it is not even reported.
  for (let t = 1_000; t < 90_000; t += 350) {
    const tickRes = await controller.evaluateTick(awaySnap(), t);
    assert.equal(tickRes.counted, false, `counted at ${t}ms`);
    assert.equal(tickRes.violation, null);
    assert.equal(tickRes.strikes, 0);
    assert.equal(tickRes.fullscreenWarning, false);
    assert.ok(tickRes.signInGraceRemainingSec > 0);
  }
  assert.equal((await controller.recordExternalViolation('DUPLICATE_TAB_DETECTED', 40_000)).counted, false);

  const pauseEvents = eventsSent();
  assert.equal(pauseEvents.filter((type) => type === 'GOOGLE_SIGNIN').length, 1);
  assert.equal(
    pauseEvents.includes('STRIKE'),
    false,
    'a sign-in detour must never be emailed as a strike'
  );

  // The moment the pause is over, strict monitoring is back (the pause ends at 1_000 + 90_000).
  const afterGrace = await controller.evaluateTick(awaySnap(), 91_500);
  assert.equal(afterGrace.counted, true);
  assert.equal(afterGrace.strikes, 1);
  assert.equal(eventsSent().filter((type) => type === 'STRIKE').length, 1);
});

test('ending the pause early restores monitoring at once', async () => {
  const { controller } = await startExam();
  await controller.beginSignInGrace(1_000);
  assert.equal((await controller.evaluateTick(awaySnap(), 5_000)).counted, false);

  const ended = controller.endSignInGrace(6_000);
  assert.equal(ended.active, false);
  assert.equal((await controller.evaluateTick(awaySnap(), 6_500)).counted, true);
});

test('the pause is capped, so it cannot be used to buy unlimited unmonitored time', async () => {
  const { controller, eventsSent } = await startExam();

  assert.equal((await controller.beginSignInGrace(1_000)).granted, true);
  controller.endSignInGrace(2_000);
  assert.equal((await controller.beginSignInGrace(3_000)).granted, true);
  controller.endSignInGrace(4_000);

  const third = await controller.beginSignInGrace(5_000);
  assert.equal(third.granted, false);
  assert.equal(third.reason, 'SIGN_IN_GRACE_EXHAUSTED');
  assert.equal(third.attemptsLeft, 0);
  assert.equal(third.active, false);

  // A refused pause leaves monitoring armed.
  assert.equal((await controller.evaluateTick(awaySnap(), 6_000)).counted, true);
  assert.equal(eventsSent().filter((type) => type === 'GOOGLE_SIGNIN').length, 2);
});

test('a fresh exam session resets the pause attempts', async () => {
  const { controller } = await startExam();
  await controller.beginSignInGrace(1_000);
  await controller.beginSignInGrace(2_000);
  assert.equal(controller.getSignInGrace(3_000).attemptsLeft, 0);

  const cleared = await controller.clearBrowserForReExam('TCH-GRC-9999');
  assert.equal(cleared.cleared, true);
  assert.equal(controller.getSignInGrace(4_000).attemptsLeft, 2);
});

async function toRulesAndBegin(page) {
  page.fill();
  await page.submit();
  await page.submit();
  await page.submit();
  page.el('confirm-environment-checkbox').checked = true;
  await page.submit();
  await tick(20);
}

test('the exam offers the sign-in pause only for a paper that needs sign-in', async () => {
  const plain = await openStudentPage();
  await toRulesAndBegin(plain);
  assert.equal(plain.el('exam-stage').hidden, false);
  assert.equal(plain.el('google-signin-exam-btn').hidden, true);

  const flagged = await openStudentPage({ examUrl: await makeExamUrl({ requiresSignIn: true }) });
  flagged.fill();
  await flagged.submit();
  await flagged.submit();
  await flagged.submit();
  await flagged.click('google-signin-link');
  flagged.el('google-signin-checkbox').checked = true;
  flagged.el('confirm-environment-checkbox').checked = true;
  await flagged.submit();
  await tick(20);
  assert.equal(flagged.el('exam-stage').hidden, false);
  assert.equal(flagged.el('google-signin-exam-btn').hidden, false);
});

test('pressing the top-bar button opens Google, shows the pause, and "I am back" ends it', async () => {
  const page = await openStudentPage({ examUrl: await makeExamUrl({ requiresSignIn: true }) });
  page.fill();
  await page.submit();
  await page.submit();
  await page.submit();
  await page.click('google-signin-link');
  page.el('google-signin-checkbox').checked = true;
  page.el('confirm-environment-checkbox').checked = true;
  await page.submit();
  await tick(20);

  assert.equal(page.el('signin-grace-banner').hidden, true);
  await page.click('google-signin-exam-btn');

  assert.equal(page.el('signin-grace-banner').hidden, false);
  assert.match(page.el('signin-grace-text').textContent, /Google sign-in pause: \d+s left/);
  assert.match(page.el('signin-grace-text').textContent, /not counted as malpractice|Nothing is counted/);
  assert.equal(page.popups.at(-1), GOOGLE_SIGNIN_URL);
  assert.equal(page.popupHandles.at(-1).closed, false);

  await page.click('signin-grace-back-btn');
  assert.equal(page.el('signin-grace-banner').hidden, true);
  assert.equal(page.popupHandles.at(-1).closed, true);
});

test('index.html keeps a single, hidden-by-default sign-in pause surface', () => {
  const html = indexHtml();
  const banner = html.match(/<div id="signin-grace-banner"[^>]*>/)?.[0] || '';
  assert.match(banner, /\shidden\b/, 'the pause banner must start hidden');
  assert.match(html, /id="google-signin-exam-btn"[^>]*\shidden/, 'the top-bar button must start hidden');
  // The pause copy must never promise a link that carries the paper address.
  assert.doesNotMatch(html, /google-signin-exam-btn[\s\S]{0,200}forms\/d\//);
});

test('isAllowedAuthOrigin only allows https://accounts.google.com and rejects lookalikes or AI sites', () => {
  assert.equal(isAllowedAuthOrigin('https://accounts.google.com/ServiceLogin'), true);
  assert.equal(isAllowedAuthOrigin('https://accounts.google.com/o/oauth2/v2/auth?client_id=123'), true);
  assert.equal(isAllowedAuthOrigin('http://accounts.google.com/ServiceLogin'), false);
  assert.equal(isAllowedAuthOrigin('https://accounts.google.com.evil.com/ServiceLogin'), false);
  assert.equal(isAllowedAuthOrigin('https://chatgpt.com/'), false);
  assert.equal(isAllowedAuthOrigin('javascript:alert(1)'), false);
  assert.equal(isAllowedAuthOrigin(''), false);
});

test('beginAuthFlow sets isAuthenticating, rejects non-Google origins, and supports same-window redirect state restore', async () => {
  const storage = createMemoryStorage();
  const { token } = await buildStudentExamUrl('https://proctor.example/setup.html', {
    title: 'OAuth Redirect Exam',
    formUrl: 'https://docs.google.com/forms/d/e/1FAIpQLScGrace/viewform',
    webhookUrl: WEBHOOK,
    examPin: EXAM_PIN,
    unlockPin: 'TCH-GRC-9999',
    maxStrikes: 3,
    lockMode: 'hard-lock',
    devicePolicy: 'all-devices',
  });
  const controller = createExamSessionController({
    token,
    storage,
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, allowed: true }) }),
  });
  controller.checkEnvironment({ userAgent: DESKTOP_UA, webdriver: false });
  await controller.startExam({
    studentName: 'Riya Patel',
    rollId: 'R-01',
    examPin: EXAM_PIN,
    tracks: LIVE_TRACKS,
  });

  // Unauthorized origin is rejected without pausing proctoring
  const badAuth = await controller.beginAuthFlow({
    url: 'https://chatgpt.com/',
    mode: 'redirect',
    nowMs: 1_000,
  });
  assert.equal(badAuth.granted, false);
  assert.equal(badAuth.reason, 'UNAUTHORIZED_AUTH_ORIGIN');
  assert.equal(controller.getAuthState(1_000).isAuthenticating, false);

  // Valid Google Auth origin sets isAuthenticating and persists redirect state
  const okAuth = await controller.beginAuthFlow({
    url: GOOGLE_SIGNIN_URL,
    mode: 'redirect',
    state: 'nonce-123',
    nowMs: 2_000,
  });
  assert.equal(okAuth.granted, true);
  assert.equal(okAuth.isAuthenticating, true);
  assert.equal(okAuth.mode, 'redirect');
  assert.equal(okAuth.state, 'nonce-123');
  assert.equal(controller.getAuthState(3_000).isAuthenticating, true);

  // Simulate returning to the app on a fresh controller instance with the same storage
  const restoredController = createExamSessionController({
    token,
    storage,
    fetchFn: async () => ({ ok: true, json: async () => ({ ok: true, allowed: true }) }),
  });
  const restored = restoredController.restoreAuthRedirectState({
    callbackUrl: 'https://proctor.example/index.html?code=abc&state=nonce-123',
    nowMs: 10_000,
  });
  assert.equal(restored.restored, true);
  assert.equal(restored.studentName, 'Riya Patel');
  assert.equal(restored.rollId, 'R-01');
  assert.equal(restoredController.getAuthState(10_000).isAuthenticating, false);
});

test('completeAuthFlow validates state nonce and resumes strike monitoring immediately', async () => {
  const { controller } = await startExam();
  await controller.beginAuthFlow({
    url: GOOGLE_SIGNIN_URL,
    mode: 'popup',
    state: 'state-xyz',
    nowMs: 1_000,
  });
  assert.equal(controller.getAuthState(2_000).isAuthenticating, true);
  assert.equal((await controller.evaluateTick(awaySnap(), 2_500)).counted, false);

  const mismatch = controller.completeAuthFlow({ state: 'wrong-state', nowMs: 3_000 });
  assert.equal(mismatch.completed, false);
  assert.equal(mismatch.reason, 'AUTH_STATE_MISMATCH');
  assert.equal(controller.getAuthState(3_000).isAuthenticating, true);

  const done = controller.completeAuthFlow({ state: 'state-xyz', nowMs: 3_500 });
  assert.equal(done.completed, true);
  assert.equal(done.isAuthenticating, false);
  assert.equal((await controller.evaluateTick(awaySnap(), 4_000)).counted, true);
});

test('reduced-size sign-in window and post-auth fullscreen restore are exempt from strikes', async () => {
  const { controller } = await startExam();
  await controller.beginAuthFlow({
    url: GOOGLE_SIGNIN_URL,
    mode: 'popup',
    state: 'resize-state',
    nowMs: 1_000,
  });

  // Reduced-size / split window during sign-in is exempt
  const reducedSizeSnap = {
    ...cleanSnap(),
    isFullscreen: true,
    innerWidth: 960,
    innerHeight: 1080,
  };
  const duringAuth = await controller.evaluateTick(reducedSizeSnap, 2_000);
  assert.equal(duringAuth.counted, false);
  assert.equal(duringAuth.strikes, 0);

  // Returning from sign-in grants a 5s window-restore grace for reduced-size / non-fullscreen
  controller.completeAuthFlow({ state: 'resize-state', nowMs: 3_000 });
  const restoringReduced = await controller.evaluateTick(reducedSizeSnap, 4_000);
  assert.equal(restoringReduced.counted, false);
  assert.equal(restoringReduced.gracePeriod, true);
  assert.equal(restoringReduced.strikes, 0);

  const restoringFullscreen = await controller.evaluateTick(
    { ...cleanSnap(), isFullscreen: false },
    5_000
  );
  assert.equal(restoringFullscreen.counted, false);
  assert.equal(restoringFullscreen.gracePeriod, true);

  // Once the 5s window-restore grace expires, reduced-size split view is enforced again
  const afterRestoreGrace = await controller.evaluateTick(reducedSizeSnap, 8_500);
  assert.equal(afterRestoreGrace.counted, true);
  assert.equal(afterRestoreGrace.strikes, 1);
});

test('Finish Exam button opens confirmation modal, shows recorded end message, and stops proctoring', async () => {
  const page = await openStudentPage();
  await toRulesAndBegin(page);
  assert.equal(page.el('exam-stage').hidden, false);
  assert.equal(page.el('finish-exam-modal').hidden, true);

  await page.click('finish-exam-btn');
  assert.equal(page.el('finish-exam-modal').hidden, false);

  await page.click('cancel-finish-exam-btn');
  assert.equal(page.el('finish-exam-modal').hidden, true);
  assert.equal(page.el('exam-stage').hidden, false);

  await page.click('finish-exam-btn');
  await page.click('confirm-finish-exam-btn');
  assert.equal(page.el('finish-exam-modal').hidden, true);
  assert.equal(page.el('exam-stage').hidden, true);
  assert.equal(page.el('recorded-view').hidden, false);
  assert.match(indexHtml(), /id="recorded-heading"[^>]*>Your response has been recorded/);
});
