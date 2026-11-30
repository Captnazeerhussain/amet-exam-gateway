import { parseEnvelopeMetadata, decryptExamEnvelope, verifyPin } from '../core/crypto-gate.js';
import {
  evaluateStartupEnvironment,
  evaluateGoogleSignInInFrame,
  evaluateRuntimeIntegrity,
  isUnauthorizedDomNode,
  isAllowedAuthOrigin,
} from '../core/environment-guard.js';
import {
  validateMediaTracks,
  analyzeVideoFrame,
  analyzeAudioSamples,
  classifyAudioRms,
} from '../core/media-monitor.js';
import { createStrikeEngine } from '../core/strike-engine.js';
import { isOnRoster } from '../core/roster.js';
import { createTelemetryClient } from '../core/telemetry-client.js';
import {
  formatWatermarkText,
  buildWatermarkGrid,
  formatAiCanaryText,
  formatMalpracticeAlert,
} from '../core/watermark.js';
import { createStepFlow } from './steps.js';

const CONSECUTIVE_MEDIA_VIOLATION_THRESHOLD = 3;
const RUNTIME_POLL_INTERVAL_MS = 350;
const MEDIA_SAMPLE_INTERVAL_MS = 2000;
const WATERMARK_REFRESH_INTERVAL_MS = 10000;
const HEARTBEAT_INTERVAL_MS = 15000;
const TOAST_AUTO_HIDE_MS = 6000;
const POST_UNLOCK_GRACE_MS = 3000;
const FULLSCREEN_WARNING_GRACE_MS = 10000;
const CLAIM_TIMEOUT_MS = 3500;
// Google limits simultaneous script runs, so ask sparingly.
const SUBMISSION_POLL_INTERVAL_MS = 15000;
// Extra checks after the form changes page, so a submission is noticed in seconds.
const FORM_CHANGE_CHECK_DELAYS_MS = [2000, 6000, 11000];
const SUBMISSION_CHECK_TIMEOUT_MS = 10000;
// Esc / the browser toolbar can steal focus for a moment when fullscreen is exited.
// Focus loss longer than this while out of fullscreen is a real WINDOW_BLUR strike.
const BLUR_GRACE_MS = 2000;
const POST_UNLOCK_MEDIA_GRACE_MS = 5000;
// A Google sign-in detour happens on accounts.google.com, outside this page and inside a
// cross-origin frame whose URL cannot be read. So it is opened by the candidate, time-boxed here,
// logged to the webhook as one GOOGLE_SIGNIN row, and never counted or alerted as malpractice.
const SIGN_IN_GRACE_MS = 90_000;
const SIGN_IN_GRACE_MAX_ATTEMPTS = 2;
const POST_AUTH_WINDOW_GRACE_MS = 5000;
const AUTH_WINDOW_RESTORE_VIOLATIONS = new Set([
  'WINDOW_BLUR',
  'FULLSCREEN_EXITED',
  'SIDE_PANEL_OR_SPLIT_VIEW',
  'MOBILE_SPLIT_SCREEN',
]);
const AUDIO_FFT_SIZE = 2048;
const AUDIO_COLLECT_INTERVAL_MS = 200;

const BLOCKED_REASON_MESSAGES = {
  AUTOMATION_DETECTED:
    'Browser automation (WebDriver) detected. Close automated tools and open the exam in a standard Chrome or Safari window.',
  IN_APP_WEBVIEW_BLOCKED:
    'In-app browsers (WhatsApp, Instagram, Claude, Facebook, Line) are blocked. Copy the link and open it directly in Google Chrome or Apple Safari.',
  LAPTOP_BLOCKED_BY_POLICY:
    'This exam enforces a Phones-Only policy. Open the exam link on an Android phone (Chrome) or iPhone (Safari).',
  EXTENDED_DISPLAY_DETECTED:
    'An external or extended monitor was detected. Unplug secondary displays or disable screen mirroring and reload this page.',
};

// Why a paper that demands a Google sign-in can still not be taken here: the sign-in happens in a
// top-level tab, while the paper runs in a third-party iframe that Google's sign-in page refuses to
// load (X-Frame-Options: DENY). These are the browsers that can never bridge that gap.
const SIGN_IN_BLOCKED_REASON_MESSAGES = {
  BROWSER_COOKIES_DISABLED:
    'Cookies are switched off in this browser, so no Google session can be created. Allow cookies for this site, or ask your invigilator for a paper that does not require sign-in.',
  IOS_SHARES_NO_SIGNIN_WITH_EMBEDDED_FORM:
    'iPhone and iPad cannot pass a Google sign-in into an embedded form, because every browser on iOS blocks third-party cookies. Ask your invigilator for a paper that does not require sign-in.',
  FIREFOX_SHARES_NO_SIGNIN_WITH_EMBEDDED_FORM:
    'Firefox isolates third-party cookies, so an embedded Google Form cannot see your sign-in. Open this link in Chrome or Edge, or ask your invigilator for a paper that does not require sign-in.',
};

/**
 * Create an in-memory Storage-compatible fallback.
 * @returns {{ getItem(key: string): string | null, setItem(key: string, value: string): void }}
 */
function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
    clearProctorKeys: () => {
      for (const key of Array.from(store.keys())) {
        if (key.startsWith('proctor_')) {
          store.delete(key);
        }
      }
    },
  };
}

/**
 * Safely read from a Storage-like object without throwing in private/restricted browsers.
 * @param {{ getItem(key: string): string | null } | null | undefined} storage
 * @param {string} key
 * @returns {string | null}
 */
function safeStorageGet(storage, key) {
  try {
    return storage && typeof storage.getItem === 'function' ? storage.getItem(key) : null;
  } catch {
    return null;
  }
}

/**
 * Safely write to a Storage-like object without throwing on QuotaExceededError.
 * @param {{ setItem(key: string, value: string): void } | null | undefined} storage
 * @param {string} key
 * @param {string} value
 */
function safeStorageSet(storage, key, value) {
  try {
    if (storage && typeof storage.setItem === 'function') {
      storage.setItem(key, value);
    }
  } catch {
    // Ignore storage quota/security errors so live proctoring continues uninterrupted.
  }
}

/**
 * Wrap a Storage-like object with an in-memory fallback so QuotaExceededError or
 * SecurityError never drops strike state or telemetry queue items.
 * @param {{ getItem(key: string): string | null, setItem(key: string, value: string): void }} backingStorage
 * @returns {{ getItem(key: string): string | null, setItem(key: string, value: string): void }}
 */
function createResilientStorage(backingStorage) {
  const fallback = new Map();
  let writeFailed = false;

  return {
    getItem(key) {
      if (writeFailed && fallback.has(key)) {
        return fallback.get(key);
      }
      try {
        const val = backingStorage?.getItem?.(key);
        if (val !== null && val !== undefined) {
          return val;
        }
      } catch {
        // Ignore storage read errors in restricted contexts.
      }
      return fallback.has(key) ? fallback.get(key) : null;
    },
    setItem(key, value) {
      const str = String(value);
      fallback.set(key, str);
      try {
        backingStorage?.setItem?.(key, str);
      } catch {
        writeFailed = true;
      }
    },
    removeItem(key) {
      fallback.delete(key);
      try {
        if (typeof backingStorage?.removeItem === 'function') {
          backingStorage.removeItem(key);
        } else if (typeof backingStorage?.setItem === 'function') {
          backingStorage.setItem(key, '');
        }
      } catch {
        // Ignore storage removal errors in restricted contexts.
      }
    },
    clearProctorKeys() {
      for (const key of Array.from(fallback.keys())) {
        if (key.startsWith('proctor_')) {
          fallback.delete(key);
        }
      }
      try {
        if (typeof backingStorage?.clearProctorKeys === 'function') {
          backingStorage.clearProctorKeys();
          return;
        }
        if (typeof backingStorage?.length === 'number' && typeof backingStorage?.key === 'function') {
          const keysToRemove = [];
          for (let i = 0; i < backingStorage.length; i += 1) {
            const k = backingStorage.key(i);
            if (typeof k === 'string' && k.startsWith('proctor_')) {
              keysToRemove.push(k);
            }
          }
          for (const k of keysToRemove) {
            if (typeof backingStorage.removeItem === 'function') {
              backingStorage.removeItem(k);
            } else if (typeof backingStorage.setItem === 'function') {
              backingStorage.setItem(k, '');
            }
          }
        }
      } catch {
        // Ignore storage enumeration errors in restricted contexts.
      }
    },
  };
}

/**
 * Resolve browser storage by global property name with safe in-memory fallback.
 * @param {{ getItem(key: string): string | null, setItem(key: string, value: string): void } | undefined} provided
 * @param {'sessionStorage' | 'localStorage'} propName
 * @returns {{ getItem(key: string): string | null, setItem(key: string, value: string): void }}
 */
function resolveStorage(provided, propName) {
  if (provided) {
    return createResilientStorage(provided);
  }
  try {
    if (typeof globalThis !== 'undefined' && globalThis[propName]) {
      return createResilientStorage(globalThis[propName]);
    }
  } catch {
    // Accessing Web Storage can throw in strict Incognito / sandboxed frames.
  }
  return createMemoryStorage();
}

/**
 * Generate a collision-resistant random session ID without relying on Node-only APIs.
 * @returns {string}
 */
function generateSessionId() {
  try {
    if (typeof globalThis !== 'undefined' && typeof globalThis.crypto?.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
    if (typeof globalThis !== 'undefined' && typeof globalThis.crypto?.getRandomValues === 'function') {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(12));
      let hex = '';
      for (let i = 0; i < bytes.length; i += 1) {
        hex += bytes[i].toString(16).padStart(2, '0');
      }
      return `sess_${hex}`;
    }
  } catch {
    // Fall back to Math.random if crypto is unavailable.
  }
  return `sess_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Create the pure exam session controller orchestrating crypto, environment guards,
 * media liveness, debounced strikes, watermarks, and offline-resilient telemetry.
 * @param {{
 *   token: string,
 *   storage?: { getItem(key: string): string | null, setItem(key: string, value: string): void },
 *   fetchFn?: Function
 * }} deps
 */
export function createExamSessionController(deps) {
  if (!deps || typeof deps !== 'object' || typeof deps.token !== 'string' || !deps.token.trim()) {
    throw new Error('Exam token is required');
  }

  const token = deps.token.trim();
  const meta = parseEnvelopeMetadata(token);
  const sessionStore = resolveStorage(deps.storage, 'localStorage');
  const telemetryStore = resolveStorage(deps.storage, 'localStorage');

  let deviceType = 'desktop';
  let supportsFullscreen = true;
  let activeStudentName = '';
  let activeRollId = '';
  let activeExamTitle = '';
  let activeSessionId = '';
  let activeWebhookUrl = '';
  let isCheckingSubmission = false;
  let strikeEngine = null;
  let telemetryClient = null;
  let cameraOk = true;
  let micSpikes = 0;
  let consecutiveBlackFrames = 0;
  let consecutiveSpeechSpikes = 0;
  let unlockGraceUntil = null;
  let postAuthWindowGraceUntil = null;
  let mediaGraceUntil = null;
  let fullscreenLostAtMs = null;
  let blurStartedAtMs = null;
  let isSubmitted = false;
  let isViewingScore = false;
  let isAuthenticating = false;
  let authRedirectState = null;
  let signInGraceUntilMs = null;
  let signInGraceAttempts = 0;

  function authStateKey() {
    return `proctor_auth_state_${meta.unlockHash.slice(0, 16)}`;
  }

  /**
   * Describe the current Google sign-in pause without changing anything but expired state.
   * @param {number} [nowMs]
   * @returns {{ active: boolean, isAuthenticating: boolean, remainingSec: number, attemptsUsed: number, attemptsLeft: number }}
   */
  function signInGraceStatus(nowMs = Date.now()) {
    const currentMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (signInGraceUntilMs !== null && currentMs >= signInGraceUntilMs) {
      postAuthWindowGraceUntil = signInGraceUntilMs + POST_AUTH_WINDOW_GRACE_MS;
      signInGraceUntilMs = null;
      isAuthenticating = false;
    }
    const remainingMs = signInGraceUntilMs === null ? 0 : signInGraceUntilMs - currentMs;
    const active = remainingMs > 0;
    return {
      active,
      isAuthenticating: isAuthenticating || active,
      remainingSec: active ? Math.ceil(remainingMs / 1000) : 0,
      attemptsUsed: signInGraceAttempts,
      attemptsLeft: Math.max(0, SIGN_IN_GRACE_MAX_ATTEMPTS - signInGraceAttempts),
    };
  }

  /**
   * Open a bounded pause for a Google sign-in detour. Nothing inside the pause is counted as a
   * strike or sent as a malpractice alert; one informational GOOGLE_SIGNIN event is logged so the
   * invigilator can see the detour.
   * @param {number} [nowMs]
   * @returns {Promise<{ granted: boolean, graceSeconds: number, reason: string | null, active: boolean, isAuthenticating: boolean, remainingSec: number, attemptsUsed: number, attemptsLeft: number }>}
   */
  async function beginSignInGrace(nowMs = Date.now()) {
    ensureStarted();
    const currentMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (signInGraceAttempts >= SIGN_IN_GRACE_MAX_ATTEMPTS) {
      return {
        granted: false,
        graceSeconds: 0,
        reason: 'SIGN_IN_GRACE_EXHAUSTED',
        ...signInGraceStatus(currentMs),
      };
    }
    signInGraceAttempts += 1;
    signInGraceUntilMs = currentMs + SIGN_IN_GRACE_MS;
    isAuthenticating = true;
    const graceSeconds = Math.round(SIGN_IN_GRACE_MS / 1000);
    void safeEnqueue(
      'GOOGLE_SIGNIN',
      { attempts: signInGraceAttempts, graceSeconds },
      new Date(currentMs).toISOString()
    ).catch(() => {});
    return { granted: true, graceSeconds, reason: null, ...signInGraceStatus(currentMs) };
  }

  /**
   * Close the pause early, when the candidate says they are back.
   * @param {number} [nowMs]
   * @returns {{ active: boolean, isAuthenticating: boolean, remainingSec: number, attemptsUsed: number, attemptsLeft: number }}
   */
  function endSignInGrace(nowMs = Date.now()) {
    const currentMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (signInGraceUntilMs !== null || isAuthenticating) {
      postAuthWindowGraceUntil = currentMs + POST_AUTH_WINDOW_GRACE_MS;
    }
    signInGraceUntilMs = null;
    isAuthenticating = false;
    authRedirectState = null;
    return signInGraceStatus(currentMs);
  }

  /**
   * Start an allowlisted Google OAuth flow (same-window redirect preferred, or popup fallback).
   * Pauses blur/visibilitychange strike listeners via `isAuthenticating` until completion or timeout.
   * @param {{ url: string, mode?: 'redirect' | 'popup', state?: string, nowMs?: number }} [options]
   */
  async function beginAuthFlow(options = {}) {
    ensureStarted();
    const currentMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const url = typeof options.url === 'string' ? options.url : '';
    const mode = options.mode === 'popup' ? 'popup' : 'redirect';

    if (!isAllowedAuthOrigin(url)) {
      return {
        granted: false,
        graceSeconds: 0,
        reason: 'UNAUTHORIZED_AUTH_ORIGIN',
        mode,
        url: '',
        state: null,
        ...signInGraceStatus(currentMs),
      };
    }

    const grace = await beginSignInGrace(currentMs);
    if (!grace.granted) {
      return {
        ...grace,
        mode,
        url: '',
        state: null,
      };
    }

    const stateNonce =
      typeof options.state === 'string' && options.state.length > 0
        ? options.state
        : `auth_${Math.random().toString(36).slice(2, 12)}`;
    authRedirectState = stateNonce;

    if (mode === 'redirect') {
      safeStorageSet(
        sessionStore,
        authStateKey(),
        JSON.stringify({
          state: stateNonce,
          studentName: activeStudentName,
          rollId: activeRollId,
          sessionId: activeSessionId,
          startedAtMs: currentMs,
          expiresAtMs: currentMs + SIGN_IN_GRACE_MS,
        })
      );
    }

    return {
      ...grace,
      mode,
      url,
      state: stateNonce,
    };
  }

  /**
   * Complete an active OAuth flow (e.g., on callback/token receipt) and resume strike listeners.
   * @param {{ state?: string, nowMs?: number }} [options]
   */
  function completeAuthFlow(options = {}) {
    const currentMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    if (
      typeof options.state === 'string' &&
      options.state.length > 0 &&
      authRedirectState &&
      options.state !== authRedirectState
    ) {
      return {
        completed: false,
        reason: 'AUTH_STATE_MISMATCH',
        ...signInGraceStatus(currentMs),
      };
    }
    sessionStore.removeItem?.(authStateKey());
    const status = endSignInGrace(currentMs);
    return {
      completed: true,
      reason: null,
      ...status,
    };
  }

  /**
   * Restore persisted proctoring context when returning from a same-window OAuth redirect.
   * @param {{ callbackUrl?: string, nowMs?: number }} [options]
   */
  function restoreAuthRedirectState(options = {}) {
    const currentMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const raw = safeStorageGet(sessionStore, authStateKey());
    if (!raw) {
      return { restored: false, reason: 'NO_PENDING_AUTH_REDIRECT' };
    }
    sessionStore.removeItem?.(authStateKey());
    isAuthenticating = false;
    signInGraceUntilMs = null;
    authRedirectState = null;

    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') {
        return { restored: false, reason: 'INVALID_AUTH_STATE' };
      }
      if (Number.isFinite(parsed.expiresAtMs) && currentMs > parsed.expiresAtMs) {
        return { restored: false, reason: 'AUTH_REDIRECT_EXPIRED' };
      }
      if (typeof options.callbackUrl === 'string' && options.callbackUrl.length > 0) {
        const parsedUrl = new URL(options.callbackUrl);
        const hashParams = new URLSearchParams(parsedUrl.hash.replace(/^#/, ''));
        const callbackState = parsedUrl.searchParams.get('state') || hashParams.get('state');
        if (callbackState && parsed.state && callbackState !== parsed.state) {
          return { restored: false, reason: 'AUTH_STATE_MISMATCH' };
        }
      }
      return {
        restored: true,
        reason: null,
        studentName: parsed.studentName || '',
        rollId: parsed.rollId || '',
        sessionId: parsed.sessionId || '',
        state: parsed.state || '',
      };
    } catch {
      return { restored: false, reason: 'INVALID_AUTH_STATE' };
    }
  }

  function ensureStarted() {
    if (!strikeEngine || !telemetryClient) {
      throw new Error('EXAM_NOT_STARTED');
    }
  }

  function recordedKey() {
    return `proctor_recorded_${meta.unlockHash.slice(0, 16)}`;
  }

  async function safeEnqueue(eventType, details, nowIso) {
    if (!telemetryClient) {
      return { delivered: 0, pending: 0 };
    }
    try {
      return await telemetryClient.enqueue(eventType, details, nowIso);
    } catch {
      return { delivered: 0, pending: 0 };
    }
  }

  async function recordViolationAndNotify(reason, nowMs = Date.now(), snapshotOrFn = null) {
    ensureStarted();
    const grace = signInGraceStatus(nowMs);
    if (grace.active) {
      // The candidate is away completing a Google sign-in: count nothing, alert nothing.
      const graceState = strikeEngine.getState();
      return {
        counted: false,
        strikes: graceState.strikes,
        maxStrikes: graceState.maxStrikes,
        locked: graceState.locked,
        reason,
        alertMessage: null,
      };
    }
    const res = strikeEngine.recordViolation(reason, nowMs);
    if (!res.counted) {
      return {
        ...res,
        alertMessage: null,
      };
    }

    let snapshotBase64 = null;
    if (typeof snapshotOrFn === 'function') {
      try {
        snapshotBase64 = snapshotOrFn();
      } catch {
        snapshotBase64 = null;
      }
    } else if (typeof snapshotOrFn === 'string') {
      snapshotBase64 = snapshotOrFn;
    }

    const alertMessage = formatMalpracticeAlert({
      studentName: activeStudentName,
      rollId: activeRollId,
      reason,
      strikes: res.strikes,
      maxStrikes: res.maxStrikes,
    });

    const eventIso = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
    const snapshotField =
      typeof snapshotBase64 === 'string' && snapshotBase64.length > 0 ? { snapshotBase64 } : {};

    // Enqueue asynchronously after synchronous storage persistence so UI never stalls on mobile data.
    void safeEnqueue(
      'STRIKE',
      {
        strikes: res.strikes,
        locked: res.locked,
        reason,
        cameraOk,
        micSpikes,
        ...snapshotField,
      },
      eventIso
    ).catch(() => {});

    if (res.locked) {
      void safeEnqueue(
        'LOCKOUT',
        {
          strikes: res.strikes,
          locked: true,
          reason,
          cameraOk,
          micSpikes,
          ...snapshotField,
        },
        eventIso
      ).catch(() => {});
    }

    return {
      ...res,
      alertMessage,
    };
  }

  function getMetadata() {
    return { ...meta };
  }

  function checkEnvironment(envSnapshot) {
    const result = evaluateStartupEnvironment({
      ...envSnapshot,
      devicePolicy: meta.devicePolicy,
    });
    deviceType = result.deviceType;
    supportsFullscreen = result.supportsFullscreen;
    return result;
  }

  async function startExam({
    studentName,
    rollId,
    examPin,
    tracks,
    nowIso = new Date().toISOString(),
    snapshotBase64 = null,
    resumePin = '',
  }) {
    const cleanName = typeof studentName === 'string' ? studentName.trim() : '';
    const cleanRoll = typeof rollId === 'string' ? rollId.trim() : '';
    if (!cleanName || !cleanRoll) {
      throw new Error('STUDENT_INFO_REQUIRED');
    }

    const decrypted = await decryptExamEnvelope(token, examPin);
    // Student login: the typed name + roll number must be on the teacher's class list.
    if (!(await isOnRoster(decrypted.roster, cleanName, cleanRoll))) {
      throw new Error('NOT_ON_ROSTER');
    }
    const mediaCheck = validateMediaTracks(tracks);
    if (!mediaCheck.valid) {
      throw new Error(mediaCheck.reason);
    }

    const sessionLookupKey = `proctor_session_${cleanRoll}_${meta.unlockHash.slice(0, 16)}`;
    const submittedLookupKey = `proctor_submitted_${cleanRoll}_${meta.unlockHash.slice(0, 16)}`;
    const usedKey = `proctor_used_${meta.unlockHash.slice(0, 16)}`;
    if (safeStorageGet(sessionStore, submittedLookupKey)) {
      throw new Error('FORM_ALREADY_SUBMITTED');
    }
    const previousSessionId = safeStorageGet(sessionStore, sessionLookupKey);
    const usedLocally = Boolean(previousSessionId || safeStorageGet(sessionStore, usedKey));

    // Invigilator resume: the Teacher Unlock Key re-admits a candidate after a crash,
    // reload, or device swap (and lets the next candidate use a shared lab PC).
    const cleanResumePin = typeof resumePin === 'string' ? resumePin.trim() : '';
    let resuming = false;
    if (cleanResumePin) {
      if (!(await verifyPin(cleanResumePin, decrypted.unlockSalt, decrypted.unlockHash))) {
        throw new Error('INVALID_RESUME_KEY');
      }
      resuming = true;
    }
    if (usedLocally && !resuming) {
      throw new Error('KEY_ALREADY_USED');
    }

    // Same browser + same roll: continue the original session so strike history carries over.
    const sessionId = resuming && previousSessionId ? previousSessionId : generateSessionId();

    // Server-side single-use claim check (blocks reopening in Incognito/another browser when webhookUrl is set)
    if (decrypted.webhookUrl && typeof (deps.fetchFn || globalThis.fetch) === 'function') {
      const fetchFn = deps.fetchFn || ((u, i) => globalThis.fetch(u, i));
      const controllerAbort = typeof AbortController === 'function' ? new AbortController() : null;
      const claimTimer = controllerAbort
        ? setTimeout(() => controllerAbort.abort(), CLAIM_TIMEOUT_MS)
        : null;
      try {
        const claimUrl = new URL(decrypted.webhookUrl);
        claimUrl.searchParams.set('action', 'claim');
        claimUrl.searchParams.set('rollId', cleanRoll);
        claimUrl.searchParams.set('examTitle', decrypted.title);
        claimUrl.searchParams.set('sessionId', sessionId);
        if (resuming) {
          claimUrl.searchParams.set('resume', '1');
        }
        const claimRes = await fetchFn(claimUrl.toString(), {
          method: 'GET',
          signal: controllerAbort?.signal,
        });
        if (claimRes && claimRes.ok && typeof claimRes.json === 'function') {
          const claimData = await claimRes.json();
          if (claimData && claimData.allowed === false) {
            if (claimData.reason === 'FORM_ALREADY_SUBMITTED') {
              throw new Error('FORM_ALREADY_SUBMITTED');
            }
            if (!resuming && claimData.reason === 'KEY_ALREADY_USED') {
              throw new Error('KEY_ALREADY_USED');
            }
          }
        }
      } catch (claimErr) {
        if (
          claimErr instanceof Error &&
          (claimErr.message === 'KEY_ALREADY_USED' || claimErr.message === 'FORM_ALREADY_SUBMITTED')
        ) {
          throw claimErr;
        }
        // Fail open on transient offline/CORS errors so honest students on flaky Wi-Fi are not blocked.
      } finally {
        if (claimTimer) {
          clearTimeout(claimTimer);
        }
      }
    }

    safeStorageSet(sessionStore, sessionLookupKey, sessionId);
    safeStorageSet(sessionStore, usedKey, cleanRoll);

    activeStudentName = cleanName;
    activeRollId = cleanRoll;
    activeExamTitle = decrypted.title;
    activeSessionId = sessionId;
    activeWebhookUrl = decrypted.webhookUrl || '';
    cameraOk = true;
    micSpikes = 0;
    consecutiveBlackFrames = 0;
    consecutiveSpeechSpikes = 0;
    unlockGraceUntil = null;
    postAuthWindowGraceUntil = null;
    mediaGraceUntil = null;
    fullscreenLostAtMs = null;
    blurStartedAtMs = null;
    isSubmitted = false;
    isViewingScore = false;
    isAuthenticating = false;
    authRedirectState = null;
    signInGraceUntilMs = null;
    signInGraceAttempts = 0;
    sessionStore.removeItem?.(authStateKey());

    strikeEngine = createStrikeEngine({
      sessionKey: `proctor_strikes_${sessionId}`,
      maxStrikes: decrypted.maxStrikes,
      lockMode: decrypted.lockMode,
      storage: sessionStore,
      verifyUnlockPinFn: (candidatePin) =>
        verifyPin(candidatePin, decrypted.unlockSalt, decrypted.unlockHash),
    });

    telemetryClient = createTelemetryClient({
      webhookUrl: decrypted.webhookUrl,
      sessionMeta: {
        sessionId,
        studentName: cleanName,
        rollId: cleanRoll,
        examTitle: decrypted.title,
        deviceType,
      },
      storage: telemetryStore,
      fetchFn: deps.fetchFn,
    });

    if (resuming && strikeEngine.getState().locked) {
      // The invigilator is physically present and has just entered the unlock key.
      await strikeEngine.attemptTeacherUnlock(cleanResumePin);
    }

    const initialState = strikeEngine.getState();
    const startEventType = resuming ? 'RESUME' : 'START';
    const snapshotField =
      typeof snapshotBase64 === 'string' && snapshotBase64.length > 0 ? { snapshotBase64 } : {};

    // Enqueue asynchronously after synchronous storage persistence so exam start never stalls.
    void safeEnqueue(
      startEventType,
      {
        strikes: initialState.strikes,
        locked: initialState.locked,
        cameraOk,
        micSpikes,
        ...(resuming ? { reason: 'INVIGILATOR_RESUME' } : {}),
        ...snapshotField,
      },
      nowIso
    ).catch(() => {});

    const watermarkText = formatWatermarkText({
      studentName: cleanName,
      rollId: cleanRoll,
      sessionId,
      timestampIso: nowIso,
    });
    const watermarkTiles = buildWatermarkGrid(watermarkText, 24);
    const aiCanaryText = formatAiCanaryText({
      studentName: cleanName,
      rollId: cleanRoll,
      sessionId,
      examTitle: decrypted.title,
    });

    return {
      title: decrypted.title,
      formUrl: decrypted.formUrl,
      deviceType,
      supportsFullscreen,
      sessionId,
      resumed: resuming,
      watermarkText,
      watermarkTiles,
      aiCanaryText,
      state: initialState,
    };
  }

  async function evaluateTick(runtimeSnapshot, nowMs = Date.now(), snapshotBase64 = null) {
    ensureStarted();
    if (isSubmitted || isViewingScore) {
      fullscreenLostAtMs = null;
      blurStartedAtMs = null;
      return {
        ok: true,
        submitted: isSubmitted,
        viewingScore: isViewingScore,
        violation: null,
        counted: false,
        freezeForm: false,
        fullscreenWarning: false,
        fullscreenRemainingSec: 0,
        alertMessage: null,
        ...strikeEngine.getState(),
      };
    }
    const currentMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const grace = signInGraceStatus(currentMs);
    if (grace.active) {
      // A sign-in detour is not a violation, and must not raise the fullscreen warning either.
      fullscreenLostAtMs = null;
      blurStartedAtMs = null;
      return {
        ok: true,
        submitted: isSubmitted,
        viewingScore: isViewingScore,
        violation: null,
        counted: false,
        freezeForm: false,
        fullscreenWarning: false,
        fullscreenRemainingSec: 0,
        alertMessage: null,
        signInGraceRemainingSec: grace.remainingSec,
        ...strikeEngine.getState(),
      };
    }
    const integrity = evaluateRuntimeIntegrity({
      deviceType,
      ...runtimeSnapshot,
    });

    const outOfFullscreenVisible =
      deviceType !== 'ios' &&
      !runtimeSnapshot?.isFullscreen &&
      runtimeSnapshot?.visibilityState === 'visible';

    if (runtimeSnapshot?.hasFocus !== false) {
      blurStartedAtMs = null;
    } else if (blurStartedAtMs === null) {
      blurStartedAtMs = currentMs;
    }

    // Esc / the toolbar can briefly steal focus when fullscreen is exited, so a short blur
    // while out of fullscreen routes to the 10s Fullscreen Freeze Warning. A blur that lasts
    // longer than BLUR_GRACE_MS is the student working in another window: normal WINDOW_BLUR
    // strikes apply (pressing Esc must not make leaving the exam cheaper).
    const effectiveViolation =
      outOfFullscreenVisible &&
      integrity.violation === 'WINDOW_BLUR' &&
      blurStartedAtMs !== null &&
      currentMs - blurStartedAtMs < BLUR_GRACE_MS
        ? 'FULLSCREEN_EXITED'
        : integrity.violation;

    if (unlockGraceUntil !== null) {
      if (
        integrity.ok ||
        currentMs >= unlockGraceUntil ||
        effectiveViolation !== 'FULLSCREEN_EXITED'
      ) {
        unlockGraceUntil = null;
      } else {
        return {
          ok: false,
          violation: effectiveViolation,
          counted: false,
          freezeForm: true,
          fullscreenWarning: false,
          fullscreenRemainingSec: 0,
          alertMessage: null,
          gracePeriod: true,
          ...strikeEngine.getState(),
        };
      }
    }

    if (postAuthWindowGraceUntil !== null) {
      if (
        integrity.ok ||
        currentMs >= postAuthWindowGraceUntil ||
        !AUTH_WINDOW_RESTORE_VIOLATIONS.has(effectiveViolation)
      ) {
        postAuthWindowGraceUntil = null;
      } else {
        fullscreenLostAtMs = null;
        return {
          ok: false,
          violation: effectiveViolation,
          counted: false,
          freezeForm: false,
          fullscreenWarning: false,
          fullscreenRemainingSec: 0,
          alertMessage: null,
          gracePeriod: true,
          ...strikeEngine.getState(),
        };
      }
    }

    if (integrity.ok) {
      fullscreenLostAtMs = null;
      return {
        ok: true,
        violation: null,
        counted: false,
        freezeForm: false,
        fullscreenWarning: false,
        fullscreenRemainingSec: 0,
        alertMessage: null,
        ...strikeEngine.getState(),
      };
    }

    if (effectiveViolation === 'FULLSCREEN_EXITED') {
      if (fullscreenLostAtMs === null) {
        fullscreenLostAtMs = currentMs;
      }
      const elapsedLostMs = currentMs - fullscreenLostAtMs;
      if (elapsedLostMs < FULLSCREEN_WARNING_GRACE_MS) {
        const fullscreenRemainingSec = Math.max(
          1,
          Math.ceil((FULLSCREEN_WARNING_GRACE_MS - elapsedLostMs) / 1000)
        );
        return {
          ok: false,
          violation: 'FULLSCREEN_EXITED',
          counted: false,
          freezeForm: true,
          fullscreenWarning: true,
          fullscreenRemainingSec,
          alertMessage: null,
          ...strikeEngine.getState(),
        };
      }
      // 10 seconds elapsed without returning to fullscreen: count strike and reset 10s window if still unlocked.
      fullscreenLostAtMs = currentMs;
      const fsStrike = await recordViolationAndNotify('FULLSCREEN_EXITED', currentMs, snapshotBase64);
      return {
        ok: false,
        violation: 'FULLSCREEN_EXITED',
        counted: fsStrike.counted,
        freezeForm: true,
        fullscreenWarning: !fsStrike.locked,
        fullscreenRemainingSec: 10,
        alertMessage: fsStrike.alertMessage,
        ...strikeEngine.getState(),
      };
    }

    let strikeResult = null;
    if (!integrity.ok && effectiveViolation) {
      strikeResult = await recordViolationAndNotify(effectiveViolation, currentMs, snapshotBase64);
    }

    // Still out of fullscreen while blurred: keep the form frozen and the countdown running.
    let freezeForm = false;
    let fullscreenRemainingSec = 0;
    if (outOfFullscreenVisible) {
      if (fullscreenLostAtMs === null) {
        fullscreenLostAtMs = currentMs;
      }
      freezeForm = true;
      fullscreenRemainingSec = Math.max(
        1,
        Math.ceil((FULLSCREEN_WARNING_GRACE_MS - ((currentMs - fullscreenLostAtMs) % FULLSCREEN_WARNING_GRACE_MS)) / 1000)
      );
    }

    return {
      ok: integrity.ok,
      violation: effectiveViolation,
      counted: strikeResult ? strikeResult.counted : false,
      freezeForm,
      fullscreenWarning: freezeForm && !strikeEngine.getState().locked,
      fullscreenRemainingSec,
      alertMessage: strikeResult ? strikeResult.alertMessage : null,
      ...strikeEngine.getState(),
    };
  }

  async function evaluateMediaSample(
    { rgbaPixels, audioSamples, audioRms, tracks } = {},
    nowMs = Date.now(),
    snapshotBase64 = null
  ) {
    ensureStarted();
    if (isSubmitted || isViewingScore) {
      return {
        cameraOk: true,
        micOk: true,
        submitted: isSubmitted,
        viewingScore: isViewingScore,
        rms: 0,
        isSpeechSpike: false,
        counted: false,
        alertMessage: null,
        ...strikeEngine.getState(),
      };
    }
    let audio = { rms: 0, isSpeechSpike: false };
    if (Number.isFinite(audioRms)) {
      audio = classifyAudioRms(audioRms);
    } else if (audioSamples !== undefined && audioSamples !== null) {
      audio = analyzeAudioSamples(audioSamples);
    }

    if (tracks !== undefined && tracks !== null) {
      const trackRes = validateMediaTracks(tracks);
      if (!trackRes.valid) {
        cameraOk =
          trackRes.reason !== 'CAMERA_INACTIVE' && trackRes.reason !== 'VIRTUAL_CAMERA_BLOCKED';
        const micOk = trackRes.reason !== 'MIC_INACTIVE';
        const inUnlockGrace =
          mediaGraceUntil !== null &&
          Number.isFinite(nowMs) &&
          nowMs < mediaGraceUntil &&
          trackRes.reason !== 'VIRTUAL_CAMERA_BLOCKED';
        if (inUnlockGrace) {
          // Give the page time to re-acquire an ended camera/mic after a teacher unlock.
          return {
            cameraOk,
            micOk,
            violation: trackRes.reason,
            rms: audio.rms,
            isSpeechSpike: audio.isSpeechSpike,
            counted: false,
            alertMessage: null,
            gracePeriod: true,
            ...strikeEngine.getState(),
          };
        }
        const trackStrike = await recordViolationAndNotify(trackRes.reason, nowMs, snapshotBase64);
        return {
          cameraOk,
          micOk,
          violation: trackRes.reason,
          rms: audio.rms,
          isSpeechSpike: audio.isSpeechSpike,
          counted: trackStrike.counted,
          alertMessage: trackStrike.alertMessage,
          ...strikeEngine.getState(),
        };
      }
    }

    let strikeResult = null;

    if (rgbaPixels !== undefined && rgbaPixels !== null) {
      const frame = analyzeVideoFrame(rgbaPixels);
      cameraOk = !frame.isBlackOrCovered;

      if (frame.isBlackOrCovered) {
        consecutiveBlackFrames += 1;
        if (consecutiveBlackFrames >= CONSECUTIVE_MEDIA_VIOLATION_THRESHOLD) {
          consecutiveBlackFrames = 0;
          strikeResult = await recordViolationAndNotify('CAMERA_COVERED', nowMs, snapshotBase64);
        }
      } else {
        consecutiveBlackFrames = 0;
      }
    } else {
      cameraOk = true;
      consecutiveBlackFrames = 0;
    }

    if (audio.isSpeechSpike) {
      consecutiveSpeechSpikes += 1;
      if (consecutiveSpeechSpikes >= CONSECUTIVE_MEDIA_VIOLATION_THRESHOLD) {
        consecutiveSpeechSpikes = 0;
        micSpikes += 1;
        const speechRes = await recordViolationAndNotify('SPEECH_DETECTED', nowMs, snapshotBase64);
        if (!strikeResult || speechRes.counted) {
          strikeResult = speechRes;
        }
      }
    } else {
      consecutiveSpeechSpikes = 0;
    }

    return {
      cameraOk,
      micOk: true,
      rms: audio.rms,
      isSpeechSpike: audio.isSpeechSpike,
      counted: strikeResult ? strikeResult.counted : false,
      alertMessage: strikeResult ? strikeResult.alertMessage : null,
      ...strikeEngine.getState(),
    };
  }

  async function recordExternalViolation(reason, nowMs = Date.now(), snapshotBase64 = null) {
    ensureStarted();
    if (isSubmitted || isViewingScore) {
      return {
        reason,
        submitted: isSubmitted,
        viewingScore: isViewingScore,
        counted: false,
        alertMessage: null,
        ...strikeEngine.getState(),
      };
    }
    const res = await recordViolationAndNotify(reason, nowMs, snapshotBase64);
    return {
      reason,
      counted: res.counted,
      alertMessage: res.alertMessage,
      ...strikeEngine.getState(),
    };
  }

  async function sendHeartbeat(nowIso = new Date().toISOString()) {
    ensureStarted();
    const state = strikeEngine.getState();
    return safeEnqueue(
      'HEARTBEAT',
      {
        strikes: state.strikes,
        locked: state.locked,
        cameraOk,
        micSpikes,
      },
      nowIso
    );
  }

  async function unlockExam(teacherPin, nowMs = Date.now()) {
    ensureStarted();
    const result = await strikeEngine.attemptTeacherUnlock(teacherPin);
    if (result.unlocked) {
      const currentMs = Number.isFinite(nowMs) ? nowMs : Date.now();
      consecutiveBlackFrames = 0;
      consecutiveSpeechSpikes = 0;
      unlockGraceUntil = currentMs + POST_UNLOCK_GRACE_MS;
      mediaGraceUntil = currentMs + POST_UNLOCK_MEDIA_GRACE_MS;
      // Start a fresh 10s fullscreen warning window; never reuse the pre-lockout timestamp.
      fullscreenLostAtMs = null;
      blurStartedAtMs = null;
      // Enqueue asynchronously so unlock resolves immediately without blocking on webhook latency.
      void safeEnqueue(
        'UNLOCK',
        {
          strikes: result.strikes,
          locked: false,
          reason: 'TEACHER_UNLOCK',
          cameraOk,
          micSpikes,
        },
        new Date(currentMs).toISOString()
      ).catch(() => {});
    }
    return result;
  }

  function getRefreshWatermark(nowIso = new Date().toISOString()) {
    const watermarkText = formatWatermarkText({
      studentName: activeStudentName,
      rollId: activeRollId,
      sessionId: activeSessionId,
      timestampIso: nowIso,
    });
    return {
      watermarkText,
      watermarkTiles: buildWatermarkGrid(watermarkText, 24),
    };
  }

  function formatCurrentAlert(reason, stateSnapshot) {
    const state = stateSnapshot || strikeEngine?.getState() || { strikes: 0, maxStrikes: meta.maxStrikes };
    return formatMalpracticeAlert({
      studentName: activeStudentName,
      rollId: activeRollId,
      reason,
      strikes: state.strikes,
      maxStrikes: state.maxStrikes,
    });
  }

  function markSubmitted({ reason = 'FORM_SUBMITTED', nowIso = new Date().toISOString(), viewingScore = false } = {}) {
    ensureStarted();
    isSubmitted = true;
    if (viewingScore) {
      isViewingScore = true;
    }
    const submittedLookupKey = `proctor_submitted_${activeRollId}_${meta.unlockHash.slice(0, 16)}`;
    safeStorageSet(sessionStore, submittedLookupKey, nowIso);
    if (!viewingScore) {
      safeStorageSet(sessionStore, recordedKey(), nowIso);
    }
    fullscreenLostAtMs = null;
    blurStartedAtMs = null;
    unlockGraceUntil = null;
    postAuthWindowGraceUntil = null;
    mediaGraceUntil = null;

    const state = strikeEngine.getState();
    void safeEnqueue(
      'SUBMITTED',
      {
        strikes: state.strikes,
        locked: false,
        reason,
        cameraOk,
        micSpikes,
      },
      nowIso
    ).catch(() => {});

    return {
      submitted: true,
      viewingScore: isViewingScore,
      strikes: state.strikes,
      maxStrikes: state.maxStrikes,
      locked: false,
    };
  }

  /**
   * Ask the exam's Google script whether the current candidate has submitted the form.
   * Anything other than a clear yes for this same session means the exam carries on.
   * @returns {Promise<boolean>}
   */
  async function checkSubmission() {
    const fetchFn =
      deps.fetchFn ||
      (typeof globalThis.fetch === 'function' ? (u, i) => globalThis.fetch(u, i) : null);
    if (!fetchFn || !activeWebhookUrl || !activeSessionId || isSubmitted || isCheckingSubmission) {
      return false;
    }
    const sessionId = activeSessionId;
    const abort = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = abort ? setTimeout(() => abort.abort(), SUBMISSION_CHECK_TIMEOUT_MS) : null;
    isCheckingSubmission = true;
    try {
      const url = new URL(activeWebhookUrl);
      url.searchParams.set('action', 'status');
      url.searchParams.set('rollId', activeRollId);
      url.searchParams.set('sessionId', sessionId);
      const res = await fetchFn(url.toString(), { method: 'GET', signal: abort?.signal });
      if (!res?.ok) {
        return false;
      }
      const data = await res.json();
      return data?.submitted === true && sessionId === activeSessionId && !isSubmitted;
    } catch {
      return false;
    } finally {
      isCheckingSubmission = false;
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  /**
   * @param {string} teacherPin
   * @returns {Promise<boolean>}
   */
  async function verifyTeacherPin(teacherPin) {
    const cleanPin = typeof teacherPin === 'string' ? teacherPin.trim() : '';
    return Boolean(cleanPin) && verifyPin(cleanPin, meta.unlockSalt, meta.unlockHash);
  }

  /** True once this browser has seen this exam link's form submitted, until a teacher reset. */
  function hasRecordedSubmission() {
    return Boolean(safeStorageGet(sessionStore, recordedKey()));
  }

  function selectViewScore({ nowIso = new Date().toISOString() } = {}) {
    return markSubmitted({ reason: 'VIEW_SCORE_SELECTED', nowIso, viewingScore: true });
  }

  function isSubmittedOrViewingScore() {
    return isSubmitted || isViewingScore;
  }

  /**
   * Clear browser-side proctor state (session, submission lock, strike history, queued telemetry)
   * after verifying the Teacher Unlock Key so a re-exam or new candidate can start fresh.
   * @param {string} teacherPin
   * @param {string} [rollId='']
   * @returns {Promise<{ cleared: boolean }>}
   */
  async function clearBrowserForReExam(teacherPin, rollId = '') {
    if (!(await verifyTeacherPin(teacherPin))) {
      return { cleared: false };
    }

    const hashPrefix = meta.unlockHash.slice(0, 16);
    const candidateRolls = new Set();
    const cleanRoll = typeof rollId === 'string' ? rollId.trim() : '';
    if (cleanRoll) {
      candidateRolls.add(cleanRoll);
    }
    if (activeRollId) {
      candidateRolls.add(activeRollId);
    }
    const usedRoll = safeStorageGet(sessionStore, `proctor_used_${hashPrefix}`);
    if (usedRoll) {
      candidateRolls.add(usedRoll);
    }

    for (const r of candidateRolls) {
      const sessKey = `proctor_session_${r}_${hashPrefix}`;
      const existingSessId = safeStorageGet(sessionStore, sessKey);
      if (existingSessId) {
        sessionStore.removeItem?.(`proctor_strikes_${existingSessId}`);
        telemetryStore.removeItem?.(`proctor_queue_${existingSessId}`);
      }
      sessionStore.removeItem?.(sessKey);
      sessionStore.removeItem?.(`proctor_submitted_${r}_${hashPrefix}`);
    }
    if (activeSessionId) {
      sessionStore.removeItem?.(`proctor_strikes_${activeSessionId}`);
      telemetryStore.removeItem?.(`proctor_queue_${activeSessionId}`);
    }
    sessionStore.removeItem?.(`proctor_used_${hashPrefix}`);
    sessionStore.removeItem?.(recordedKey());
    sessionStore.clearProctorKeys?.();
    if (telemetryStore !== sessionStore) {
      telemetryStore.clearProctorKeys?.();
    }

    activeStudentName = '';
    activeRollId = '';
    activeExamTitle = '';
    activeSessionId = '';
    activeWebhookUrl = '';
    strikeEngine = null;
    telemetryClient = null;
    cameraOk = true;
    micSpikes = 0;
    consecutiveBlackFrames = 0;
    consecutiveSpeechSpikes = 0;
    unlockGraceUntil = null;
    postAuthWindowGraceUntil = null;
    mediaGraceUntil = null;
    fullscreenLostAtMs = null;
    blurStartedAtMs = null;
    isSubmitted = false;
    isViewingScore = false;
    isAuthenticating = false;
    authRedirectState = null;
    signInGraceUntilMs = null;
    signInGraceAttempts = 0;
    sessionStore.removeItem?.(authStateKey());

    return { cleared: true };
  }

  return {
    getMetadata,
    checkEnvironment,
    startExam,
    evaluateTick,
    evaluateMediaSample,
    recordExternalViolation,
    sendHeartbeat,
    unlockExam,
    verifyTeacherPin,
    selectViewScore,
    markSubmitted,
    checkSubmission,
    hasRecordedSubmission,
    isSubmittedOrViewingScore,
    clearBrowserForReExam,
    getRefreshWatermark,
    formatCurrentAlert,
    beginSignInGrace,
    endSignInGrace,
    getSignInGrace: signInGraceStatus,
    beginAuthFlow,
    completeAuthFlow,
    restoreAuthRedirectState,
    getAuthState: signInGraceStatus,
  };
}

/**
 * Stop all MediaStream tracks safely without throwing.
 * @param {MediaStream | null | undefined} stream
 */
function stopMediaStream(stream) {
  try {
    const tracks = stream?.getTracks?.();
    if (Array.isArray(tracks)) {
      for (const track of tracks) {
        try {
          track.stop?.();
        } catch {
          // Ignore individual track stop failure.
        }
      }
    }
  } catch {
    // Ignore stream inspection failure.
  }
}

/**
 * Initialize the browser Student Exam Runner UI, hardware monitors, stealth overlays, and deterrents.
 * @param {Document | null} [doc]
 * @param {Window | null} [win]
 */
export function initStudentPage(
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null
) {
  if (!doc || typeof doc.getElementById !== 'function') {
    return;
  }

  const appRoot = doc.getElementById('proctor-app');
  if (!appRoot) {
    return;
  }

  // Global error boundary: never allow unhandled exceptions to tear down the exam iframe.
  try {
    win?.addEventListener?.('error', (event) => {
      console.error('[ExamProctor] Caught runtime error:', event?.message || event);
    });
    win?.addEventListener?.('unhandledrejection', (event) => {
      console.error('[ExamProctor] Caught unhandled rejection:', event?.reason || event);
    });
  } catch {
    // Ignore if window event registration is unavailable.
  }

  const missingView = doc.getElementById('missing-exam-view');
  const blockedView = doc.getElementById('blocked-view');
  const blockedReasonsList = doc.getElementById('blocked-reasons');
  const startGate = doc.getElementById('start-gate');
  const policySummary = doc.getElementById('policy-summary');
  const startError = doc.getElementById('start-error');
  const startForm = doc.getElementById('start-form');
  const startExamBtn = doc.getElementById('start-exam-btn');
  const detailsError = doc.getElementById('details-error');
  const cameraError = doc.getElementById('camera-error');
  const cameraBtn = doc.getElementById('camera-btn');
  const cameraBackBtn = doc.getElementById('camera-back-btn');
  const rulesBackBtn = doc.getElementById('rules-back-btn');
  const checkVideo = doc.getElementById('check-video');
  const checkMicFill = doc.getElementById('check-mic-fill');
  const studentNameInput = doc.getElementById('student-name');
  const rollIdInput = doc.getElementById('roll-id');
  const examPinInput = doc.getElementById('exam-pin');
  const googleSignInLink = doc.getElementById('google-signin-link');
  const googleSignInCheckbox = doc.getElementById('google-signin-checkbox');
  const signInBlock = doc.getElementById('signin-block');
  const signInBlockedNotice = doc.getElementById('signin-blocked-notice');
  const signInCheckRow = doc.getElementById('google-signin-check-row');
  const confirmEnvCheckbox = doc.getElementById('confirm-environment-checkbox');
  const resumeFieldGroup = doc.getElementById('resume-field-group');
  const resumePinInput = doc.getElementById('resume-pin');
  const teacherResetPanel = doc.getElementById('teacher-reset-panel');
  const teacherResetPinInput = doc.getElementById('teacher-reset-pin');
  const teacherResetBtn = doc.getElementById('teacher-reset-btn');
  const teacherResetError = doc.getElementById('teacher-reset-error');
  const teacherResetSuccess = doc.getElementById('teacher-reset-success');
  const submittedReexamBtn = doc.getElementById('submitted-reexam-btn');
  const examTitleDisplay = doc.getElementById('exam-title-display');

  const examStage = doc.getElementById('exam-stage');
  const examIframe = doc.getElementById('exam-iframe');
  let stealthWatermarkLayer = doc.getElementById('stealth-watermark-layer');
  let aiCanaryLayer = doc.getElementById('ai-canary-layer');
  let moireShieldLayer = doc.getElementById('moire-shield-layer');

  const hudVideo = doc.getElementById('hud-video');
  const cameraStatusDot = doc.getElementById('camera-status-dot');
  const cameraStatusText = doc.getElementById('camera-status-text');
  const micMeterFill = doc.getElementById('mic-meter-fill');
  const strikePill = doc.getElementById('strike-pill');
  const viewScoreBtn = doc.getElementById('view-score-btn');
  const reenterFullscreenBtn = doc.getElementById('reenter-fullscreen-btn');
  const signInExamBtn = doc.getElementById('google-signin-exam-btn');
  const signInGraceBanner = doc.getElementById('signin-grace-banner');
  const signInGraceText = doc.getElementById('signin-grace-text');
  const signInGraceBackBtn = doc.getElementById('signin-grace-back-btn');

  const malpracticeToast = doc.getElementById('malpractice-toast');
  const fullscreenWarningOverlay = doc.getElementById('fullscreen-warning-overlay');
  const fsWarningCountdown = doc.getElementById('fs-warning-countdown');
  const fsWarningReenterBtn = doc.getElementById('fs-warning-reenter-btn');
  const lockoutOverlay = doc.getElementById('lockout-overlay');
  const lockoutMessage = doc.getElementById('lockout-message');
  const unlockError = doc.getElementById('unlock-error');
  const unlockForm = doc.getElementById('unlock-form');
  const unlockSubmitBtn = doc.getElementById('unlock-submit-btn');
  const unlockPinInput = doc.getElementById('unlock-pin-input');
  const viewScoreConfirmOverlay = doc.getElementById('view-score-confirm-overlay');
  const viewScoreError = doc.getElementById('view-score-error');
  const scoreUrlInput = doc.getElementById('score-url-input');
  const viewScoreTeacherPinInput = doc.getElementById('view-score-teacher-pin');
  const confirmViewScoreBtn = doc.getElementById('confirm-view-score-btn');
  const cancelViewScoreBtn = doc.getElementById('cancel-view-score-btn');
  const finishExamBtn = doc.getElementById('finish-exam-btn');
  const finishExamModal = doc.getElementById('finish-exam-modal');
  const confirmFinishExamBtn = doc.getElementById('confirm-finish-exam-btn');
  const cancelFinishExamBtn = doc.getElementById('cancel-finish-exam-btn');
  const submittedView = doc.getElementById('submitted-view');
  const recordedView = doc.getElementById('recorded-view');
  const recordedHeading = doc.getElementById('recorded-heading');
  const recordedReexamBtn = doc.getElementById('recorded-reexam-btn');
  const submittedCandidateInfo = doc.getElementById('submitted-candidate-info');
  const scoreOnlyNotice = doc.getElementById('score-only-notice');
  const scoreIframe = doc.getElementById('score-iframe');
  const openScoreTabLink = doc.getElementById('open-score-tab-link');
  const headerLiveClock = doc.getElementById('header-live-clock');
  const activeCandidateBadge = doc.getElementById('active-candidate-badge');
  const examElapsedTimer = doc.getElementById('exam-elapsed-timer');

  function showOnlyView(viewToShow) {
    for (const view of [missingView, blockedView, startGate, examStage, submittedView, recordedView]) {
      if (view) {
        view.hidden = view !== viewToShow;
      }
    }
  }

  function showBlockedReasons(reasons) {
    if (blockedReasonsList) {
      blockedReasonsList.innerHTML = '';
      for (const reason of reasons) {
        const li = doc.createElement('li');
        li.textContent = BLOCKED_REASON_MESSAGES[reason] || reason;
        blockedReasonsList.appendChild(li);
      }
    }
    showOnlyView(blockedView);
  }

  let token = '';
  try {
    const pageHref = win?.location?.href || doc.location?.href || '';
    token = new URL(pageHref).searchParams.get('exam')?.trim() || '';
  } catch {
    token = '';
  }

  if (!token) {
    showOnlyView(missingView);
    return;
  }

  let controller;
  try {
    controller = createExamSessionController({ token });
  } catch {
    showBlockedReasons([
      'The exam link is malformed or incomplete. Request a fresh encrypted exam link from your teacher.',
    ]);
    return;
  }

  const nav = win?.navigator || (typeof navigator !== 'undefined' ? navigator : {});
  const envCheck = controller.checkEnvironment({
    userAgent: nav?.userAgent || '',
    webdriver: Boolean(nav?.webdriver),
    maxTouchPoints: typeof nav?.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0,
    platform: nav?.platform || '',
    screenExtended: Boolean(win?.screen?.isExtended),
  });

  function syncViewportLayout() {
    const innerWidth = Number(win?.innerWidth) || 0;
    const innerHeight = Number(win?.innerHeight) || 0;
    const isPlatformMobile = envCheck.deviceType === 'android' || envCheck.deviceType === 'ios';
    const isNarrowViewport = innerWidth > 0 && innerWidth <= 860;
    const isMobileLayout = isPlatformMobile || isNarrowViewport;

    let aspectMode = 'desktop';
    if (isMobileLayout) {
      aspectMode = innerWidth > innerHeight && innerHeight > 0 ? 'mobile-landscape' : 'mobile-portrait';
    }

    const topbarHeight =
      aspectMode === 'mobile-landscape' ? '48px' : aspectMode === 'mobile-portrait' ? '52px' : '48px';

    appRoot.setAttribute?.('data-device-type', envCheck.deviceType);
    appRoot.setAttribute?.('data-mobile', isMobileLayout ? 'true' : 'false');
    appRoot.setAttribute?.('data-aspect-mode', aspectMode);
    appRoot.classList?.toggle?.('is-mobile-device', isMobileLayout);
    appRoot.classList?.toggle?.('is-mobile-portrait', aspectMode === 'mobile-portrait');
    appRoot.classList?.toggle?.('is-mobile-landscape', aspectMode === 'mobile-landscape');

    try {
      appRoot.style?.setProperty?.('--exam-topbar-height', topbarHeight);
      doc.documentElement?.style?.setProperty?.('--exam-topbar-height', topbarHeight);
    } catch {
      // Ignore CSS custom property errors on mock DOM elements.
    }
  }

  syncViewportLayout();
  win?.addEventListener?.('resize', syncViewportLayout);
  win?.addEventListener?.('orientationchange', syncViewportLayout);

  if (!envCheck.allowed) {
    showBlockedReasons(envCheck.reasons);
    return;
  }

  const meta = controller.getMetadata();
  // A paper whose Google Form itself demands a sign-in cannot inherit the sign-in done in a
  // top-level tab: the form runs in a third-party iframe, and Google's sign-in page refuses to
  // load inside a frame. Only advertise the step when the examiner marked the paper that way,
  // and refuse to start where the sign-in provably cannot reach the form.
  const requiresSignIn = meta.requiresSignIn === true;
  let signInSupport = null;
  if (requiresSignIn) {
    signInSupport = evaluateGoogleSignInInFrame({
      userAgent: nav?.userAgent || '',
      maxTouchPoints: typeof nav?.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0,
      platform: nav?.platform || '',
      cookiesEnabled: nav?.cookieEnabled !== false,
    });
    if (signInBlock) {
      signInBlock.hidden = false;
    }
    if (!signInSupport.supported && signInBlockedNotice) {
      // Offering the link and box here would only invite a sign-in that cannot reach the form.
      if (googleSignInLink) {
        googleSignInLink.hidden = true;
      }
      if (signInCheckRow) {
        signInCheckRow.hidden = true;
      }
      signInBlockedNotice.hidden = false;
      signInBlockedNotice.textContent = '';
      for (const reason of signInSupport.reasons) {
        const line = doc.createElement('p');
        line.textContent = SIGN_IN_BLOCKED_REASON_MESSAGES[reason] || reason;
        signInBlockedNotice.appendChild(line);
      }
    }
  }
  if (policySummary) {
    const modeLabel = meta.lockMode === 'hard-lock' ? 'Hard Lock on Max Strikes' : 'Warn & Log Mode';
    const deviceLabel = meta.devicePolicy === 'phones-only' ? 'Phones Only' : 'All Devices';
    policySummary.textContent = `Policy: ${meta.maxStrikes} max strikes • ${modeLabel} • ${deviceLabel} • Camera & Mic Required`;
  }
  showOnlyView(startGate);

  // Single reused hardware instances for the entire session (prevents mobile Chrome AudioContext crash)
  let sharedAudioContext = null;
  let sharedAnalyser = null;
  let sharedAudioSource = null;
  let sharedTimeDomainBuffer = null;
  let audioRmsSum = 0;
  let audioRmsCount = 0;
  let wakeLockSentinel = null;
  let isReacquiringMedia = false;
  let sharedOffscreenCanvas = null;
  let sharedOffscreenCtx = null;

  let activeStream = null;
  let activeAiCanaryText = '';
  let activeWatermarkTiles = [];
  let isExamActive = false;
  let isHealingStealthLayers = false;
  let toastTimerId = null;
  let broadcastChannel = null;
  let examStartedAtMs = null;
  let activeCandidateDisplay = '';
  let activeTitleDisplay = '';
  const tabInstanceId = generateSessionId();
  // Everything the running exam switched on, so that closing it can switch it all off.
  let examCleanups = [];
  // Bumped when an exam closes, so late camera or wake lock grants are handed straight back.
  let examRun = 0;
  let formLoadCount = 0;
  let quickCheckTimers = [];

  function cancelQuickChecks() {
    for (const id of quickCheckTimers.splice(0)) {
      if (typeof win?.clearTimeout === 'function') {
        win.clearTimeout(id);
      } else {
        clearTimeout(id);
      }
    }
  }

  function scheduleExamInterval(fn, ms) {
    const id = scheduleInterval(fn, ms);
    examCleanups.push(() =>
      typeof win?.clearInterval === 'function' ? win.clearInterval(id) : clearInterval(id)
    );
  }

  function listenDuringExam(target, type, fn) {
    target?.addEventListener?.(type, fn);
    examCleanups.push(() => target?.removeEventListener?.(type, fn));
  }

  function isValidGoogleScoreUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
      return false;
    }
    try {
      const parsed = new URL(rawUrl.trim());
      return (
        parsed.protocol === 'https:' &&
        parsed.hostname === 'docs.google.com' &&
        /\/forms\/.*\/viewscore\/?$/i.test(parsed.pathname)
      );
    } catch {
      return false;
    }
  }

  function stopAllProctoringAndDisposeForm() {
    isExamActive = false;
    examRun += 1;
    for (const cleanup of examCleanups.splice(0)) {
      try {
        cleanup();
      } catch {
        // One failed cleanup must not leave the others running.
      }
    }
    cancelQuickChecks();
    try {
      sharedAudioSource?.disconnect?.();
      // Suspended rather than closed: the next exam in this tab reuses it.
      sharedAudioContext?.suspend?.()?.catch?.(() => {});
    } catch {
      // Ignore audio shutdown errors.
    }
    sharedAudioSource = null;
    audioRmsSum = 0;
    audioRmsCount = 0;
    try {
      win?.speechSynthesis?.cancel?.();
    } catch {
      // Ignore speechSynthesis failures on unsupported devices.
    }
    if (toastTimerId) {
      clearTimeout(toastTimerId);
      toastTimerId = null;
    }
    if (activeStream) {
      stopMediaStream(activeStream);
      activeStream = null;
    }
    if (hudVideo) {
      try {
        hudVideo.srcObject = null;
      } catch {
        // Ignore preview detach errors.
      }
    }
    try {
      broadcastChannel?.close?.();
    } catch {
      // Ignore BroadcastChannel close errors.
    }
    broadcastChannel = null;
    try {
      wakeLockSentinel?.release?.()?.catch?.(() => {});
    } catch {
      // Ignore WakeLock release errors.
    }
    wakeLockSentinel = null;
    if (fullscreenWarningOverlay) {
      fullscreenWarningOverlay.hidden = true;
    }
    if (lockoutOverlay) {
      lockoutOverlay.hidden = true;
    }
    if (malpracticeToast) {
      malpracticeToast.hidden = true;
    }
    if (viewScoreConfirmOverlay) {
      viewScoreConfirmOverlay.hidden = true;
    }
    if (examIframe) {
      examIframe.src = 'about:blank';
      examIframe.hidden = true;
      examIframe.style.visibility = 'hidden';
      examIframe.style.pointerEvents = 'none';
    }
    try {
      if (isCurrentlyFullscreen()) {
        doc.exitFullscreen?.()?.catch?.(() => {});
      }
    } catch {
      // Ignore exitFullscreen errors.
    }
  }

  function enterSubmittedScoreView(scoreUrl = '') {
    controller.selectViewScore();
    stopAllProctoringAndDisposeForm();
    if (submittedCandidateInfo) {
      const parts = [activeTitleDisplay, activeCandidateDisplay].filter(Boolean);
      submittedCandidateInfo.textContent = parts.join(' • ');
    }
    const cleanScoreUrl = typeof scoreUrl === 'string' ? scoreUrl.trim() : '';
    if (cleanScoreUrl && isValidGoogleScoreUrl(cleanScoreUrl)) {
      if (scoreIframe) {
        scoreIframe.src = cleanScoreUrl;
        scoreIframe.hidden = false;
      }
      if (openScoreTabLink) {
        openScoreTabLink.href = cleanScoreUrl;
        openScoreTabLink.hidden = false;
      }
      if (scoreOnlyNotice) {
        scoreOnlyNotice.hidden = true;
      }
    } else {
      if (scoreIframe) {
        scoreIframe.src = 'about:blank';
        scoreIframe.hidden = true;
      }
      if (openScoreTabLink) {
        openScoreTabLink.hidden = true;
      }
      if (scoreOnlyNotice) {
        scoreOnlyNotice.hidden = false;
      }
    }
    showOnlyView(submittedView);
  }

  /** The form was submitted: close the exam and show only the confirmation. */
  function enterRecordedView() {
    controller.markSubmitted();
    stopAllProctoringAndDisposeForm();
    if (finishExamModal) {
      finishExamModal.hidden = true;
    }
    if (viewScoreTeacherPinInput) {
      viewScoreTeacherPinInput.value = '';
    }
    try {
      if (doc.fullscreenElement && typeof doc.exitFullscreen === 'function') {
        doc.exitFullscreen().catch?.(() => {});
      }
    } catch {
      // Ignore fullscreen exit errors.
    }
    showOnlyView(recordedView);
    recordedHeading?.focus?.();
    try {
      win?.close?.();
    } catch {
      // Ignore browser blocks on closing windows not opened by script.
    }
  }

  const scheduleInterval = (fn, ms) =>
    typeof win?.setInterval === 'function' ? win.setInterval(fn, ms) : setInterval(fn, ms);

  const scheduleTimeout = (fn, ms) =>
    typeof win?.setTimeout === 'function' ? win.setTimeout(fn, ms) : setTimeout(fn, ms);

  async function closeIfSubmitted() {
    if (isExamActive && (await controller.checkSubmission()) && isExamActive) {
      enterRecordedView();
    }
  }

  // The first load is the form opening. A later one means it moved on, perhaps by being submitted.
  examIframe?.addEventListener?.('load', () => {
    if (!isExamActive) {
      return;
    }
    formLoadCount += 1;
    if (formLoadCount < 2) {
      return;
    }
    cancelQuickChecks();
    quickCheckTimers = FORM_CHANGE_CHECK_DELAYS_MS.map((ms) =>
      scheduleTimeout(() => void closeIfSubmitted(), ms)
    );
  });

  reenterFullscreenBtn?.addEventListener?.('click', () => requestFullscreenSafe());

  // A Google sign-in that starts inside the embedded form cannot be detected (the frame is
  // cross-origin), so the candidate opens the pause explicitly. Every pause is time-boxed,
  // capped per session, and logged as one GOOGLE_SIGNIN webhook row.
  const GOOGLE_SIGNIN_URL =
    'https://accounts.google.com/ServiceLogin?continue=https://docs.google.com/';
  let signInGraceTimerId = null;
  let signInWindow = null;

  const closeSignInWindow = () => {
    try {
      if (signInWindow && !signInWindow.closed && typeof signInWindow.close === 'function') {
        signInWindow.close();
      }
    } catch {
      // Ignore cross-origin or blocked window.close() errors.
    }
    signInWindow = null;
  };

  const clearSignInGraceTimer = () => {
    if (signInGraceTimerId === null) {
      return;
    }
    if (typeof win?.clearInterval === 'function') {
      win.clearInterval(signInGraceTimerId);
    } else {
      clearInterval(signInGraceTimerId);
    }
    signInGraceTimerId = null;
  };

  function renderSignInGrace() {
    const grace = controller.getSignInGrace();
    if (!grace.active) {
      clearSignInGraceTimer();
      closeSignInWindow();
      if (signInGraceBanner) {
        signInGraceBanner.hidden = true;
      }
      return;
    }
    showSignInGraceBanner(
      `Google sign-in pause: ${grace.remainingSec}s left. Nothing is counted as malpractice until it ends.`
    );
  }

  const startSignInGraceTicker = () => {
    clearSignInGraceTimer();
    renderSignInGrace();
    signInGraceTimerId = scheduleInterval(() => {
      if (!isExamActive) {
        clearSignInGraceTimer();
        closeSignInWindow();
        return;
      }
      renderSignInGrace();
    }, 1000);
    examCleanups.push(clearSignInGraceTimer);
    examCleanups.push(closeSignInWindow);
  };

  signInExamBtn?.addEventListener?.('click', async () => {
    if (!isExamActive) {
      return;
    }
    if (!isAllowedAuthOrigin(GOOGLE_SIGNIN_URL)) {
      return;
    }
    const grace = await controller.beginAuthFlow({ url: GOOGLE_SIGNIN_URL, mode: 'popup' });
    if (!grace.granted) {
      if (malpracticeToast) {
        malpracticeToast.textContent =
          'No Google sign-in pause left in this session. Ask your invigilator for the Teacher Unlock Key.';
        malpracticeToast.hidden = false;
        if (toastTimerId) {
          clearTimeout(toastTimerId);
        }
        toastTimerId = setTimeout(() => {
          if (malpracticeToast) {
            malpracticeToast.hidden = true;
          }
        }, TOAST_AUTO_HIDE_MS);
      }
      return;
    }
    closeSignInWindow();
    try {
      signInWindow =
        win?.open?.(GOOGLE_SIGNIN_URL, 'google_signin', 'width=520,height=640') || null;
    } catch {
      // A blocked pop-up still leaves the pause running, so the detour is never punished.
      signInWindow = null;
    }
    startSignInGraceTicker();
  });

  signInGraceBackBtn?.addEventListener?.('click', () => {
    closeSignInWindow();
    controller.completeAuthFlow();
    renderSignInGrace();
    requestFullscreenSafe();
  });  fsWarningReenterBtn?.addEventListener?.('click', () => requestFullscreenSafe());

  finishExamBtn?.addEventListener?.('click', () => {
    if (!isExamActive || !finishExamModal) {
      return;
    }
    finishExamModal.hidden = false;
  });

  cancelFinishExamBtn?.addEventListener?.('click', () => {
    if (finishExamModal) {
      finishExamModal.hidden = true;
    }
  });

  confirmFinishExamBtn?.addEventListener?.('click', () => {
    if (!isExamActive) {
      return;
    }
    enterRecordedView();
  });

  function formatLocalClock() {
    try {
      const now = new Date();
      const hh = String(now.getHours()).padStart(2, '0');
      const mm = String(now.getMinutes()).padStart(2, '0');
      const ss = String(now.getSeconds()).padStart(2, '0');
      return `${hh}:${mm}:${ss}`;
    } catch {
      return '';
    }
  }

  function formatElapsedHms(elapsedMs) {
    const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000));
    const hrs = String(Math.floor(totalSeconds / 3600)).padStart(2, '0');
    const mins = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
    const secs = String(totalSeconds % 60).padStart(2, '0');
    return `${hrs}:${mins}:${secs}`;
  }

  if (headerLiveClock) {
    const updateHeaderClock = () => {
      try {
        headerLiveClock.textContent = formatLocalClock();
      } catch {
        // Ignore DOM update errors.
      }
    };
    updateHeaderClock();
    scheduleInterval(updateHeaderClock, 1000);
  }

  function extractStreamTracks(stream) {
    const videoTrack = stream?.getVideoTracks?.()?.[0];
    const audioTrack = stream?.getAudioTracks?.()?.[0];
    return {
      videoLabel: videoTrack?.label || '',
      videoReadyState: videoTrack?.readyState || 'ended',
      videoMuted: Boolean(videoTrack?.muted),
      audioLabel: audioTrack?.label || '',
      audioReadyState: audioTrack?.readyState || 'ended',
      audioMuted: Boolean(audioTrack?.muted),
    };
  }

  function waitForVideoReady(videoEl, timeoutMs = 600) {
    if (!videoEl || typeof videoEl.readyState !== 'number' || videoEl.readyState >= 2) {
      return Promise.resolve();
    }
    if (typeof videoEl.addEventListener !== 'function') {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let settled = false;
      let timerId = null;
      const done = () => {
        if (settled) {
          return;
        }
        settled = true;
        if (timerId !== null) {
          clearTimeout(timerId);
        }
        try {
          videoEl.removeEventListener?.('loadeddata', done);
        } catch {
          // Ignore cleanup errors in DOM mocks.
        }
        resolve();
      };
      try {
        videoEl.addEventListener('loadeddata', done, { once: true });
      } catch {
        done();
        return;
      }
      timerId = setTimeout(done, timeoutMs);
    });
  }

  function getOffscreenCanvas(width, height) {
    try {
      if (!sharedOffscreenCanvas) {
        sharedOffscreenCanvas = doc.createElement('canvas');
      }
      if (sharedOffscreenCanvas.width !== width) {
        sharedOffscreenCanvas.width = width;
      }
      if (sharedOffscreenCanvas.height !== height) {
        sharedOffscreenCanvas.height = height;
      }
      if (!sharedOffscreenCtx) {
        sharedOffscreenCtx = sharedOffscreenCanvas.getContext('2d', { willReadFrequently: true });
      }
      if (!sharedOffscreenCtx) {
        return null;
      }
      return { canvas: sharedOffscreenCanvas, ctx: sharedOffscreenCtx };
    } catch {
      return null;
    }
  }

  function ensureAudioContext() {
    try {
      if (!sharedAudioContext) {
        const AudioCtx = win?.AudioContext || win?.webkitAudioContext;
        if (!AudioCtx) {
          return null;
        }
        sharedAudioContext = new AudioCtx();
      }
      if (sharedAudioContext.state === 'suspended') {
        sharedAudioContext.resume?.().catch?.(() => {});
      }
      return sharedAudioContext;
    } catch {
      return null;
    }
  }

  function attachAudioAnalyser(stream) {
    try {
      const ctx = ensureAudioContext();
      if (!ctx || !stream) {
        return;
      }
      if (!sharedAnalyser) {
        sharedAnalyser = ctx.createAnalyser();
        // ~43ms windows at 48kHz (256 samples was only ~5ms per reading).
        sharedAnalyser.fftSize = AUDIO_FFT_SIZE;
        sharedTimeDomainBuffer = new Float32Array(sharedAnalyser.fftSize);
      }
      if (sharedAudioSource) {
        try {
          sharedAudioSource.disconnect?.();
        } catch {
          // Ignore disconnect failures on replaced streams.
        }
      }
      sharedAudioSource = ctx.createMediaStreamSource(stream);
      sharedAudioSource.connect(sharedAnalyser);
    } catch {
      sharedAnalyser = null;
    }
  }

  function sampleAudioTimeDomain() {
    try {
      if (!sharedAnalyser || !sharedTimeDomainBuffer) {
        return null;
      }
      if (typeof sharedAnalyser.getFloatTimeDomainData === 'function') {
        sharedAnalyser.getFloatTimeDomainData(sharedTimeDomainBuffer);
        return sharedTimeDomainBuffer;
      }
      if (typeof sharedAnalyser.getByteTimeDomainData === 'function') {
        const bytes = new Uint8Array(sharedAnalyser.fftSize);
        sharedAnalyser.getByteTimeDomainData(bytes);
        for (let i = 0; i < bytes.length; i += 1) {
          sharedTimeDomainBuffer[i] = (bytes[i] - 128) / 128;
        }
        return sharedTimeDomainBuffer;
      }
    } catch {
      // Ignore analyser read errors on restricted mobile hardware.
    }
    return null;
  }

  /**
   * Fold one analyser window into the running average used for the next media sample,
   * so speech detection reflects ~2s of audio rather than a single instant.
   */
  function collectAudioLevel() {
    const samples = sampleAudioTimeDomain();
    if (!samples) {
      return;
    }
    const { rms } = analyzeAudioSamples(samples);
    if (Number.isFinite(rms)) {
      audioRmsSum += rms;
      audioRmsCount += 1;
    }
  }

  function takeAveragedAudioRms() {
    collectAudioLevel();
    if (audioRmsCount === 0) {
      return undefined;
    }
    const mean = audioRmsSum / audioRmsCount;
    audioRmsSum = 0;
    audioRmsCount = 0;
    return mean;
  }

  function sampleVideoRgbaPixels() {
    try {
      if (!hudVideo || (hudVideo.readyState !== undefined && hudVideo.readyState < 2)) {
        return null;
      }
      const offscreen = getOffscreenCanvas(32, 24);
      if (!offscreen) {
        return null;
      }
      offscreen.ctx.drawImage(hudVideo, 0, 0, 32, 24);
      return offscreen.ctx.getImageData(0, 0, 32, 24).data;
    } catch {
      return null;
    }
  }

  function captureSnapshotBase64() {
    try {
      if (!hudVideo || (hudVideo.readyState !== undefined && hudVideo.readyState < 2)) {
        return null;
      }
      const offscreen = getOffscreenCanvas(160, 120);
      if (!offscreen) {
        return null;
      }
      offscreen.ctx.drawImage(hudVideo, 0, 0, 160, 120);
      return offscreen.canvas.toDataURL('image/jpeg', 0.45);
    } catch {
      return null;
    }
  }

  function playWarningBeep() {
    try {
      const ctx = ensureAudioContext();
      if (!ctx) {
        return;
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(760, ctx.currentTime);
      gain.gain.setValueAtTime(0.14, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.24);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.25);
    } catch {
      // Ignore Web Audio failures in muted/unsupported browsers.
    }
  }

  function speakMalpracticeWarning() {
    try {
      if (!win?.speechSynthesis || typeof win?.SpeechSynthesisUtterance !== 'function') {
        return;
      }
      win.speechSynthesis.cancel?.();
      const utterance = new win.SpeechSynthesisUtterance(
        'Warning: Malpractice detected. Examiner notified.'
      );
      utterance.rate = 1.05;
      win.speechSynthesis.speak(utterance);
    } catch {
      // Ignore speechSynthesis failures on unsupported devices.
    }
  }

  /**
   * Request element fullscreen. Must be called synchronously inside a user gesture;
   * the returned promise settles (never rejects) once the browser has decided.
   * @returns {Promise<void>}
   */
  function requestFullscreenSafe() {
    try {
      if (!envCheck.supportsFullscreen) {
        return Promise.resolve();
      }
      const req = doc.documentElement?.requestFullscreen?.();
      if (req && typeof req.then === 'function') {
        return req.then(
          () => {},
          () => {}
        );
      }
    } catch {
      // Ignore fullscreen rejections gracefully.
    }
    return Promise.resolve();
  }

  function requestWakeLockSafe() {
    try {
      if (wakeLockSentinel && wakeLockSentinel.released === false) {
        return;
      }
      const run = examRun;
      const req = nav?.wakeLock?.request?.('screen');
      if (req && typeof req.then === 'function') {
        req.then(
          (sentinel) => {
            if (run !== examRun) {
              sentinel?.release?.()?.catch?.(() => {});
              return;
            }
            wakeLockSentinel = sentinel || null;
          },
          () => {}
        );
      }
    } catch {
      // WakeLock is optional; ignore unsupported platforms.
    }
  }

  /**
   * Re-open the camera/mic when a track has ended (webcam unplugged, permission revoked,
   * camera taken by another app). Without this a teacher unlock is undone within seconds.
   */
  async function reacquireMedia() {
    if (isReacquiringMedia || !nav?.mediaDevices?.getUserMedia) {
      return false;
    }
    isReacquiringMedia = true;
    const run = examRun;
    try {
      const fresh = await nav.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 320 }, height: { ideal: 240 } },
        audio: true,
      });
      if (run !== examRun) {
        stopMediaStream(fresh);
        return false;
      }
      const previous = activeStream;
      activeStream = fresh;
      if (hudVideo) {
        try {
          hudVideo.srcObject = fresh;
          hudVideo.play?.().catch?.(() => {});
        } catch {
          // Ignore preview attach errors.
        }
      }
      attachAudioAnalyser(fresh);
      if (previous && previous !== fresh) {
        stopMediaStream(previous);
      }
      return true;
    } catch {
      return false;
    } finally {
      isReacquiringMedia = false;
    }
  }

  function hasEndedTrack(tracks) {
    return Boolean(
      tracks && (tracks.videoReadyState === 'ended' || tracks.audioReadyState === 'ended')
    );
  }

  function isCurrentlyFullscreen() {
    return Boolean(doc.fullscreenElement || doc.webkitFullscreenElement);
  }

  function readWindowSize() {
    return {
      screenWidth: win?.screen?.width || win?.innerWidth || 0,
      screenHeight: win?.screen?.height || win?.innerHeight || 0,
      innerWidth: win?.innerWidth || 0,
      innerHeight: win?.innerHeight || 0,
    };
  }

  function updateHudState(state, cameraOkFlag, rms) {
    if (strikePill && state) {
      strikePill.textContent = `Strikes: ${state.strikes} / ${state.maxStrikes}`;
      strikePill.classList?.toggle?.('strike-pill-danger', state.strikes > 0 || state.locked);
    }
    if (cameraOkFlag !== undefined) {
      if (cameraStatusDot) {
        cameraStatusDot.classList?.toggle?.('status-dot-ok', cameraOkFlag);
        cameraStatusDot.classList?.toggle?.('status-dot-bad', !cameraOkFlag);
      }
      if (cameraStatusText) {
        cameraStatusText.textContent = cameraOkFlag ? 'Cam Live' : 'Cam Blocked';
      }
    }
    if (rms !== undefined && micMeterFill) {
      const pct = Math.min(100, Math.round(rms * 400));
      micMeterFill.style.width = `${pct}%`;
    }
    if (reenterFullscreenBtn) {
      reenterFullscreenBtn.hidden = !envCheck.supportsFullscreen || isCurrentlyFullscreen();
    }
  }

  function applyLockoutUI(locked, alertText = '') {
    if (examIframe) {
      // Hide ONLY via CSS so Google Form inputs remain 100% intact across Teacher Unlock.
      examIframe.classList?.toggle?.('exam-iframe-locked', locked);
      examIframe.style.visibility = locked ? 'hidden' : 'visible';
      examIframe.style.pointerEvents = locked ? 'none' : 'auto';
    }
    if (lockoutMessage && alertText) {
      lockoutMessage.textContent = alertText;
    }
    if (lockoutOverlay) {
      lockoutOverlay.hidden = !locked;
    }
    if (!locked && unlockError) {
      unlockError.hidden = true;
      unlockError.textContent = '';
    }
  }

  function showSignInGraceBanner(message) {
    if (!signInGraceBanner) {
      return;
    }
    if (signInGraceText && message) {
      signInGraceText.textContent = message;
    }
    signInGraceBanner.hidden = false;
  }

  function showMalpracticeAlert(alertMessage, state) {
    if (!alertMessage) {
      return;
    }
    playWarningBeep();
    speakMalpracticeWarning();
    updateHudState(state);

    if (malpracticeToast) {
      malpracticeToast.textContent = alertMessage;
      malpracticeToast.hidden = false;
      if (toastTimerId) {
        clearTimeout(toastTimerId);
      }
      toastTimerId = setTimeout(() => {
        if (malpracticeToast) {
          malpracticeToast.hidden = true;
        }
      }, TOAST_AUTO_HIDE_MS);
    }

    if (state?.locked) {
      applyLockoutUI(true, alertMessage);
    }
  }

  function populateStealthWatermark(tiles) {
    if (!stealthWatermarkLayer) {
      return;
    }
    isHealingStealthLayers = true;
    try {
      stealthWatermarkLayer.innerHTML = '';
      for (const label of tiles) {
        const tile = doc.createElement('span');
        tile.hidden = false;
        tile.className = 'stealth-tile';
        tile.textContent = label;
        stealthWatermarkLayer.appendChild(tile);
      }
    } finally {
      queueMicrotask(() => {
        isHealingStealthLayers = false;
      });
    }
  }

  function populateAiCanary(canaryText) {
    if (!aiCanaryLayer) {
      return;
    }
    isHealingStealthLayers = true;
    try {
      aiCanaryLayer.innerHTML = '';
      for (let i = 0; i < 10; i += 1) {
        const line = doc.createElement('span');
        line.hidden = false;
        line.className = 'ai-canary-tile';
        line.textContent = canaryText;
        aiCanaryLayer.appendChild(line);
      }
    } finally {
      queueMicrotask(() => {
        isHealingStealthLayers = false;
      });
    }
  }

  function isChildTampered(child) {
    if (!child) {
      return true;
    }
    if (child.hidden === true) {
      return true;
    }
    if (typeof child.hasAttribute === 'function') {
      if (child.hasAttribute('style') || child.hasAttribute('hidden')) {
        return true;
      }
    }
    const styleAttr = child.getAttribute?.('style');
    if (typeof styleAttr === 'string' && styleAttr.length > 0) {
      return true;
    }
    const hiddenAttr = child.getAttribute?.('hidden');
    if (hiddenAttr !== null && hiddenAttr !== undefined) {
      return true;
    }
    if (typeof child.style?.cssText === 'string' && child.style.cssText.length > 0) {
      return true;
    }
    return false;
  }

  function ensureStealthLayerIntegrity() {
    if (!examStage || isHealingStealthLayers) {
      return false;
    }

    let tampered = false;
    isHealingStealthLayers = true;
    try {
      const specs = [
        {
          id: 'stealth-watermark-layer',
          className: 'stealth-watermark-layer',
          ref: stealthWatermarkLayer,
          setRef: (el) => {
            stealthWatermarkLayer = el;
          },
          needsContent: (el) =>
            activeWatermarkTiles.length > 0 &&
            (el.children.length !== 24 || Array.from(el.children).some(isChildTampered)),
          restoreContent: () => populateStealthWatermark(activeWatermarkTiles),
        },
        {
          id: 'ai-canary-layer',
          className: 'ai-canary-layer',
          ref: aiCanaryLayer,
          setRef: (el) => {
            aiCanaryLayer = el;
          },
          needsContent: (el) =>
            activeAiCanaryText.length > 0 &&
            (el.children.length !== 10 || Array.from(el.children).some(isChildTampered)),
          restoreContent: () => populateAiCanary(activeAiCanaryText),
        },
        {
          id: 'moire-shield-layer',
          className: 'moire-shield-layer',
          ref: moireShieldLayer,
          setRef: (el) => {
            moireShieldLayer = el;
          },
          needsContent: () => false,
          restoreContent: () => {},
        },
      ];

      for (const spec of specs) {
        let el = doc.getElementById(spec.id) || spec.ref;
        if (!el || !el.parentNode) {
          tampered = true;
          el = doc.createElement('div');
          el.id = spec.id;
          el.className = spec.className;
          el.setAttribute?.('aria-hidden', 'true');
          examStage.appendChild(el);
          spec.setRef(el);
          spec.restoreContent();
        } else {
          if (el.hidden || el.getAttribute?.('style') || el.className !== spec.className) {
            tampered = true;
            el.hidden = false;
            el.className = spec.className;
            el.removeAttribute?.('style');
          }
          if (spec.needsContent(el)) {
            tampered = true;
            spec.restoreContent();
          }
        }
      }
    } finally {
      queueMicrotask(() => {
        isHealingStealthLayers = false;
      });
    }

    return tampered;
  }

  async function handleExternalViolation(reason) {
    if (!isExamActive) {
      return;
    }
    const res = await controller.recordExternalViolation(reason, Date.now(), captureSnapshotBase64);
    if (!isExamActive) {
      return;
    }
    updateHudState(res);
    if (res.counted && res.alertMessage) {
      showMalpracticeAlert(res.alertMessage, res);
    } else if (res.locked) {
      applyLockoutUI(true, controller.formatCurrentAlert(reason, res));
    }
  }

  function startDuplicateTabChannel(sessionId) {
    try {
      const BC = win?.BroadcastChannel;
      if (typeof BC !== 'function') {
        return;
      }
      broadcastChannel = new BC('exam_proctor_active');
      broadcastChannel.addEventListener?.('message', (event) => {
        const data = event?.data;
        if (!data?.tabId || data.tabId === tabInstanceId) {
          return;
        }
        if (data.type === 'PROCTOR_ACTIVE') {
          void handleExternalViolation('DUPLICATE_TAB_DETECTED');
          try {
            broadcastChannel.postMessage({
              type: 'PROCTOR_ACK',
              tabId: tabInstanceId,
              sessionId,
            });
          } catch {
            // Ignore postMessage failures if channel was closed.
          }
        } else if (data.type === 'PROCTOR_ACK') {
          void handleExternalViolation('DUPLICATE_TAB_DETECTED');
        }
      });
      broadcastChannel.postMessage({
        type: 'PROCTOR_ACTIVE',
        tabId: tabInstanceId,
        sessionId,
      });
    } catch {
      // BroadcastChannel may be unavailable in older browsers/restricted modes.
    }
  }

  function startRuntimeMonitors(sessionId) {
    formLoadCount = 0;
    startDuplicateTabChannel(sessionId);
    requestWakeLockSafe();

    let wasFullscreenWarning = false;
    const applyFullscreenWarningUI = (active, remainingSec = 20, isLocked = false) => {
      if (isLocked) {
        if (fullscreenWarningOverlay) {
          fullscreenWarningOverlay.hidden = true;
        }
        wasFullscreenWarning = false;
        return;
      }
      if (active) {
        if (examIframe) {
          examIframe.classList?.add('exam-iframe-locked');
        }
        if (fullscreenWarningOverlay) {
          fullscreenWarningOverlay.hidden = false;
        }
        if (fsWarningCountdown) {
          fsWarningCountdown.textContent = `${remainingSec}s`;
        }
        if (!wasFullscreenWarning) {
          wasFullscreenWarning = true;
          playWarningBeep();
          speakMalpracticeWarning();
        }
      } else {
        if (fullscreenWarningOverlay) {
          fullscreenWarningOverlay.hidden = true;
        }
        if (examIframe && !isLocked) {
          examIframe.classList?.remove('exam-iframe-locked');
        }
        wasFullscreenWarning = false;
      }
    };

    let blurCheckTimerId = null;
    let iframeBlurSinceMs = null;
    examCleanups.push(() => clearTimeout(blurCheckTimerId));

    const runRuntimeCheck = async () => {
      if (!isExamActive) {
        return;
      }
      const nowMs = Date.now();
      const isFullscreen = isCurrentlyFullscreen();
      const visibilityState = doc.visibilityState || 'visible';
      const rawHasFocus = typeof doc.hasFocus === 'function' ? doc.hasFocus() : true;
      const isFocusedInExamIframe =
        Boolean(examIframe) &&
        doc.activeElement === examIframe &&
        visibilityState === 'visible';

      let effectiveHasFocus = rawHasFocus;
      if (!rawHasFocus && isFocusedInExamIframe) {
        if (envCheck.deviceType !== 'desktop') {
          // Mobile browsers (especially iOS Safari / Android WebViews) often report
          // document.hasFocus() === false while focus is inside a cross-origin iframe.
          // App-switching on mobile is caught by visibilityState !== 'visible'.
          effectiveHasFocus = true;
        } else if (isFullscreen) {
          // Clicking inside the cross-origin exam iframe or opening a native <select>
          // inside it can briefly drop document.hasFocus() to false on desktop.
          // Wait briefly before treating it as WINDOW_BLUR; real Alt-Tab stays blurred.
          if (iframeBlurSinceMs === null) {
            iframeBlurSinceMs = nowMs;
          }
          if (nowMs - iframeBlurSinceMs < 500) {
            effectiveHasFocus = true;
          }
        }
      } else {
        iframeBlurSinceMs = null;
      }

      const snapshot = {
        isFullscreen,
        hasFocus: effectiveHasFocus,
        visibilityState,
        ...readWindowSize(),
        screenExtended: Boolean(win?.screen?.isExtended),
      };
      const tickRes = await controller.evaluateTick(snapshot, Date.now(), captureSnapshotBase64);
      if (!isExamActive) {
        return;
      }
      updateHudState(tickRes);
      if (tickRes.locked) {
        applyFullscreenWarningUI(false, 0, true);
        if (tickRes.counted && tickRes.alertMessage) {
          showMalpracticeAlert(tickRes.alertMessage, tickRes);
        } else {
          applyLockoutUI(true);
        }
        return;
      }
      applyFullscreenWarningUI(
        Boolean(tickRes.fullscreenWarning),
        tickRes.fullscreenRemainingSec || 20,
        false
      );
      if (tickRes.counted && tickRes.alertMessage) {
        showMalpracticeAlert(tickRes.alertMessage, tickRes);
      }
    };

    scheduleExamInterval(() => void runRuntimeCheck(), RUNTIME_POLL_INTERVAL_MS);

    if (examElapsedTimer) {
      scheduleExamInterval(() => {
        if (!isExamActive || examStartedAtMs === null) {
          return;
        }
        try {
          examElapsedTimer.textContent = formatElapsedHms(Date.now() - examStartedAtMs);
        } catch {
          // Ignore DOM update errors.
        }
      }, 1000);
    }

    scheduleExamInterval(() => {
      if (isExamActive) {
        collectAudioLevel();
      }
    }, AUDIO_COLLECT_INTERVAL_MS);

    scheduleExamInterval(async () => {
      if (!isExamActive) {
        return;
      }
      const tracks = activeStream ? extractStreamTracks(activeStream) : undefined;
      if (hasEndedTrack(tracks)) {
        void reacquireMedia();
      }
      const rgbaPixels = sampleVideoRgbaPixels();
      const audioRms = takeAveragedAudioRms();
      if (!tracks && !rgbaPixels && audioRms === undefined) {
        return;
      }
      const mediaRes = await controller.evaluateMediaSample(
        {
          rgbaPixels,
          audioRms,
          tracks,
        },
        Date.now(),
        captureSnapshotBase64
      );
      if (!isExamActive) {
        return;
      }
      updateHudState(mediaRes, mediaRes.cameraOk, mediaRes.rms);
      if (mediaRes.counted && mediaRes.alertMessage) {
        showMalpracticeAlert(mediaRes.alertMessage, mediaRes);
      }
    }, MEDIA_SAMPLE_INTERVAL_MS);

    scheduleExamInterval(() => {
      if (!isExamActive) {
        return;
      }
      const refreshed = controller.getRefreshWatermark(new Date().toISOString());
      activeWatermarkTiles = refreshed.watermarkTiles;
      populateStealthWatermark(activeWatermarkTiles);
    }, WATERMARK_REFRESH_INTERVAL_MS);

    scheduleExamInterval(() => {
      if (!isExamActive) {
        return;
      }
      void controller.sendHeartbeat(new Date().toISOString());
    }, HEARTBEAT_INTERVAL_MS);

    scheduleExamInterval(() => void closeIfSubmitted(), SUBMISSION_POLL_INTERVAL_MS);

    listenDuringExam(doc, 'visibilitychange', () => {
      if (controller.getAuthState().isAuthenticating) {
        return;
      }
      // Browsers release the screen wake lock whenever the page is hidden; take it back.
      if (isExamActive && (doc.visibilityState || 'visible') === 'visible') {
        requestWakeLockSafe();
      }
      void runRuntimeCheck();
    });
    listenDuringExam(doc, 'fullscreenchange', () => {
      if (controller.getAuthState().isAuthenticating) {
        return;
      }
      void runRuntimeCheck();
    });
    listenDuringExam(win, 'blur', () => {
      if (controller.getAuthState().isAuthenticating) {
        if (blurCheckTimerId) {
          clearTimeout(blurCheckTimerId);
          blurCheckTimerId = null;
        }
        return;
      }
      if (blurCheckTimerId) {
        clearTimeout(blurCheckTimerId);
      }
      blurCheckTimerId = setTimeout(() => {
        blurCheckTimerId = null;
        if (controller.getAuthState().isAuthenticating) {
          return;
        }
        void runRuntimeCheck();
      }, 250);
    });
    listenDuringExam(win, 'focus', () => {
      if (blurCheckTimerId) {
        clearTimeout(blurCheckTimerId);
        blurCheckTimerId = null;
      }
      iframeBlurSinceMs = null;
    });
    listenDuringExam(win, 'resize', () => {
      if (controller.getAuthState().isAuthenticating) {
        return;
      }
      void runRuntimeCheck();
    });

    // Deterrent: block context menu, clipboard copy/cut/paste, DevTools & PrintScreen/Ctrl+P
    for (const evtName of ['contextmenu', 'copy', 'cut', 'paste']) {
      listenDuringExam(doc, evtName, (event) => {
        event.preventDefault?.();
        if (evtName === 'copy' || evtName === 'cut') {
          try {
            nav?.clipboard
              ?.writeText?.('Academic integrity monitored — copying exam content is prohibited.')
              ?.catch?.(() => {});
          } catch {
            // Clipboard access may be denied without gesture.
          }
        }
      });
    }

    const handleKeyEvent = (event) => {
      const key = typeof event.key === 'string' ? event.key : '';
      const lowerKey = key.toLowerCase();
      const hasMod = Boolean(event.ctrlKey || event.metaKey);

      if (key === 'PrintScreen' || (hasMod && lowerKey === 'p')) {
        event.preventDefault?.();
        void handleExternalViolation('SCREENSHOT_OR_PRINT_ATTEMPT');
        return;
      }

      const isDevToolsShortcut =
        key === 'F12' ||
        (hasMod && event.shiftKey && (lowerKey === 'i' || lowerKey === 'j' || lowerKey === 'c')) ||
        (hasMod && event.altKey && (lowerKey === 'i' || lowerKey === 'j' || lowerKey === 'c')) ||
        (hasMod && lowerKey === 'u');

      if (isDevToolsShortcut) {
        event.preventDefault?.();
        void handleExternalViolation('SHORTCUT_BLOCKED');
      }
    };

    listenDuringExam(win, 'keydown', handleKeyEvent);
    listenDuringExam(win, 'keyup', (event) => {
      if (event?.key === 'PrintScreen') {
        void handleExternalViolation('SCREENSHOT_OR_PRINT_ATTEMPT');
      }
    });
    listenDuringExam(win, 'beforeprint', () => {
      void handleExternalViolation('SCREENSHOT_OR_PRINT_ATTEMPT');
    });

    // Stealth tamper-healing + Extension DOM Injection MutationObservers
    try {
      const Observer = win?.MutationObserver || globalThis.MutationObserver;
      if (typeof Observer === 'function') {
        const stealthObserver = new Observer(() => {
          if (ensureStealthLayerIntegrity()) {
            void handleExternalViolation('WATERMARK_TAMPERED');
          }
        });
        examCleanups.push(() => stealthObserver.disconnect?.());
        if (examStage) {
          stealthObserver.observe(examStage, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['style', 'class', 'hidden'],
          });
        }

        const rootObserver = new Observer((mutations) => {
          for (const mutation of mutations) {
            for (const node of mutation.addedNodes || []) {
              if (isUnauthorizedDomNode(node, ['proctor-app'])) {
                void handleExternalViolation('EXTENSION_DOM_INJECTED');
                return;
              }
            }
          }
        });
        examCleanups.push(() => rootObserver.disconnect?.());
        if (doc.documentElement) {
          rootObserver.observe(doc.documentElement, { childList: true });
        }
        if (doc.body) {
          rootObserver.observe(doc.body, { childList: true });
        }
      }
    } catch {
      // Ignore MutationObserver failures in non-standard DOM mocks.
    }
  }

  if (startForm) {
    const stepFlow = createStepFlow(doc, {
      panels: ['step-details', 'step-camera', 'step-rules'],
      indicatorId: 'checkin-step-indicator',
    });
    const showStep = (step) => {
      stepFlow.go(step);
      if (teacherResetPanel) {
        teacherResetPanel.hidden = stepFlow.current() !== 1;
      }
    };

    const showError = (box, message) => {
      if (box) {
        box.textContent = message;
        box.hidden = !message;
        if (message) {
          box.scrollIntoView?.({ block: 'nearest' });
        }
      }
    };

    // A button that disabled itself loses focus; give it back so Enter still works.
    const refocus = (button, step) => {
      if (stepFlow.current() === step) {
        button?.focus?.({ preventScroll: true });
      }
    };
    const clearStepErrors = () => {
      for (const box of [detailsError, cameraError, startError]) {
        showError(box, '');
      }
    };

    // The stream opened on step 2, held here until the exam takes it over.
    let checkStream = null;
    // Bumped on every release so a stream that arrives afterwards is stopped, not shown.
    let checkRequest = 0;
    let isCameraPending = false;
    let micPreviewTimer = null;

    const setCameraPending = (pending) => {
      isCameraPending = pending;
      if (cameraBtn) {
        cameraBtn.disabled = pending;
      }
    };

    const attachPreview = (video, stream) => {
      if (!video) {
        return;
      }
      try {
        video.srcObject = stream;
        if (stream) {
          video.play?.().catch?.(() => {});
        }
      } catch {
        // Ignore preview attach errors on headless mocks.
      }
    };

    const stopMicPreview = () => {
      if (micPreviewTimer !== null) {
        if (win?.clearInterval) {
          win.clearInterval(micPreviewTimer);
        } else {
          clearInterval(micPreviewTimer);
        }
        micPreviewTimer = null;
      }
      if (checkMicFill?.style) {
        checkMicFill.style.width = '0%';
      }
    };

    const startMicPreview = (stream) => {
      stopMicPreview();
      attachAudioAnalyser(stream);
      const timerFn = win?.setInterval ? win.setInterval.bind(win) : setInterval;
      micPreviewTimer = timerFn(() => {
        const samples = sampleAudioTimeDomain();
        if (samples && checkMicFill?.style) {
          const { rms } = analyzeAudioSamples(samples);
          checkMicFill.style.width = `${Math.min(100, Math.round(rms * 400))}%`;
        }
      }, 120);
    };

    const releaseCheckStream = () => {
      checkRequest += 1;
      setCameraPending(false);
      stopMicPreview();
      stopMediaStream(checkStream);
      checkStream = null;
      attachPreview(checkVideo, null);
      if (cameraBtn) {
        cameraBtn.textContent = 'Turn on camera and microphone';
      }
    };

    const mediaMessage = (code) =>
      code === 'VIRTUAL_CAMERA_BLOCKED'
        ? 'Virtual camera detected (e.g. OBS / ManyCam / Snap Camera). Switch to your physical webcam and retry.'
        : 'Your camera or microphone track is inactive or muted. Enable both devices and retry.';

    const failCamera = (message) => {
      releaseCheckStream();
      if (stepFlow.current() > 1) {
        showStep(2);
      }
      showError(cameraError, message);
      refocus(cameraBtn, 2);
    };

    const turnOnCamera = async () => {
      releaseCheckStream();
      const request = checkRequest;
      setCameraPending(true);
      // Warm up shared AudioContext inside user gesture so iOS/Android allows audio & beeps.
      ensureAudioContext();
      let stream = null;
      try {
        if (!nav?.mediaDevices?.getUserMedia) {
          throw new Error('CAMERA_UNAVAILABLE');
        }
        stream = await nav.mediaDevices.getUserMedia({
          video: { facingMode: 'user', width: { ideal: 320 }, height: { ideal: 240 } },
          audio: true,
        });
      } catch {
        if (request === checkRequest) {
          failCamera(
            'Camera and Microphone permission is required. Chrome: click the lock icon in the address bar -> Permissions -> Allow Camera & Mic. iPhone Safari: tap AA -> Website Settings -> Allow Camera & Microphone.'
          );
        }
        return;
      }
      if (request !== checkRequest) {
        stopMediaStream(stream);
        return;
      }
      checkStream = stream;
      attachPreview(checkVideo, stream);
      await waitForVideoReady(checkVideo, 600);
      if (request !== checkRequest) {
        return;
      }
      const media = validateMediaTracks(extractStreamTracks(stream));
      if (!media.valid) {
        failCamera(mediaMessage(media.reason));
        return;
      }
      for (const track of stream.getTracks?.() || []) {
        track.addEventListener?.('ended', () => {
          // While starting, startExam re-checks the tracks itself.
          if (checkStream === stream && !isStarting) {
            failCamera(mediaMessage('CAMERA_INACTIVE'));
          }
        });
      }
      startMicPreview(stream);
      setCameraPending(false);
      if (cameraBtn) {
        cameraBtn.textContent = 'Continue';
      }
      refocus(cameraBtn, 2);
    };

    let isStarting = false;
    // Set once an exam has started in this tab; only the teacher reset clears it.
    let needsReset = false;
    const setStartPending = (pending) => {
      isStarting = pending;
      if (startExamBtn) {
        startExamBtn.disabled = pending;
      }
      if (rulesBackBtn) {
        rulesBackBtn.disabled = pending;
      }
    };

    // fullscreenElement is set during the browser's next frame after the promise settles.
    const enterFullscreen = async () => {
      await requestFullscreenSafe();
      if (!isCurrentlyFullscreen()) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return isCurrentlyFullscreen();
    };

    // The same size rule the live monitor strikes on. Browser zoom breaks it, so it is checked
    // before the exam starts. The window may take a moment to resize after entering fullscreen.
    const pageFillsScreen = async () => {
      for (let attempt = 0; ; attempt += 1) {
        const { violation } = evaluateRuntimeIntegrity({
          deviceType: envCheck.deviceType,
          isFullscreen: true,
          hasFocus: true,
          visibilityState: 'visible',
          ...readWindowSize(),
        });
        if (violation !== 'SIDE_PANEL_OR_SPLIT_VIEW') {
          return true;
        }
        if (attempt === 5) {
          return false;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    };

    const detailsMissing = () =>
      [studentNameInput, rollIdInput, examPinInput].some((input) => !(input?.value || '').trim());

    const beginExamFromRules = async () => {
      const stream = checkStream;
      const media = validateMediaTracks(stream ? extractStreamTracks(stream) : null);
      if (!media.valid) {
        failCamera(mediaMessage(media.reason));
        return;
      }
      // The app cannot see Google's session, so the candidate confirms it before monitoring starts.
      if (requiresSignIn && signInSupport && !signInSupport.supported) {
        showError(
          startError,
          'This paper needs a Google sign-in that this browser cannot pass to the embedded form. Open the link in Chrome or Edge on a laptop or Android phone, or ask your invigilator for a paper that does not require sign-in.'
        );
        return;
      }
      if (requiresSignIn && googleSignInCheckbox && !googleSignInCheckbox.checked) {
        showError(
          startError,
          'Sign in to Google first: press "Sign in to Google", sign in, return to this tab and tick the box.'
        );
        return;
      }
      if (confirmEnvCheckbox && !confirmEnvCheckbox.checked) {
        showError(startError, 'Tick the box to confirm the rules, then press Begin exam.');
        return;
      }

      const studentName = studentNameInput?.value || '';
      const rollId = rollIdInput?.value || '';
      const examPin = examPinInput?.value || '';
      const resumePin = resumeFieldGroup && !resumeFieldGroup.hidden ? resumePinInput?.value || '' : '';

      setStartPending(true);
      ensureAudioContext();
      // Requested before any await so the click still counts as a user gesture.
      const stopAtRules = (message) => {
        showError(startError, message);
        setStartPending(false);
        refocus(startExamBtn, 3);
      };
      if (envCheck.supportsFullscreen) {
        if (!(await enterFullscreen())) {
          stopAtRules(
            'Fullscreen did not start. Allow Fullscreen for this site and press the button again (F11 does not count).'
          );
          return;
        }
        if (!(await pageFillsScreen())) {
          stopAtRules(
            'The page does not fill your screen, so the exam cannot start. Set browser zoom to 100% (press Ctrl and 0, or Command and 0 on a Mac), close any side panel or split screen, then press Begin exam again.'
          );
          return;
        }
      }

      attachPreview(hudVideo, stream);

      try {
        await waitForVideoReady(hudVideo, 600);
        const snapshotBase64 = captureSnapshotBase64();
        const started = await controller.startExam({
          studentName,
          rollId,
          examPin,
          tracks: extractStreamTracks(stream),
          snapshotBase64,
          resumePin,
        });

        if (resumePinInput) {
          resumePinInput.value = '';
        }
        // The exam owns the stream from here, so releasing the check must not stop it.
        checkStream = null;
        releaseCheckStream();
        activeStream = stream;
        attachAudioAnalyser(activeStream);
        activeWatermarkTiles = started.watermarkTiles;
        activeAiCanaryText = started.aiCanaryText;
        examStartedAtMs = Date.now();

        activeTitleDisplay = started.title || '';
        activeCandidateDisplay = `${studentName.trim()} (${rollId.trim()})`;
        if (examTitleDisplay && started.title) {
          examTitleDisplay.textContent = started.title;
        }
        if (activeCandidateBadge) {
          activeCandidateBadge.textContent = `${studentName.trim()} • ${rollId.trim()}`;
        }
        if (examElapsedTimer) {
          examElapsedTimer.textContent = '00:00:00';
        }

        if (examIframe) {
          examIframe.hidden = false;
          examIframe.src = started.formUrl;
        }
        if (signInExamBtn) {
          // Only a paper that asks for Google sign-in can need an exempt sign-in detour.
          signInExamBtn.hidden = !requiresSignIn;
        }
        populateStealthWatermark(activeWatermarkTiles);
        populateAiCanary(activeAiCanaryText);
        updateHudState(started.state, true, 0);
        if (started.state.locked) {
          applyLockoutUI(true, controller.formatCurrentAlert('SESSION_LOCKED', started.state));
        } else {
          applyLockoutUI(false);
        }

        isExamActive = true;
        needsReset = true;
        showOnlyView(examStage);
        startRuntimeMonitors(started.sessionId);
      } catch (err) {
        attachPreview(hudVideo, null);
        setStartPending(false);
        const code = err instanceof Error ? err.message : String(err);
        if (code === 'VIRTUAL_CAMERA_BLOCKED' || code === 'CAMERA_INACTIVE' || code === 'MIC_INACTIVE') {
          failCamera(mediaMessage(code));
          return;
        }
        const detailMessages = {
          INVALID_EXAM_PIN: 'Incorrect Exam Access Key. Verify the key announced by your teacher and retry. If it is correct, this exam link may have been altered: ask your invigilator for the original link.',
          FORM_ALREADY_SUBMITTED:
            'Your examination form has already been saved and submitted. Access to the form is obsolete and cannot be reopened.',
          KEY_ALREADY_USED:
            'This Examination Access Key has already been used for your Roll Number / browser. Re-opening is blocked — ask your invigilator to enter the Teacher Unlock Key in "Invigilator Resume Key" below to continue.',
          NOT_ON_ROSTER:
            'Your Name and Roll Number do not match the class list for this exam. Type them exactly as registered with your university (spaces and capital letters do not matter). If they are correct, ask your invigilator.',
          INVALID_RESUME_KEY: 'Invalid Invigilator Resume Key. Ask your invigilator to re-enter the Teacher Unlock Key.',
        };
        if (code === 'KEY_ALREADY_USED' && resumeFieldGroup) {
          resumeFieldGroup.hidden = false;
        }
        if (Object.hasOwn(detailMessages, code)) {
          showStep(1);
          showError(detailsError, detailMessages[code]);
        } else {
          showError(startError, code);
          refocus(startExamBtn, 3);
        }
      }
    };

    startForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (needsReset && startGate && !startGate.hidden) {
        clearStepErrors();
        showStep(1);
        showError(
          detailsError,
          'This browser already ran an exam. Ask your invigilator to clear this browser first.'
        );
        return;
      }
      if (isStarting) {
        return;
      }
      const step = stepFlow.current();
      if (step === 2 && isCameraPending) {
        return;
      }
      clearStepErrors();

      if (step === 1) {
        if (detailsMissing()) {
          showError(detailsError, 'Enter your full name, roll number and exam key.');
          return;
        }
        showStep(2);
      } else if (step === 2) {
        if (!checkStream) {
          await turnOnCamera();
          return;
        }
        const media = validateMediaTracks(extractStreamTracks(checkStream));
        if (!media.valid) {
          failCamera(mediaMessage(media.reason));
          return;
        }
        showStep(3);
      } else {
        await beginExamFromRules();
      }
    });

    const unlockSignInBox = (event) => {
      // Button 2 is a right click, which opens only a menu.
      if (googleSignInCheckbox && event?.button !== 2) {
        googleSignInCheckbox.disabled = false;
      }
    };
    googleSignInLink?.addEventListener('click', unlockSignInBox);
    googleSignInLink?.addEventListener('auxclick', unlockSignInBox);

    cameraBackBtn?.addEventListener('click', () => showStep(1));
    rulesBackBtn?.addEventListener('click', () => showStep(2));
    for (const button of [submittedReexamBtn, recordedReexamBtn]) {
      button?.addEventListener('click', () => showStep(1));
    }

    if (teacherResetBtn) {
      teacherResetBtn.addEventListener('click', async () => {
        if (teacherResetError) {
          teacherResetError.hidden = true;
          teacherResetError.textContent = '';
        }
        if (teacherResetSuccess) {
          teacherResetSuccess.hidden = true;
          teacherResetSuccess.textContent = '';
        }

        const pin = teacherResetPinInput?.value || '';
        const res = await controller.clearBrowserForReExam(pin, rollIdInput?.value || '');
        if (!res.cleared) {
          if (teacherResetError) {
            teacherResetError.textContent = 'Invalid Teacher Unlock Key. Ask your invigilator to enter the exact Teacher Unlock Key.';
            teacherResetError.hidden = false;
          }
          return;
        }

        if (teacherResetPinInput) {
          teacherResetPinInput.value = '';
        }
        if (studentNameInput) studentNameInput.value = '';
        if (rollIdInput) rollIdInput.value = '';
        if (examPinInput) examPinInput.value = '';
        if (resumePinInput) resumePinInput.value = '';
        if (scoreUrlInput) scoreUrlInput.value = '';
        if (confirmEnvCheckbox) confirmEnvCheckbox.checked = false;
        if (googleSignInCheckbox) {
          googleSignInCheckbox.checked = false;
          googleSignInCheckbox.disabled = true;
        }
        if (resumeFieldGroup) resumeFieldGroup.hidden = true;
        clearStepErrors();
        releaseCheckStream();
        setStartPending(false);
        needsReset = false;

        isExamActive = false;
        showOnlyView(startGate);
        showStep(1);

        if (teacherResetSuccess) {
          teacherResetSuccess.textContent =
            'Browser cleared. A re-exam or the next student can start now. On a shared computer, also use Sign out of Google below.';
          teacherResetSuccess.hidden = false;
        }
      });
    }
  }

  for (const button of [submittedReexamBtn, recordedReexamBtn]) {
    button?.addEventListener('click', () => {
      isExamActive = false;
      showOnlyView(startGate);
      if (teacherResetPanel) {
        teacherResetPanel.open = true;
      }
      teacherResetPinInput?.focus?.();
    });
  }

  if (unlockForm) {
    let isUnlocking = false;
    unlockForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (isUnlocking) {
        return;
      }
      isUnlocking = true;
      if (unlockSubmitBtn) {
        unlockSubmitBtn.disabled = true;
      }

      // Request fullscreen synchronously before async PIN hashing so user-gesture activation stays valid.
      if (envCheck.supportsFullscreen) {
        requestFullscreenSafe();
      }

      try {
        if (unlockError) {
          unlockError.hidden = true;
          unlockError.textContent = '';
        }

        const candidatePin = unlockPinInput?.value || '';
        const res = await controller.unlockExam(candidatePin);
        if (!res.unlocked) {
          if (unlockError) {
            unlockError.textContent = 'Invalid Teacher Unlock Key. Please try again.';
            unlockError.hidden = false;
          }
          return;
        }

        if (unlockPinInput) {
          unlockPinInput.value = '';
        }
        applyLockoutUI(false);
        updateHudState({ strikes: res.strikes, maxStrikes: meta.maxStrikes, locked: false });
        requestWakeLockSafe();
        if (activeStream && hasEndedTrack(extractStreamTracks(activeStream))) {
          void reacquireMedia();
        }
      } finally {
        isUnlocking = false;
        if (unlockSubmitBtn) {
          unlockSubmitBtn.disabled = false;
        }
      }
    });
  }

  // Bumped on every open/cancel so a key check still in flight cannot close the exam afterwards.
  let viewScoreAttempt = 0;
  const resetViewScoreDialog = () => {
    viewScoreAttempt += 1;
    if (viewScoreTeacherPinInput) {
      viewScoreTeacherPinInput.value = '';
    }
    if (viewScoreError) {
      viewScoreError.hidden = true;
      viewScoreError.textContent = '';
    }
  };
  const showViewScoreError = (message) => {
    if (viewScoreError) {
      viewScoreError.textContent = message;
      viewScoreError.hidden = false;
    }
  };

  if (viewScoreBtn) {
    viewScoreBtn.addEventListener('click', () => {
      if (!isExamActive) {
        return;
      }
      resetViewScoreDialog();
      if (viewScoreConfirmOverlay) {
        viewScoreConfirmOverlay.hidden = false;
      }
    });
  }

  if (cancelViewScoreBtn) {
    cancelViewScoreBtn.addEventListener('click', () => {
      if (viewScoreConfirmOverlay) {
        viewScoreConfirmOverlay.hidden = true;
      }
      resetViewScoreDialog();
    });
  }

  if (confirmViewScoreBtn) {
    confirmViewScoreBtn.addEventListener('click', async () => {
      if (!isExamActive) {
        return;
      }
      const rawScoreUrl = scoreUrlInput?.value?.trim() || '';
      if (rawScoreUrl && !isValidGoogleScoreUrl(rawScoreUrl)) {
        showViewScoreError(
          'Enter a valid Google Forms "viewscore" link (https://docs.google.com/forms/.../viewscore) or leave the field blank.'
        );
        return;
      }
      const attempt = viewScoreAttempt;
      const keyOk = await controller.verifyTeacherPin(viewScoreTeacherPinInput?.value || '');
      if (attempt !== viewScoreAttempt || !isExamActive) {
        return;
      }
      if (!keyOk) {
        showViewScoreError('Invalid Teacher Unlock Key. Ask your invigilator to enter it.');
        return;
      }
      resetViewScoreDialog();
      enterSubmittedScoreView(rawScoreUrl);
    });
  }

  if (controller.hasRecordedSubmission()) {
    showOnlyView(recordedView);
  }
}

if (typeof document !== 'undefined' && document.getElementById('proctor-app')) {
  initStudentPage(document, window);
}
