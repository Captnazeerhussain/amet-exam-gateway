# Guided-steps redesign: student gateway and examiner setup

Status: draft, awaiting approval.

## Intent

Make both screens calm and easy to use on a laptop and a phone: one job per screen,
one main button in a predictable place, errors next to the thing that caused them.

Today, measured on the student sign-in screen: at 375x812 the first input is 1051 px
down and the Start button 2001 px down; at 1366x768 the Start button is 1059 px down.

## Goals

- Student check-in in three steps; exam screen with a slim, quiet top bar.
- Examiner setup in three steps.
- At 375x667 and 1366x768, each step's main button is visible without scrolling
  when no error or opened help section is showing.

## Non-goals

- No own question screen: questions stay in the embedded Google Form.
- No countdown timer; the timer keeps counting up.
- No change to encryption, link format, strike rules, telemetry or the server.
- No MIT or Stanford branding; AMET logo and colours stay.

## Anti-goals

- Existing exam links stop working.
- A student can start with fewer checks than today (camera, microphone, fullscreen
  where the device supports it, rules accepted).
- The page claims something was verified when it was not.

## Constraints

- Static site on GitHub Pages, plain HTML, CSS and JavaScript modules, no build step.
- The Google Form is cross-origin: the page cannot restyle it or read its state.
- iPhone and iPad do not get enforced fullscreen.
- The repository is public: no exam material, real keys or student data in it.
- Merging to `main` changes the live site.

## Approaches

1. **Guided steps (chosen).** Split each long form into three steps. Fixes the
   scrolling and button problem; screen logic and tests change.
2. **Restyle only.** Same single page, tighter. Safer and quicker, but stays a long
   form with three action buttons.
3. **Rebuild with a web framework (dropped).** Rewrites a large working app for
   little visible gain.

Chosen: 1, picked by the owner.

## Student check-in

A step indicator reads "Step N of 3". "Back" is available on steps 2 and 3.
Values typed earlier are kept.

1. **Your details.** Name, roll number, exam key. Button: **Continue** (requires all
   three). A quiet "Invigilator options" section below holds the re-exam reset.
2. **Camera and microphone.** Button: **Turn on camera and microphone**, which
   becomes **Continue** once both are live. Shows a camera preview and microphone
   level. Permission help appears if access fails. If a device stops, Continue is
   withdrawn.
3. **Rules and begin.** Four one-line rules, one checkbox combining the honour
   declaration and "other tabs and apps are closed", button **Begin exam**. The
   click requests fullscreen immediately, then starts the exam with the stream from
   step 2. If fullscreen is supported but refused, the exam does not start.

Errors from starting the exam show on the step that can fix them:

| Problem | Step |
|---|---|
| Wrong exam key, name not on class list, key already used (reveals the resume key box), invalid resume key, already submitted | 1 |
| Virtual camera, inactive camera or microphone | 2 |
| Fullscreen refused, rules not ticked, anything else | 3 |

A failed start keeps the camera on, so the student does not repeat step 2, except
for a camera or microphone problem. A re-exam reset turns the camera off and returns
to step 1. Reloading the page also starts at step 1.

Removed: the Google sign-in step, the separate fullscreen button, and the status
pills. The re-exam reset keeps clearing the browser but no longer opens Google
sign-out, because nothing signs in any more.

## Exam screen

- Top bar, laptop: paper code, name and roll, timer, strikes, re-enter fullscreen
  (only when needed), "Live proctored", View Score (far right, plain).
- Top bar, phone: one row with timer, strikes, re-enter fullscreen (when needed)
  and View Score.
- The form fills the rest. Camera box stays bottom right, smaller on phones.
- Lockout, fullscreen warning and View Score dialogs keep their behaviour; on phones
  they sit at the bottom, scroll when tall, and have buttons at least 48 px high.
- Watermark and other overlay layers are unchanged.

## Examiner setup

1. **Paper.** Title, form link, class list (optional). A short checklist by the link:
   responders "Anyone with the link", editors "Restricted", no sign-in settings,
   no file-upload questions.
2. **Rules.** Strikes, violation mode, allowed devices, logging web address
   (optional) with the setup guide folded.
3. **Student link.** Exam key and teacher key with Generate, always shown so new keys
   can be made at any time; summary of choices, **Create student link**, copy and
   preview. The keys are checked here.

**Continue** checks that step's required fields; the full check stays where it is
today, and its error is shown on step 3. Changing any field hides a link already
created, so an out-of-date link cannot be copied. The watermark decoder moves to a
separate "Tools" tab on the same page.

## Layout and accessibility

- Phone first: one column, main button held at the bottom (respecting the safe
  area), inputs at least 16 px text, touch targets at least 48 px.
- Laptop: one centred column about 560 px wide, same order as the phone.
- Compact header on every step.
- Changing step moves focus to its heading; errors are announced; Enter presses the
  step's main button; everything works by keyboard; text contrast meets WCAG AA.

## Testing

- Test first for each behaviour: step order, blocked Continue, error routing,
  fullscreen refusal, stream reuse, stale link hiding.
- Replace tests of the removed sign-in and fullscreen buttons with equivalents.
- Visual check at 375x667, 375x812 and 1366x768.
- Before real use: one practice exam on a real laptop and a real phone with camera
  and fullscreen. Automated tests cannot cover this.

## Left to the builder

Exact wording, spacing, CSS organisation, and how step navigation is shared between
the two pages.
