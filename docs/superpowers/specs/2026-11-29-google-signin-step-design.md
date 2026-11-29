# Google sign-in step before the exam

**Why:** the exam form can require Google sign-in. Candidates then met Google's
sign-in wall inside the exam, and trying to sign in there cost strikes.

**Approaches considered**

1. Form requires no sign-in (recommended, no app change). Not chosen by the owner.
2. Sign-in step before the exam starts, confirmed by the candidate. **Chosen.**
3. Real Google sign-in inside the app (needs a Google client ID). Proves identity to
   the app, but still does not guarantee the embedded form sees the sign-in.

**Design**

- On the last check-in screen, above the confirmation box: a "Sign in to Google"
  link (opens in a new tab) and a box "I have signed in to Google in this browser".
- The box stays disabled until the link has been opened. "Begin exam" is refused
  until the box is ticked. Monitoring starts only at "Begin exam", so signing in
  costs no strikes.
- The link never carries the form address, so questions cannot be opened early.
- Teacher reset clears the step. The reset panel has a "Sign out of Google" link for
  shared computers.

**Limits**

- The app cannot check that the sign-in happened.
- Browsers that block third-party cookies (including Incognito and, possibly, Guest
  windows) can still show the sign-in wall. Needs a test on a real laptop and phone.

**Not included:** closing the form automatically after submission. The setup page
checklist still advises no sign-in settings until this step is proven on real devices.

---

# Superseded on 2026-11-29: the step cannot work

**What the field reported:** a candidate signed in through this step, ticked the box,
started the exam — and the embedded Google Form asked them to sign in again.

**Root cause.** The sign-in happens in a *top-level tab*
(`accounts.google.com/ServiceLogin?continue=…`), but the paper is loaded by
`normalizeGoogleFormUrl` into `<iframe id="exam-iframe">` on `docs.google.com`, inside a
page served from another origin. The form therefore runs in a **third-party context**, so:

1. Browsers that block or partition third-party storage (Safari and every iOS browser,
   Firefox, Brave, Incognito/InPrivate, "Block third-party cookies", school-managed
   policies) never let `docs.google.com` see the top-level session cookie, so the form
   renders signed out.
2. Google's sign-in page cannot rescue it: it answers with
   `X-Frame-Options: DENY` and `Cross-Origin-Resource-Policy: same-site`, so it can never
   render inside the frame the candidate is looking at.

Chrome kept third-party cookies (Google cancelled the 2025 deprecation), which is why the
step appears to work on a default desktop Chrome and fails everywhere else — worst of all
on iPhone, where every browser is WebKit and no workaround exists.

**Decision.** A paper must not require Google sign-in. The step is now opt-in, driven by
the sealed `requiresSignIn` header flag:

- Off (new default, and for every link issued before the flag existed): the step is not
  shown at all, so nothing asks the candidate to sign in. The setup checklist tells the
  examiner to leave *Limit to 1 response*, *Verified email* and *Restrict to
  organization* off; the class list plus `Proctor_Claims` already identify the candidate
  and stop a second attempt.
- On: the step is shown, but `evaluateGoogleSignInInFrame` blocks Begin on iOS, Firefox
  and cookies-off browsers with a plain-language explanation, before monitoring starts, so
  a candidate is never dropped into a sign-in wall that cannot be satisfied.

The sign-in link also targets `continue=https://docs.google.com/` so any session created
covers the property the paper is actually served from.

## The exempt sign-in pause

Even with the gate, a browser can pass it and still show the wall (Chrome with third-party
cookies switched off looks exactly like Chrome with them on), so the exam needs a way to
not punish a real detour.

The pause is opened by the candidate with the top-bar **Sign in to Google** button that
only a sign-in paper shows, because the frame is cross-origin and its address cannot be
read — an automatic trigger would also fire on every form page change and hand out free
unmonitored windows.

- `SIGN_IN_GRACE_MS` = 90 s, `SIGN_IN_GRACE_MAX_ATTEMPTS` = 2 per session, reset by a new
  exam or the invigilator re-exam clear.
- Inside the pause `evaluateTick` returns a clean tick and `recordViolationAndNotify`
  (the single choke point for every strike path) refuses to count, so no `STRIKE`/`LOCKOUT`
  event reaches the webhook and no Gmail alert is raised. The fullscreen freeze warning
  stays quiet too.
- Each granted pause enqueues exactly one informational `GOOGLE_SIGNIN` event.
  `Code.gs` treats it as informational (`INFORMATIONAL_EVENTS_`): it writes the row, never
  e-mails, and never promotes it to `LatestReason`.
- Everything outside the pause — including the first violation after it expires — is
  counted and alerted exactly as before.
