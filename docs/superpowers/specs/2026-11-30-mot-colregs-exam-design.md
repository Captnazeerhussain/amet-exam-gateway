# MOT Deck Cadet Oral Exam — COLREGs Part C Dual-Screen App Design Specification

**Date:** 2026-11-30
**Status:** Draft for User Review
**Target Platforms:** Windows/macOS Chrome & Edge (primary HDMI dual-monitor setup), Firefox/Safari (movable popup fallback)

---

## 1. Goal & Scope

Build a zero-install, dual-screen MOT (Ministry of Transport / Mercantile Marine Department) oral examination application for Deck Cadets inside the existing repository (`mot-exam.html` + `mot-display.html`), focused strictly on **COLREGs 1972 Part C — Lights and Shapes (Rules 20 to 31)**.

1. **Screen 1 — Examiner Control Console (`mot-exam.html`):**
   - Runs on the examiner's laptop display.
   - Provides a fast 3-pane drill-down: **Rule (Rules 20–31)** -> **Vessel Scenario** -> **Visual Sub-Option (`Lights`, `Shapes`, `USCG Flash Card`, `North P&I Card`)**.
   - Includes aspect selectors (`Bow`, `Port`, `Starboard`, `Stern`) for `Lights`, live HDMI TV connection status, a mini live preview of what is currently shown on the TV, a **"Clear / Blackout TV"** button, and drag-and-drop / file-picker custom image overrides for `USCG Flash Card` and `North P&I Card` slots.
2. **Screen 2 — Cadet HDMI TV Display (`mot-display.html`):**
   - Opens as a chromeless popup window automatically positioned onto the connected secondary HDMI TV via Chrome/Edge's Multi-Screen Window Management API (`window.getScreenDetails()`), falling back to a standard movable popup window when single-screen or permission-declined.
   - Operates in **Strict Exam Mode**: between selections it renders a pure dark matte standby screen (`#05080f`), and upon selection pops up **only** the visual light configuration, dayshape, USCG card graphic, or North P&I bridge-window card — **zero rule numbers, zero vessel titles, zero aspect labels, and zero answer clues**.

---

## 2. Global Constraints

- **Runtime & Language:** Vanilla ES2022 Modules (`"type": "module"` in `package.json`), zero runtime npm dependencies, runnable directly over static HTTPS (GitHub Pages), `http://127.0.0.1:8420`, or local HTTP server, and testable directly in Node.js 24 (`npm test` -> `node --test tests/*.test.js`).
- **Isolation from Written-Exam Proctor:** Lives alongside `index.html` and `setup.html` under `mot-exam.html`, `mot-display.html`, `styles/mot.css`, and `src/mot/*` without modifying existing proctoring behavior or breaking existing tests.
- **Strict Zero-Leak TV Output:** Rendered HTML/SVG inside `mot-display.html` must never include text nodes, `<title>` leaks, or visible labels naming the rule (`Rule 20`–`Rule 31`), vessel category (`Power-driven`, `Trawler`, `Pilot`, `NUC`, `RAM`, `CBD`, `Aground`, `Minesweeper`, `Seaplane`, `WIG`), or viewing aspect (`Bow`, `Port`, `Starboard`, `Stern`).
- **4K HDMI TV Clarity:** All built-in visuals render via crisp scalable vector graphics (`<svg viewBox="0 0 1600 1000">`) with CSS radial glows and keyframe animations for flashing lights so visuals remain razor-sharp on large 1080p/4K HDMI televisions.

---

## 3. Architecture & File Layout

```text
exam-proctor/
├── mot-exam.html                    # Screen 1: Examiner Control Console (Laptop)
├── mot-display.html                 # Screen 2: Cadet HDMI TV Popup Display
├── styles/
│   └── mot.css                      # Maritime dark-bridge console + pure-black TV popup styles
├── src/
│   └── mot/
│       ├── part-c-catalog.js        # Rules 20–31 structured catalog, scenarios & light/shape geometry
│       ├── display-bridge.js        # getScreenDetails() HDMI launcher + BroadcastChannel/storage sync + heartbeat
│       ├── visual-renderer.js       # Pure SVG renderers for Lights, Shapes, USCG Card & North P&I Card
│       ├── custom-cards-store.js    # IndexedDB store (with in-memory fallback) for custom card images
│       ├── examiner-app.js          # Screen 1 DOM controller
│       └── tv-display-app.js        # Screen 2 DOM controller
└── tests/
    ├── mot-catalog.test.js          # Verifies Rules 20–31 completeness & schema validity
    ├── mot-renderer-strict.test.js  # Verifies 4 visual modes & strict zero-text-leak guarantee
    ├── mot-display-bridge.test.js   # Verifies HDMI screen targeting, BroadcastChannel sync & heartbeat
    └── mot-ui-integration.test.js   # Verifies end-to-end Examiner selection -> TV popup & clear flow
```

---

## 4. COLREGs Part C Catalog Coverage (`src/mot/part-c-catalog.js`)

The catalog exports `PART_C_RULES` covering all 12 rules of Part C (`Rule 20` through `Rule 31`) and helper lookups `getRuleByNumber(ruleNumber)` and `getScenarioById(scenarioId)`:

| Rule | Title | Included Vessel Scenarios |
|------|-------|---------------------------|
| **Rule 20** | Application | `r20-night-vs-day` (Night navigation lights vs Daylight shapes applicability visual) |
| **Rule 21** | Definitions (Arcs of Visibility) | `r21-masthead-arc` (225° white), `r21-sidelights-arc` (112.5° port red / starboard green), `r21-stern-towing-arc` (135° white stern / yellow towing), `r21-allround-flashing` (360° all-round & ≥120 fl/min flashing) |
| **Rule 22** | Visibility of Lights | `r22-50m-plus` (Vessel ≥50m light positions), `r22-12m-to-50m` (Vessel ≥12m and <50m), `r22-under-12m` (Vessel <12m), `r22-submerged-tow` (Inconspicuous partly submerged object) |
| **Rule 23** | Power-Driven Vessels Underway | `r23-pdv-50m-plus` (≥50m underway), `r23-pdv-under-50m` (<50m underway), `r23-pdv-under-12m` (<12m combined lantern + all-round white), `r23-pdv-under-7m` (<7m, ≤7 kts all-round white), `r23-acv-nondisplacement` (Air-cushion vessel non-displacement mode with flashing yellow), `r23-wig-flight` (WIG craft taking off/landing/in flight with high-intensity flashing red) |
| **Rule 24** | Towing and Pushing | `r24-tow-under50-le200` (<50m towing astern, tow ≤200m), `r24-tow-under50-gt200` (<50m towing astern, tow >200m + diamond), `r24-tow-50plus-le200` (≥50m towing astern, tow ≤200m), `r24-tow-50plus-gt200` (≥50m towing astern, tow >200m + diamond), `r24-pushing-or-alongside` (Pushing ahead / towing alongside <50m & ≥50m), `r24-vessel-pushed-ahead` (Vessel being pushed ahead / towed alongside), `r24-vessel-towed` (Vessel being towed >200m + diamond), `r24-dracone-submerged` (Inconspicuous partly submerged vessel/object being towed) |
| **Rule 25** | Sailing Vessels Underway & Vessels Under Oars | `r25-sailing-standard` (Sailing underway sidelights + sternlight), `r25-sailing-tricolour` (Sailing <20m combined masthead tricolour lantern), `r25-sailing-optional-mast` (Sailing underway with optional red-over-green all-round masthead lights), `r25-under-7m-oars` (Sailing <7m / vessel under oars electric torch), `r25-motor-sailing` (Propelled by sail and machinery — conical shape apex downwards by day, PDV lights by night) |
| **Rule 26** | Fishing Vessels | `r26-trawler-under50-way` (Trawling <50m making way, G-W + sidelights/stern), `r26-trawler-50plus-way` (Trawling ≥50m making way, G-W + aft masthead + sidelights/stern), `r26-trawler-stopped` (Trawling underway not making way, G-W only), `r26-fishing-way` (Fishing other than trawling making way, R-W + sidelights/stern), `r26-fishing-stopped` (Fishing other than trawling stopped, R-W only), `r26-fishing-gear-gt150` (Fishing with outlying gear >150m — additional all-round white + cone apex upwards), `r26-annex2-shooting` (Trawler shooting nets W-W), `r26-annex2-hauling` (Trawler hauling nets W-R), `r26-annex2-fast` (Trawler gear fast on obstruction R-R), `r26-annex2-purse-seiner` (Purse seiner hampered by gear — alternating flashing yellow Y-Y) |
| **Rule 27** | Vessels Not Under Command or Restricted in Ability to Manoeuvre | `r27-nuc-way` (NUC making way — R-R + sidelights/stern, 2 balls), `r27-nuc-stopped` (NUC not making way — R-R only, 2 balls), `r27-ram-50plus-way` (RAM ≥50m making way — R-W-R + mastheads/sidelights/stern, ball-diamond-ball), `r27-ram-stopped` (RAM not making way — R-W-R only, ball-diamond-ball), `r27-ram-anchor` (RAM ≥50m at anchor — R-W-R + anchor lights/ball), `r27-ram-towing` (RAM towing >200m unable to deviate — towing lights + R-W-R, diamond + ball-diamond-ball), `r27-dredger-way` (Dredging/underwater ops making way with obstruction R-R / 2 balls & clear side G-G / 2 diamonds), `r27-diving-small` (Diving ops small vessel — R-W-R + rigid replica Flag "A"), `r27-minesweeper` (Mineclearance vessel — 3 all-round green lights / 3 black balls in cross) |
| **Rule 28** | Vessels Constrained by their Draught | `r28-cbd-50plus` (CBD ≥50m underway — PDV lights + 3 all-round red lights / black cylinder), `r28-cbd-under50` (CBD <50m underway — PDV <50m lights + 3 all-round red lights / black cylinder) |
| **Rule 29** | Pilot Vessels | `r29-pilot-way` (Pilot vessel underway making way — W-R + sidelights/stern), `r29-pilot-stopped` (Pilot vessel underway not making way — W-R only), `r29-pilot-anchor` (Pilot vessel at anchor — W-R + anchor light(s) / anchor ball) |
| **Rule 30** | Anchored Vessels & Vessels Aground | `r30-anchor-under50` (Vessel <50m at anchor — single all-round white, 1 ball), `r30-anchor-50plus` (Vessel ≥50m at anchor — forward higher white + aft lower white, 1 ball), `r30-anchor-100plus` (Vessel ≥100m at anchor — anchor lights + working deck illumination), `r30-aground-under50` (Vessel <50m aground — anchor light + R-R, 3 balls), `r30-aground-50plus` (Vessel ≥50m aground — fore/aft anchor lights + R-R, 3 balls) |
| **Rule 31** | Seaplanes | `r31-seaplane-underway` (Seaplane underway on water — masthead + wide wingtip sidelights + sternlight), `r31-seaplane-anchor` (Seaplane at anchor on water — all-round white + wingtip white lights where >50m span) |

### Scenario Schema

Each scenario object in `PART_C_RULES` conforms to:

```js
{
  id: 'r23-pdv-50m-plus',
  ruleNumber: 23,
  title: 'Power-driven vessel ≥ 50m underway (making way)',
  examinerNotes: '2 masthead lights (aft higher), sidelights, sternlight. Visibility: Masthead 6 NM, others 3 NM.',
  supportedModes: ['lights', 'shapes', 'uscg-card', 'north-card'],
  supportedAspects: ['bow', 'port', 'starboard', 'stern'], // used when mode === 'lights' or 'north-card'
  lightsByAspect: {
    bow: [/* { x, y, color, size, flash } */],
    port: [/* ... */],
    starboard: [/* ... */],
    stern: [/* ... */]
  },
  dayShapes: [/* { type: 'ball' | 'diamond' | 'cone-down' | 'cone-up' | 'cylinder' | 'double-cone' | 'flag-a', x, y } */],
  vesselProfile: 'cargo' | 'tug' | 'trawler' | 'sailing' | 'pilot' | 'acv' | 'wig' | 'seaplane' | 'barge' | 'dredger' | 'minesweeper' | 'arc-diagram'
}
```

---

## 5. Module Interfaces & Data Contracts

### 5.1 `src/mot/display-bridge.js`

Manages opening the HDMI TV window and bidirectional state synchronization between `mot-exam.html` and `mot-display.html`.

- **Channel Name:** `'mot-colregs-v1'`
- **Message Protocol:**
  - `SHOW_VISUAL`: `{ type: 'SHOW_VISUAL', payload: { scenarioId: string, mode: 'lights' | 'shapes' | 'uscg-card' | 'north-card', aspect: 'bow' | 'port' | 'starboard' | 'stern', customImageDataUrl: string | null }, sentAt: number }`
  - `CLEAR_DISPLAY`: `{ type: 'CLEAR_DISPLAY', sentAt: number }`
  - `PING`: `{ type: 'PING', sentAt: number }` (sent by Examiner every `2000ms` and on demand)
  - `PONG`: `{ type: 'PONG', sentAt: number }` (returned immediately by TV Display)
  - `HELLO`: `{ type: 'HELLO', sentAt: number }` (sent by TV Display when opened/reloaded so Examiner immediately re-pushes active state if any)
- **Exported Functions:**
  - `selectSecondaryScreen(screenDetails): ScreenDetailed | null` — Pure helper that picks the first screen where `!s.isPrimary` (or `s !== screenDetails.currentScreen`), returning `null` if only one display exists.
  - `buildPopupFeatures(targetScreen): string` — Builds `popup=yes,left=...,top=...,width=...,height=...` feature string for `window.open`.
  - `createExaminerBridge(options)` — Returns `{ openTvDisplay(), showVisual(state), clearDisplay(), getStatus(), destroy() }`.
  - `createTvReceiver(options)` — Listens on `BroadcastChannel` + `window.addEventListener('storage', ...)` fallback, replies `PONG` to `PING`, emits `HELLO` on boot, and invokes `onShowVisual(payload)` / `onClear()`.

### 5.2 `src/mot/visual-renderer.js`

Pure, deterministic SVG generator with zero DOM side effects so it runs identically in browser and Node.js tests:

- `renderVisualSvg(scenario, options: { mode: 'lights' | 'shapes' | 'uscg-card' | 'north-card', aspect?: 'bow' | 'port' | 'starboard' | 'stern', customImageDataUrl?: string | null }): string`
  - **`mode === 'lights'`**: Renders `<svg viewBox="0 0 1600 1000">` deep-night sky & subtle dark water horizon with glowing navigation lights (`white`, `red`, `green`, `yellow`) and CSS flash animations (`flash-120`, `flash-alt-a`, `flash-alt-b`), with **no vessel silhouette** and **no text**. For Rule 21 arc scenarios, renders unlabelled colored light-sector geometry from top-down view (without degree numbers or light names).
  - **`mode === 'shapes'`**: Renders `<svg viewBox="0 0 1600 1000">` daylight maritime sky/horizon with mast/yardarm rigging and exact black dayshapes (or rigid blue-white Flag "A" board for `r27-diving-small`, or clean daylight vessel profile when no special dayshape is prescribed under Rule 23), with **no text**.
  - **`mode === 'uscg-card'`**: If `customImageDataUrl` is present, renders full-bleed `<img>` inside the card popup frame; otherwise renders a crisp 4K vector USCG 3x5 visual card layout (left dark inset panels showing unlabelled multi-aspect light patterns + right dusk vessel silhouette + top-right dayshape inset) with **zero text or card numbers**.
  - **`mode === 'north-card'`**: If `customImageDataUrl` is present, renders full-bleed `<img>`; otherwise renders a North P&I–inspired wheelhouse bridge-window lookout perspective framing the target vessel on the horizon (showing its night lights or daylight shapes according to the scenario) with **zero text**.

### 5.3 `src/mot/custom-cards-store.js`

Allows examiners to attach custom image overrides (PNG, JPEG, WebP up to 10 MB) for any scenario's `uscg-card` or `north-card` slot:

- Key format: `${scenarioId}::${mode}`
- Uses `IndexedDB` (`mot_custom_cards_v1`) in browsers and falls back transparently to an in-memory `Map` when `indexedDB` is unavailable (such as Node unit tests or restricted private windows).
- Exports `saveCustomCard(scenarioId, mode, dataUrl)`, `getCustomCard(scenarioId, mode)`, `removeCustomCard(scenarioId, mode)`, `listCustomCardKeys()`.

---

## 6. User Interface & Error Handling

### 6.1 Examiner Console (`mot-exam.html`)
- **Top Header Bar:**
  - App title (`MOT Oral Exam — COLREGs Part C`), live connection pill (`HDMI TV: Disconnected` / `HDMI TV: Live on Secondary Screen` / `HDMI TV: Live Window`), **"Connect HDMI TV"** button, and red **"Clear TV"** button (`Esc` keyboard shortcut also clears TV).
- **3-Column Workspace:**
  1. **Rules Column (Rules 20–31):** Search input + 12 rule buttons showing rule number & short name.
  2. **Vessel Scenarios Column:** Cards for each vessel configuration under the active rule, showing Examiner-only quick reference notes (official light/shape summary & visibility ranges).
  3. **Display Trigger & Preview Column:**
     - Aspect selector pills (`Bow`, `Port`, `Starboard`, `Stern`).
     - 4 large Push-to-TV buttons: **Lights**, **Day Shapes**, **USCG Flash Card**, **North P&I Card** (clicking immediately pops the visual onto Screen 2).
     - Small **"Upload Custom Image"** / **"Reset"** link beneath `USCG Flash Card` and `North P&I Card`.
     - Live 16:10 mini-monitor showing the exact visual currently displayed on the HDMI TV (or `"Standby — Blank Screen"`).

### 6.2 Cadet HDMI TV Display (`mot-display.html`)
- Full-viewport `#05080f` background, `overflow: hidden`, cursor auto-hidden after 2 seconds of inactivity.
- Centered popup stage (`#tv-popup-stage`) with subtle dark elevation frame when active, hidden completely on `CLEAR_DISPLAY` or initial load.
- **Double-click anywhere** on `mot-display.html` toggles native browser Fullscreen (`document.documentElement.requestFullscreen()`).
- Zero text, zero headers, zero scrollbars, and neutral `<title>Display</title>` so even non-fullscreen window title bars reveal nothing about the rule or vessel.

### 6.3 Error & Edge-Case Handling
- **Popup Blocked:** If `window.open` returns `null`, `mot-exam.html` displays a clear actionable alert banner explaining how to allow popups for the origin.
- **Multi-Screen Permission Denied / Unsupported Browser:** Catches `getScreenDetails()` rejection silently and falls back to `window.open('mot-display.html', 'mot_tv_display', 'popup=yes,width=1280,height=800')` with a one-line tip: *"Drag the Display window onto your HDMI TV and double-click it for Fullscreen."*
- **Invalid Custom File Upload:** Rejects non-image MIME types or files `> 10 MB` with an inline error message on the Examiner Console without affecting the TV display.

---

## 7. Testing Strategy (`npm test`)

All new tests use Node.js 24's built-in `node:test` and `node:assert/strict` runners alongside the existing test suite:

1. **`tests/mot-catalog.test.js`**:
   - Verifies all 12 rules (`20` through `31`) exist in order, scenario IDs are globally unique, and every scenario defines valid `supportedModes`, `lightsByAspect`, and `dayShapes`.
2. **`tests/mot-renderer-strict.test.js`**:
   - Iterates over **every** scenario × **every** supported mode (`lights`, `shapes`, `uscg-card`, `north-card`) × **every** aspect (`bow`, `port`, `starboard`, `stern`) and asserts:
     - Output is non-empty valid `<svg` (or `<img>` wrapper when custom image is supplied).
     - Output contains **zero `<text` or `<title` elements**, produces **empty visible text** when tags/styles are stripped, and leaks **zero** rule numbers or vessel/aspect names in attributes (`aria-label`, `alt`, `data-*`).
3. **`tests/mot-display-bridge.test.js`**:
   - Tests `selectSecondaryScreen()` and `buildPopupFeatures()` for dual-monitor HDMI coordinate placement and single-screen fallback.
   - Tests `createExaminerBridge()` <-> `createTvReceiver()` message delivery (`SHOW_VISUAL`, `CLEAR_DISPLAY`), `PING`/`PONG` connection status, and `HELLO` reconnect state re-sync.
4. **`tests/mot-ui-integration.test.js`**:
   - Exercises the Examiner Console + TV Display controllers end-to-end: selecting Rule 23 -> selecting `<50m underway` -> clicking `Lights` / `Shapes` / `USCG Flash Card` / `North P&I Card` -> verifying TV popup renders and `Clear TV` blanks the TV screen.
