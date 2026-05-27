# App Review — 2026-05-26

Second full sweep of all 40 apps, rendered via the testbed and reviewed by Gemini 3 Flash. Follows up on `docs/app-review-2026-05-25.md`. Raw per-app outputs: `/tmp/app-review-2026-05-26/{app}.txt`; rendered PNGs at `/tmp/app-review-2026-05-26/{app}.png` (600×755, env.h actual).

**Method:** for each app spec the testbed renders the first frame to PNG, then each PNG is sent to Gemini with the same prompt template. Loading/Scanning states for `gallery`, `sms`, `sound`, `wifi`, `map` are testbed artifacts (timers don't tick in a single-frame render) and are noted but not flagged.

---

## Reviewer filters (recurring noise, discount unless extreme)

- **"Touch target <60px"** on the `< Back` chevron or in-row toggles — most are >40px and the device has a real QWERTY keyboard, so escape works without touch. Only flag when the control is truly the only path and clearly <30px.
- **"Hairline borders"** on input fields, list dividers, button outlines — these are `RULE=3` lines already; the model can't tell e-ink rendering ahead of time. Only flag when the line is verifiably 1px (most `strokeRect` calls use the default 1px and could plausibly be bumped).
- **"Back button misaligned with title"** — boilerplate noise from `drawHeader`; the title is intentionally vertically centered in a different metric than the chevron, looks fine on device.
- **"Loading…/Scanning…"** in apps that depend on async work (`gallery`, `sms`, `sound`, `wifi`, `map`, `phone`, `recorder`) — testbed renders one frame; the timer that drives the scan never fires. Verify on device, then flag if still stuck.
- **Keyboard hints** (`[Space]`, `[Enter]`, `[R]`, `Type then Enter to add…`) — valid on this device, keep.

---

## New real issues

### chess — `apps/games/card/../chess@full/index.js`
- "New Game" button overlaps the "Enter:" prompt text near y≈900–910; the input field below also clips the prompt.

### battleship — `apps/games/board/battleship@full/index.js`
- "Enemy Ocean" label collides with the `A B C…` column headers around y≈110.
- Same collision for "Your Fleet" around y≈520.

### calendar — `apps/productivity/calendar@full/index.js`
- Header highlights May 26 as today but the agenda strip at y≈740 is still locked to "Monday, May 25" — selected-day vs today-day desync. Probably an init-time `selectedDate` that doesn't refresh.

### email — `apps/communication/email@full/index.js`
- "Setup" button in the top-right (y≈30) overlaps the header divider rule.

### multi-counter — `apps/productivity/multi_counter@full/index.js`
- "Multi Counter" title is not centered — shifted noticeably right of midline (likely off-by `back_btn` width).

### reader — `apps/media/reader@full/index.js`
- Row dividers (y≈200, 285, 370, 455) cut through the descenders of the secondary text labels ("Built-in sample", "books"). Add `+ GAP` before the rule or reduce row height.

### settings / sysinfo — `apps/system/{settings,sysinfo}@full/index.js`
- Both report the display as "600 × 800" in the Device section. Actual `env.h` is 755 (status bar / nav inset eaten). Source the value from `env.w`/`env.h` instead of a hardcoded string.

### solitaire — `apps/games/card/solitaire@full/index.js`
- ~~"Tofu" boxes (□) inside card faces and foundation slots~~ **fixed in `f9baba1`** — root cause was a single-level font fallback chain; suits (U+2660–2666) live in `NotoSansSymbols-Regular-Subsetted2.ttf` which was never consulted. `font.c` now walks a multi-step chain (Subsetted → Subsetted2) and resolves the glyph. Side benefit: weather (☀ ☁), bolt (⚡), anchor (⚓), and the empty checkbox (☐) now also render across all apps.
- "24" overlaps the draw-pile stipple at y≈160 (still pending).

### typingrpg — `apps/games/adventure/typingrpg@full/index.js`
- "(need Xg)" requirement text clips through the right border of the three shop buttons (y≈210–410).
- WPM / Accuracy footer row doesn't line up vertically with HP/ATK/Lv row (y≈710).

### wordchain — `apps/games/puzzle/wordchain@full/index.js`
- "Easy (3)" tab label is vertically clipped at y≈145 — black tab container is too short for the text cell.
- Letter row at y≈375 has only 2 of the 3 expected boxes; one slot missing/never drawn.

### paperciv — `apps/games/adventure/paperciv@full/index.js`
- Divider/map at y≈145 overruns into the top navigation row ("Tech", "City"…); status text "T1 G:10…" becomes hard to read.
- Tight cramping between "Settler"/"Plains" labels and the divider at y≈760.

### simcity — `apps/games/strategy/simcity@full/index.js`
- "ROAD" label at bottom-left (y≈740) is vertically clipped by the screen edge.
- Disconnected road segments at y≈680 — visual not a real bug.

### ime_test — `apps/dev/ime_test@full/index.js`
- Raw variable names `env.input.text last` / `env.input.key last` shown to the user (y≈210–240). Acceptable for a dev tool, but worth labeling more friendly ("Last text:", "Last key:").

### weather — `apps/internet/weather@full/index.js`
- "7-DAY FORECAST" header but only 5 days drawn in the visible band. The row-sizing math in the recent fix (`numDays`, `rowH`) may break the last 2 days off the bottom on some city payloads. Verify and increase the reserved band or drop the header to "FORECAST".

### clock (POMO) — `apps/time/clock@full/index.js`
- Progress bar at y≈845 is still a 1px line stroke; my 2026-05-25 fix added the always-visible baseline fill but left `strokeRect` at default 1px. Bump to 2–3px or wrap with `setLineWidth(2)`.

---

## Confirmed clean (no new issues)

`browser`, `camera`, `claude`, `contacts`, `converter`, `dictionary`, `files`, `flashlight`, `habits`, `minesweeper`, `music`, `notes`, `phone`, `roguelike`, `stopwatch`, `terminal`, `todo` — Gemini flagged only filtered noise (hairlines, touch targets, dead space already known).

**Habits**: 2026-05-25 right-edge crowding fix landed; only the standard touch-target template was flagged.

**Stopwatch**: lap list still missing (known, tracked).

---

## Testbed artifacts (verify on device, not flagged here)

- `gallery` — "Scanning for images…"
- `sms` — "Loading messages…"
- `sound` — "Loading audio settings…"
- `wifi` — "Loading…"
- `phone` — "Loading call log…"
- `recorder` — "Scanning…"
- `map` — blank viewport (no tiles fetched)

If any of these still appears stuck after launching the app live, it's a real bug (timer / async path).

---

## Remaining (carry-over from 2026-05-25)

- **stopwatch** — lap list feature
- **Makefile `make push`** — silently skips files, not investigated yet
- The 7 testbed-artifact apps above need live verification

---

## Cross-cutting

- **Hardcoded display dimensions** appear in at least `settings` and `sysinfo` ("600 × 800") and don't match real `env.h=755`. Audit other apps for `800` literals.
- **Default `setLineWidth(1)`** for `strokeRect` is hard to read on e-ink in several apps (alarm "+ NEW ALARM", todo input, clock progress bar). Stdlib could expose a `THICK_LINE = 2` constant and `drawTextField`/`drawButton` could use it.
- **Solitaire suit glyphs** depend on font support for `♠♣♥♦` (U+2660–2666); current renderer is ASCII-only. Either ship a font with the suits or render them as small filled shapes (already done for weather icons — same pattern would work).
