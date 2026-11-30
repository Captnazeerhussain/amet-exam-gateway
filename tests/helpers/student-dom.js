// Minimal DOM for the student page, built from the IDs actually present in index.html.
import fs from 'node:fs';

import { buildStudentExamUrl } from '../../src/ui/setup-app.js';
import { initStudentPage } from '../../src/ui/student-app.js';

export const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
export const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
export const KEYS = { examPin: 'EXM-STP-2026', unlockPin: 'TCH-STP-9999' };

export const indexHtml = () => fs.readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

export function makeStream({ videoLabel = 'HD Webcam' } = {}) {
  const makeTrack = (label) => {
    const listeners = [];
    const track = {
      label,
      readyState: 'live',
      muted: false,
      stopped: false,
      stop() {
        this.stopped = true;
        this.readyState = 'ended';
      },
      addEventListener: (type, fn) => type === 'ended' && listeners.push(fn),
      end() {
        this.readyState = 'ended';
        for (const fn of listeners) fn();
      },
    };
    return track;
  };
  const video = makeTrack(videoLabel);
  const audio = makeTrack('Mic');
  return {
    video,
    audio,
    getVideoTracks: () => [video],
    getAudioTracks: () => [audio],
    getTracks: () => [video, audio],
  };
}

export async function makeExamUrl(overrides = {}) {
  const { examUrl } = await buildStudentExamUrl('https://proctor.example/setup.html', {
    title: 'Steps Exam',
    formUrl: 'https://docs.google.com/forms/d/e/1FAIpQLScSteps/viewform',
    webhookUrl: '',
    maxStrikes: 3,
    lockMode: 'hard-lock',
    devicePolicy: 'all-devices',
    ...KEYS,
    ...overrides,
  });
  return examUrl;
}

/** Build the page, run initStudentPage on it and return handles for driving it. */
export async function openStudentPage({
  examUrl,
  getUserMedia = async () => makeStream(),
  fullscreen = 'ok',
  userAgent = DESKTOP_UA,
  cookiesEnabled = true,
  store = new Map(),
} = {}) {
  const url = examUrl || (await makeExamUrl());
  const elements = new Map();
  const log = [];
  const popups = [];
  const popupHandles = [];

  const makeEl = (id, attrs = '') => {
    const listeners = new Map();
    const el = {
      id,
      hidden: /\shidden\b/.test(attrs),
      disabled: /\sdisabled\b/.test(attrs),
      checked: false,
      open: false,
      value: '',
      textContent: '',
      innerHTML: '',
      src: '',
      readyState: 4,
      children: [],
      parentNode: {},
      style: {},
      focused: 0,
      classList: { add() {}, remove() {}, toggle() {} },
      addEventListener(type, fn) {
        listeners.set(type, [...(listeners.get(type) || []), fn]);
      },
      async dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) {
          await fn({ preventDefault() {}, ...event });
        }
      },
      appendChild(child) {
        this.children.push(child);
      },
      focus() {
        this.focused += 1;
      },
      scrolls: [],
      scrollIntoView(options) {
        this.scrolls.push(options);
      },
      setAttribute() {},
      getAttribute: () => null,
      hasAttribute: () => false,
      removeAttribute() {},
      play: () => Promise.resolve(),
      getContext: () => null,
    };
    if (id) elements.set(id, el);
    return el;
  };

  for (const match of indexHtml().matchAll(/<[a-z]+\b[^<>]*?\sid="([^"]+)"[^<>]*>/g)) {
    makeEl(match[1], match[0].replace(/"[^"]*"/g, '""'));
  }

  const doc = {
    location: { href: url },
    fullscreenElement: null,
    visibilityState: 'visible',
    body: {},
    documentElement: {
      requestFullscreen: async () => {
        log.push('fullscreen');
        if (fullscreen !== 'ok') throw new Error('refused');
        doc.fullscreenElement = doc.documentElement;
      },
    },
    hasFocus: () => true,
    getElementById: (id) => elements.get(id) || null,
    createElement: () => makeEl(null),
    addEventListener() {},
  };
  let cameraCalls = 0;
  const win = {
    location: { href: url },
    screen: { width: 1920, height: 1080 },
    innerWidth: 1920,
    innerHeight: 1080,
    setInterval: () => 1,
    clearInterval() {},
    addEventListener() {},
    open: (target) => {
      popups.push(target);
      const winHandle = {
        closed: false,
        close() {
          this.closed = true;
        },
      };
      popupHandles.push(winHandle);
      return winHandle;
    },
    navigator: {
      userAgent,
      webdriver: false,
      cookieEnabled: cookiesEnabled,
      mediaDevices: {
        getUserMedia: async (constraints) => {
          cameraCalls += 1;
          log.push('camera');
          return getUserMedia(constraints);
        },
      },
    },
  };

  // Each page gets its own browser storage unless a test passes one in to share.
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    get length() {
      return store.size;
    },
    key: (i) => Array.from(store.keys())[i] ?? null,
  };

  initStudentPage(doc, win);

  const el = (id) => {
    const found = elements.get(id);
    if (!found) throw new Error(`index.html has no element #${id}`);
    return found;
  };
  return {
    el,
    has: (id) => elements.has(id),
    doc,
    win,
    log,
    popups,
    popupHandles,
    store,
    cameraCalls: () => cameraCalls,
    fill(name = 'Riya Patel', roll = 'R-01', pin = KEYS.examPin) {
      el('student-name').value = name;
      el('roll-id').value = roll;
      el('exam-pin').value = pin;
    },
    submit: () => el('start-form').dispatch('submit'),
    click: (id) => el(id).dispatch('click'),
  };
}
