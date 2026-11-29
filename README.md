# Zero-Install Exam Proctor

A zero-install, static HTTPS web proctoring wrapper (`index.html` + `setup.html` + `apps-script/Code.gs`) for Google Forms. Works on Android Chrome, iPhone/iPad Safari, and Windows/macOS Chrome & Edge with no APK sideloading or build step.

## 3-Step Teacher Quickstart

1. **Host Static Files on HTTPS:** Serve this repository (for example, via GitHub Pages or any static HTTPS host) and open `setup.html`.
2. **Connect Google Sheet & Gmail Alerts (Optional, 1 Minute):**
   - Open your Google Form's **Responses -> View in Sheets** spreadsheet -> **Extensions -> Apps Script**.
   - Paste the script from `apps-script/Code.gs` (or click **Copy Apps Script** in `setup.html`).
   - Run `authorizeEmailAlerts()` once in the Apps Script editor to grant `MailApp` permission, then **Deploy -> New deployment -> Web app** (*Who has access: Anyone*) and paste the Web App URL into `setup.html`.
   - To close the exam automatically after submission, also run `installSubmitTrigger()` once before deploying. The form needs a question named like **REG Number** or **Roll No**. If the web app already exists, publish a **New version** under **Deploy -> Manage deployments**.
3. **Generate & Share Encrypted Exam Link:**
   - Enter your Exam Title, full `https://docs.google.com/forms/d/e/.../viewform` URL, Exam Access Key (announced at exam start), Teacher Unlock Key, Max Strikes, Violation Mode, and Allowed Devices.
   - Share the generated `index.html?exam=...` link with students. Use the **Forensic Stealth Watermark Decoder** in `setup.html` to amplify leaked screenshots if needed.

## Security & Proctoring Layers

- **AES-256-GCM Encrypted Exam Envelope:** Exam URL and webhook URL remain encrypted until the student enters the Exam Access Key. The teacher key, strike limit and modes are sealed to it, so a link with those edited does not open (links made before this seal still open and stay editable). Someone who knows the Exam Access Key can still build a different link of their own.
- **Environment & Anti-AI Guards:** Blocks `navigator.webdriver` automation, in-app WebViews (`WhatsApp`, `Instagram`, `Claude`, `; wv`), external monitors (`screen.isExtended`), desktop side-panel/split-view squeezes, duplicate tabs (`BroadcastChannel`), and extension DOM injections (`MutationObserver`).
- **Webcam & Mic Liveness:** Rejects virtual cameras (`OBS`, `ManyCam`, `Snap Camera`, `fake_device`), flags covered lenses and sustained speech spikes, and attaches optional low-res JPEG snapshots to strike/lockout alerts.
- **3-Layer Click-Through Stealth Overlays:** Chromatic blue-channel candidate watermark (`#stealth-watermark-layer`), AI academic-integrity canary (`#ai-canary-layer`), and sub-pixel Moire shield (`#moire-shield-layer`) protected by a self-healing `MutationObserver`.
- **Student Login (Class List):** Paste your class list (Roll Number + Name, one per line, straight from Excel/Sheets) into `setup.html`. Only listed name + roll number pairs can start the exam; capitals, extra spaces and dots are ignored. Names are stored only as salted hashes inside the encrypted link. Leave it empty to allow anyone.
- **No Google Sign-In Inside the Paper:** Leave *Limit to 1 response*, *Verified email* and *Restrict to organization* off in Google Forms. The paper runs in an embedded frame on `docs.google.com`, i.e. in a third-party context, so it can never reuse a sign-in a candidate made in another tab — and Google's sign-in page refuses to load in a frame (`X-Frame-Options: DENY`). A form that demands sign-in asks the candidate to sign in again and cannot be answered on iPhone, iPad or Firefox at all. Single use is enforced instead by the class list, `Proctor_Claims` and the submission check. An examiner who still needs the Google sign-in step can tick **This paper requires students to sign in to Google**; the student page then blocks iOS, Firefox and cookies-off browsers up front with a plain explanation.
- **Exempt Google Sign-In Pause:** A sign-in detour happens on `accounts.google.com`, outside the page and inside a frame whose address cannot be read, so on a sign-in paper the candidate opens it with the top-bar **Sign in to Google** button. That opens up to two pauses of 90 seconds each; while a pause runs nothing is counted as a strike, no malpractice alert is e-mailed, and the fullscreen warning stays quiet. Each pause writes one `GOOGLE_SIGNIN` row to `Proctor_Events` so the invigilator can see it. `Proctor_Summary` keeps the real `LatestReason`, so a pause never looks like a violation, and pressing **I am back** ends the pause immediately.
- **Single-Use Claims & Invigilator Resume:** Each roll number is claimed once per exam (`Proctor_Claims` sheet). After a crash, reload, or device change, the invigilator types the Teacher Unlock Key into **Invigilator Resume Key** to re-admit the candidate (logged as `RESUME`). To free a roll number manually, delete its rows from `Proctor_Submissions`, `Proctor_Claims`, `Proctor_Summary` and `Proctor_Events`.
- **Close on Submission:** While an exam runs, the page asks the Apps Script every 15 seconds whether that roll number has submitted. It also checks a few seconds after the form changes page. On a yes it switches off the camera, microphone, monitoring and copy blocking, and shows only "Your response has been recorded", also after a reload. If the check cannot connect, use **View Score** with the Teacher Unlock Key.
- **Answer-Preserving Lockout:** Hard lockout hides `#exam-iframe` strictly via CSS (`visibility: hidden; pointer-events: none`) so student answers inside Google Forms survive Teacher Unlock.

## Running Tests

Requires Node.js 24+ (zero npm dependencies):

```bash
npm test
```
