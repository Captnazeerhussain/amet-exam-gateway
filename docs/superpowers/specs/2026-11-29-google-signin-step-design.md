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
