# Guided-Steps Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn student check-in and examiner setup into three-step screens that work on laptop and phone.

**Architecture:** One small step-flow module drives both pages. Each page keeps one form; its submit handler acts on the current step, so Enter always presses that step's main button. Exam logic, encryption and monitoring stay as they are.

**Tech Stack:** Plain HTML, CSS, ES modules; `node --test`; no new dependencies.

**Spec:** `docs/superpowers/specs/2026-11-28-guided-steps-redesign-design.md`

## Global Constraints

- No build step, no new dependencies.
- No change to `src/core/*`, link format, strike rules, telemetry or `server/`. Existing exam links keep working.
- Step indicator text is exactly `Step N of 3`.
- Main button of each step visible without scrolling at 375x667 and 1366x768 (no error or help open).
- Inputs at least 16px text; touch targets at least 48px; contrast meets WCAG AA.
- Public repository: no exam material, real keys or student data.
- Work on branch `feat/guided-steps-redesign` from `origin/main`. Do not push or merge without the owner's yes.
- Keep every existing element ID unless a task removes it.

## Review Focus

1. Double press while the camera prompt is open: one `getUserMedia` call (Task 3).
2. Camera stops between step 2 and Begin: back to step 2, exam does not start (Task 3).
3. Student goes Back and edits details: Begin uses the new values (Task 3).
4. Re-exam reset while the camera is on or pending: all tracks stopped, late stream discarded (Task 3).
5. Teacher edits a field after creating a link: old link hidden, including after Generate Key (Task 4).

---

### Task 1: Step flow module

**Files:**
- Create: `src/ui/steps.js`
- Test: `tests/steps.test.js`

**Interfaces:**
- Produces: `createStepFlow(doc, { panels, indicatorId }) -> { current(): number, go(step: number): void }`. `panels` is an array of element IDs; the heading of panel `x` has ID `x-heading`. Starts at 1.

- [ ] **Step 1:** Create the branch: `git switch -c feat/guided-steps-redesign origin/main`
- [ ] **Step 2: Write failing tests**
  - `go shows only the chosen panel`: after `go(2)`, panels' `hidden` are `[true, false, true]`, `current()` is `2`.
  - `go writes "Step N of 3" to the indicator`.
  - `go focuses the panel heading`, but creating the flow does not move focus.
  - `go clamps`: `go(0)` gives 1, `go(9)` gives 3.
  - `missing elements are tolerated`: with `getElementById` returning null, `go(3)` does not throw and `current()` is 3.
- [ ] **Step 3:** Run `node --test tests/steps.test.js`. Expected: FAIL, module not found.
- [ ] **Step 4:** Implement `createStepFlow`.
- [ ] **Step 5:** Run again (PASS), then commit `feat(ui): add shared three-step flow`.

### Task 2: One Begin button (remove sign-in and fullscreen gates)

**Files:**
- Modify: `index.html` (gate buttons and status pills), `src/ui/student-app.js` (`initStudentPage` start form and teacher reset)
- Test: `tests/ui-integration.test.js`, `tests/view-score.test.js`, `tests/review-fixes.test.js`

**Interfaces:**
- Produces: submitting `#start-form` requests fullscreen before any `await`, waits up to 150ms for `fullscreenElement`, then starts.

- [ ] **Step 1: Write failing tests**
  - `begin requests fullscreen before asking for the camera`: record call order `['fullscreen', 'camera']`.
  - `refused fullscreen does not start the exam`: `exam-stage` stays hidden, `start-error` matches `/Fullscreen did not start/`, `getUserMedia` not called.
  - `devices without fullscreen support can still start` (iPhone user agent).
  - `index.html has no sign-in or fullscreen gate`: no `google-signin` and no `enter-fullscreen-gate-btn`.
  - `re-exam reset opens no popup`: `window.open` never called.
- [ ] **Step 2:** Run `npm test`. Expected: the new tests FAIL.
- [ ] **Step 3:** Remove `google-signin-gate-btn`, `google-signin-status`, `enter-fullscreen-gate-btn`, `fullscreen-gate-status`, their state, `syncPreStartGate`, and the sign-out popup. Rename the reset summary and button to "Invigilator: Clear Browser for Re-Exam". `setStartPending` only toggles pending.
- [ ] **Step 4:** Delete the two tests of the removed gates; keep their reset assertions (wrong key refused, storage cleared, fields emptied). Give test documents a `requestFullscreen` that sets `fullscreenElement`.
- [ ] **Step 5:** `npm test` all pass; commit `feat(student): start the exam from one Begin button`.

### Task 3: Three-step check-in

**Files:**
- Modify: `index.html` (`#start-gate`), `src/ui/student-app.js`
- Create: `tests/helpers/begin-exam.js`, `tests/checkin-steps.test.js`
- Test: existing tests that submit `#start-form`

**Interfaces:**
- Consumes: `createStepFlow`, `validateMediaTracks(tracks) -> { valid, reason }`.
- Produces: panels `step-details`, `step-camera`, `step-rules` (headings `<id>-heading`); `checkin-step-indicator`; submit buttons `details-continue-btn`, `camera-btn`, `start-exam-btn`; buttons `camera-back-btn`, `rules-back-btn`; errors `details-error`, `camera-error`, `start-error` (step 3), each `role="alert"`; `check-video`, `check-mic-fill`.
- Produces: `beginExam(elements, { name, roll, pin })` in the helper: fills fields, then submits four times (continue, camera on, continue, begin), working with both `dispatch` and `listeners.get` mocks.

**Behaviour:**

| Step | Submit does |
|---|---|
| 1 | Any field blank: `details-error` = "Enter your full name, roll number and exam key." Else `go(2)`. |
| 2 | No live stream: get it (same constraints as today), validate, show preview and mic level, label `camera-btn` "Continue". Else `go(3)`. Initial label "Turn on camera and microphone". |
| 3 | Re-check tracks, require the checkbox, request fullscreen, `startExam` with the held stream. |

Start errors, using today's messages:

| Code | Step and box |
|---|---|
| `INVALID_EXAM_PIN`, `NOT_ON_ROSTER`, `KEY_ALREADY_USED` (reveals resume box), `INVALID_RESUME_KEY`, `FORM_ALREADY_SUBMITTED` | 1, `details-error` |
| `VIRTUAL_CAMERA_BLOCKED`, `CAMERA_INACTIVE`, `MIC_INACTIVE`, permission failure | 2, `camera-error` (stop the stream) |
| anything else, fullscreen refused, box not ticked | 3, `start-error` |

Rules copy: "Keep your camera and microphone on." / "Stay in fullscreen. Do not switch tabs or apps." / "No notes, phones, AI tools, screenshots or copying." / "Breaking a rule records a strike and alerts the invigilator." Checkbox: "I will do this exam on my own, and I have closed all other tabs and apps."

- [ ] **Step 1: Write failing tests** in `tests/checkin-steps.test.js`
  - `blank details block Continue`.
  - `camera step asks once and then continues`.
  - `double submit while the prompt is open makes one getUserMedia call`.
  - `denied camera shows permission help and stays on step 2`.
  - `virtual camera is refused on step 2`.
  - `begin reuses the step 2 stream` (one call in total).
  - `stream ended before Begin returns to step 2`, exam hidden.
  - `ended track on step 3 or 2 withdraws Continue`.
  - `wrong exam key returns to step 1 and keeps the camera on` (`stop` not called), then succeeds after correction without a second camera call.
  - `values edited after Back are the ones used`.
  - `each error code shows on its step` (table above).
  - `reset stops tracks, discards a late stream and returns to step 1`.
  - `submitted view re-exam button opens invigilator options on step 1`.
- [ ] **Step 2:** `node --test tests/checkin-steps.test.js`. Expected: FAIL.
- [ ] **Step 3:** Restructure `#start-gate` and the submit handler. Add `startMicPreview(stream)` / `stopMicPreview()` using the existing analyser, and `releaseCheckStream()` which bumps a request counter so late streams are stopped. Keep `#hud-video` for the exam. Move `#teacher-reset-panel` under step 1, outside the form.
- [ ] **Step 4:** Switch existing tests to `beginExam`. The camera now comes before fullscreen, so replace Task 2's order test with `begin requests fullscreen before awaiting anything`, and drop "`getUserMedia` not called" from the refused-fullscreen test.
- [ ] **Step 5:** `npm test` all pass; commit `feat(student): three-step check-in with camera preview`.

### Task 4: Three-step examiner setup and Tools tab

**Files:**
- Modify: `setup.html`, `src/ui/setup-app.js`
- Test: `tests/setup-flow.test.js`

**Interfaces:**
- Consumes: `createStepFlow`, `normalizeGoogleFormUrl`, `parseRosterText`, `describeWeakUnlockKey`.
- Produces: panels `setup-step-paper`, `setup-step-rules`, `setup-step-link`; `setup-step-indicator`; buttons `paper-continue-btn`, `rules-continue-btn`, `setup-rules-back-btn`, `setup-link-back-btn`, `generate-link-btn`; errors `paper-error`, `rules-error`, `setup-error` (step 3); `setup-summary`; tabs `tab-create-btn`, `tab-tools-btn` showing `create-panel` or `decoder-panel`.

Checklist beside the form link (replaces today's settings hint): "Responders: Anyone with the link." / "Editors: Restricted." / "No sign-in settings: Limit to 1 response, Verified email, Restrict to organization all off." / "No file-upload questions."

- [ ] **Step 1: Write failing tests**
  - `paper step blocks a blank title, a bad form link and a broken class list`.
  - `rules step blocks a blank exam key and a weak teacher key`.
  - `Enter on step 1 or 2 continues and creates no link`.
  - `link step shows the summary and creates the link` (summary has title, strikes, mode, devices; never the teacher key).
  - `editing any field or pressing Generate Key hides the link`.
  - `Tools tab shows the decoder and sets aria-selected`.
- [ ] **Step 2:** `node --test tests/setup-flow.test.js`. Expected: FAIL.
- [ ] **Step 3:** Restructure the page and handlers; fold the Apps Script guide on step 2; `buildStudentExamUrl` remains the full check.
- [ ] **Step 4:** Update the existing DOM test to walk the steps.
- [ ] **Step 5:** `npm test` all pass; commit `feat(setup): three-step examiner setup`.

### Task 5: Layout for phone and laptop

**Files:**
- Modify: `styles/proctor.css`, `index.html`, `setup.html`
- Test: `tests/mobile-layout.test.js`

**Interfaces:**
- Consumes: IDs from Tasks 3 and 4. Produces classes `step-card`, `step-actions`.

- [ ] **Step 1: Write failing test** `step actions stay reachable on phones`: CSS contains `.step-actions` with `position: sticky` and `env(safe-area-inset-bottom, 0px)`; inputs 16px; buttons `min-height: 48px`.
- [ ] **Step 2:** Run it. Expected: FAIL.
- [ ] **Step 3:** Style:
  - Check-in and setup: one centred column, max 560px; compact masthead; `.step-actions` sticky at bottom under 680px.
  - Exam bar under 680px: one row; hide code pill, title, candidate badge and live pill. Keep timer, strikes, re-enter fullscreen, View Score.
  - Camera box smaller on phones, bottom right.
  - Lockout, fullscreen warning, View Score under 680px: bottom sheet, scrollable, 48px buttons.
  - Delete CSS no longer used. Leave watermark and overlay layers unchanged.
- [ ] **Step 4:** `npm test` all pass.
- [ ] **Step 5: Visual check** with the `frontend` preview at 375x667, 375x812, 1366x768: every step of both pages, exam bar, three dialogs. For each step record that the main button's bottom is within the viewport. To view exam screens, unhide them from the console (the preview browser is blocked by the exam check).
- [ ] **Step 6:** Commit `style: phone and laptop layout for guided steps`.
- [ ] **Step 7:** Report to the owner. Before any merge they run one practice exam on a real laptop and a real phone (camera, fullscreen, form submit, View Score).
