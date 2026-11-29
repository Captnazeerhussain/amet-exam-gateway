# Close the exam automatically after submission

## Why

After submitting, a candidate should lose access to the exam and see only a
confirmation. Today the app learns of a submission only through View Score and the
teacher key.

## Goals

- Within about 20 seconds of submitting, the form closes, monitoring stops and the
  screen shows only "Your response has been recorded".
- The same roll number cannot reopen the exam.

**Non-goals:** showing scores on the automatic screen; checking the Google account.

**Anti-goal:** closing the exam of a candidate who has not submitted.

## Approaches

1. **Google tells the app (chosen).** A script on the response sheet notes each
   submission; the app asks about its own candidate. Needs the online check.
2. Watch the form reload. No setup, but cannot reliably tell Submit from Next, a
   reload or a sign-in page. Rejected because of the anti-goal.
3. Form settings only. No code, but the app never locks itself.

## Design

**Script (`apps-script/Code.gs` and the copy in the setup page)**

- `installSubmitTrigger()`: run once by the teacher; creates one on-form-submit
  trigger (running it again adds no second one).
- `onExamFormSubmit(e)`: finds the question named like "REG Number" or "Roll No"
  and appends time and roll number to a `Proctor_Submissions` sheet.
- New request `action=status` with roll number and session ID. It answers
  "submitted" only if that session claimed that roll and a submission for the roll
  is not older than the claim. Both times come from Google's clock. It writes nothing
  and takes no lock.
- The existing claim also refuses a roll that appears in `Proctor_Submissions`.
- Roll numbers are compared as the class list compares them (case, spaces and
  `- _ / .` ignored).

**App**

- While an exam runs and an online check is set, ask every 15 seconds, one request
  at a time.
- On "submitted": record it as today, stop monitoring and the camera, close the
  form, leave fullscreen and show "Your response has been recorded" with no score
  link. The invigilator's reset button stays. This also applies to a locked exam.
- Any error, timeout or older script answer means "carry on".

**Unchanged:** View Score with the teacher key remains the backup.

`server/proctor-backend.js` gets the same status request for local testing.

## Teacher setup

Paste the updated script, run `installSubmitTrigger()` and allow access, deploy a
new version of the web app, and make a new exam link if it had no online check. To
let a roll number retake, delete its rows from `Proctor_Submissions`,
`Proctor_Claims`, `Proctor_Summary` and `Proctor_Events`.

## Limits

- A roll number mistyped in the form is not detected; if it matches another running
  candidate, that candidate's exam closes. Mitigation: compare names on the sheet,
  and add answer validation to the REG Number question.
- If the claim could not reach Google at the start, there is no automatic close.
- Between submitting and closing, rules still apply; candidates should stay on the
  screen.
- Google limits simultaneous script runs. Not load-tested with a full class.

## Testing

Automated tests for the script functions and the app behaviour, then one real
practice submission by the teacher before any exam.

## Left to the builder

Message wording beyond the confirmation line, file layout and polling code.
