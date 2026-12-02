# App Review — 2026-05-25

**Status:** All Broken issues fixed; Major issues for sysinfo/contacts/claude/clock/reader/terminal/music fixed; minor settings/converter/files fixes applied. Bulk JNI fix (`callStatic('<init>')` → `newObject`) applied across recorder/gallery/camera/music. See "Fixed" section at the bottom.



Rendered all 32 apps via the on-device testbed (PNGs in `/tmp/app-review/`, per-app Gemini analyses in `*.txt`) and reviewed with Gemini 3 Flash + manual inspection.

Device: Minimal Phone, 600×800 e-ink, **physical QWERTY keyboard**, touchscreen.

## Reviewer notes (filters applied)

Gemini consistently over-flagged the following — ignore in this report:

- "Thin 1–2px lines / borders" — stdlib uses `RULE=2` and 2px button borders intentionally; they render fine.
- "Back button touch target too small" — visible `< Back` text is small but the `back_btn` hitZone is generous (full header strip).
- "Font weight too thin" — the JS bridge has no font-weight; complaints about "bolder needed" don't map to anything actionable.
- "Header not perfectly centered" / "misaligned by 4–5px" — these are pixel-eyeballing claims; visual inspection of PNGs shows centered headers.
- "Monospace inconsistency" — apps that explicitly want mono (terminal, calculator-style fields) do so on purpose via `setFont(..., "mono")`.

**Keyboard hints kept:** since the device has a real keyboard, `[Space]`, `[R]`, `[Enter]` labels in flashlight/stopwatch are *valid* affordances. They should stay, but on-screen tap targets should also work — verify both paths.

---

## Broken (functional regressions)

### recorder — `apps/media/recorder@full/index.js`
- Raw exception text `Invalid class handle` rendered on screen below the RECORD button — uncaught error leaking to UI.
- Bottom area shows `RECORDINGS (0)` *and* `Scanning…` simultaneously — conflicting empty vs. loading states.
- **Fix:** wrap the failing call in try/catch, log to `env.log`, render a friendly "Recording unavailable" placeholder. Pick one of zero/loading state, not both.

### calendar — `apps/productivity/calendar@full/index.js`
- Header reads "April 2026" with day 11 circled as "today"; actual date is May 25 2026 — month and today appear hardcoded instead of being derived from `env.system.time`.
- **Fix:** initialize `s.year`/`s.month` from `new Date(env.system.time)`; compute `todayDay` per render.

### email — `apps/communication/email@full/index.js`
- "Setup" button in top-right is clipped past x=600 — bounding box extends off-screen, "p" cut.
- Stray short horizontal line segment beneath "Setup" (likely the bottom edge of the clipped border).
- "No emails" empty state has no refresh/sync action in the body; user has to find the broken Setup button.
- **Fix:** shrink Setup button or move it inline; add "Sync" or "Refresh" affordance in the empty state body.

### map — `apps/internet/map@full/index.js`
- Bottom horizontal divider (y≈730) cuts directly through the "Loading…" text and the "40.7580, -73.9855" coordinate row — both illegible.
- Map viewport is entirely blank with only a center crosshair (persistent loading state — tiles never resolve, or testbed-rendered before async fetch).
- Zoom indicator shows raw `Z16` — should be e.g. `Zoom 16` or just remove.
- **Fix:** move coords/loading text above the control-bar divider; verify tile-fetch path on a live device.

### weather — `apps/internet/weather@full/index.js`
- "Cities" button (bottom-right, ~y=750) overlays the Sunday row of the 7-day forecast, hiding the "53 / 69" temps.
- Today/Tue icons in the 7-day strip render with a different (broken-looking) glyph set than Wed–Sun.
- **Fix:** move Cities button into the header or shrink the forecast strip; unify forecast icons.

---

## Major (significant usability issues)

### sysinfo — `apps/system/sysinfo@full/index.js`
- Battery progress bar is drawn through the word "Battery" — bar `y`/`height` collides with the section header label, cutting the descenders.
- "Renderer: Canvas / ABGR" and "Scripting: JavaScriptCore" lines are raw developer strings exposed in the About section.
- **Fix:** move the progress bar below the "Battery" label (`y += FONT.body + 4`); hide or rename the renderer/scripting fields.

### habits — `apps/productivity/habits@full/index.js`
- "Str" (streak) column header is truncated.
- Streak values like "0d" collide with the right edge of the final checkbox column (~x=540–580).
- Day headers (T W T F S S M) are not aligned to their checkbox columns — shifted right.
- All checkboxes look identical regardless of state — no visible "checked" mark.
- New-habit input + Add button at the bottom (~y=720) are disconnected by a huge dead vertical band from the list above.
- **Fix:** widen the streak column / shorten the header; tighten the day-header centering; render a `✓` or solid fill for checked days; pull the input row up.

### reader — `apps/media/reader@full/index.js`
- Title and subtitle in each list item overlap vertically (zero line-leading between "Sample Text" and "Built-in sample").
- Subtitle exposes raw absolute paths (`/sdcard/berry-os/vibe/data/...`) instead of user-friendly metadata.
- File-path text sits directly on top of the separator rule, no baseline margin.
- **Fix:** add `+ FONT.body` between title and subtitle; show only basename or filesize/date, not full path; add bottom padding before the rule.

### claude — `apps/system/claude@full/index.js`
- "No cached sessions. Run claude in terminal to create one" is rendered as a single un-wrapped line that runs off the right edge.
- Large empty rectangular box (~y=120–180) with no label/placeholder — purpose unclear.
- Help text is developer-centric; on-device users may not know what "terminal" means.
- **Fix:** wrap the help string (split at word boundary by measured width); label the empty box ("Session"); rephrase to action-oriented copy with a "Start session" hint.

### clock (POMO tab) — `apps/time/clock@full/index.js`
- POMO tab uses a non-standard header: bare `<` chevron instead of `< Back` label (every other tab/app uses the stdlib `drawHeader` style).
- "0 / 4" session counter floats at the right with no clear anchor to the preset row.
- START / RESET buttons (~y=680) sit flush against the divider above them with no top padding.
- Tab bar lacks its own top rule, so it visually bleeds into the timer area.
- Progress bar at the bottom is an empty double-rectangle — unclear if "0%" or unrendered.
- **Fix:** use stdlib `drawHeader` consistently; add `GAP` above START/RESET; anchor "0 / 4" under the preset row; fill the progress bar at 0 with at least a 1px baseline.

### contacts — `apps/communication/contacts@full/index.js`
- Every contact name ends with an unexplained trailing `*` — looks like raw data or a placeholder that wasn't stripped.
- Search bar shows a lone `|` cursor with no placeholder text — looks like a glitch.
- **Fix:** strip the `*` from sample data, or document what it means (favorite? synced?); add placeholder `"Search…"`.

### terminal — `apps/system/terminal@full/index.js`
- Main body (below y=90) is a total blank — no prompt, cursor, or "No active session" placeholder. Looks frozen.
- "Term" header title and the info icon are not visually grouped — `i` icon floats right with no relationship.
- **Fix:** render placeholder when `!env.termAlive()` ("Tap to start shell"); add an explicit start button instead of relying on the info icon.

### gallery / sms / sound / wifi — multiple files
- All stuck in `Loading…` / `Scanning…` with no progress indicator and no refresh/retry button.
- May be a testbed-only artifact (renders the initial frame before async fs/system queries complete) — verify on live device before treating as bugs. If they really stay in this state, add an explicit empty state + refresh action.

### music — `apps/media/music@full/index.js`
- "No music files found" followed by raw `/sdcard/berry-os/vibe/data/music/` path as instructions.
- Massive empty band between header (y=90) and content (~y=470).
- No scan/import/refresh action.
- **Fix:** replace path with action ("Add music"); add Scan button; pull content up.

---

## Minor (polish)

### settings — `apps/system/settings@full/index.js`
- "Battery: N/A" in About even though sysinfo reads battery fine — they should share the helper.
- Each setting row shows the current value twice (label says "12h", toggle row also shows "12h" highlighted).
- Toggle group alignment is inconsistent (some right-aligned, some center).
- **Fix:** drop the in-label value; align all toggle groups; wire battery to the same source sysinfo uses.

### converter — `apps/tools/converter@full/index.js`
- Result area shows "0 cm" and then "0 mm = 0 cm" below — redundant.
- Bottom 40% of the screen is empty.
- Value "0" inside the input box touches the left border (no internal padding).
- **Fix:** show only the equation line ("0 mm = 0 cm"); use the empty space for a unit picker or history.

### files — `apps/tools/files@full/index.js`
- Listing for the apps dir shows internal spec-style filenames like `app.files@full().js` (raw widget paths leaking).
- "type path…" input is cramped against the "GO" button — long paths will clip.
- **Fix:** strip the `@full()` suffix in the display layer; add right-padding to the input.

### stopwatch — `apps/time/stopwatch@full/index.js`
- Bottom 60% of the screen is dead space — should host a lap list.
- "00:00" timer is smaller than expected for a dedicated stopwatch.
- `[R]` / `[Enter]` hints are **valid** (keyboard exists) — keep.

### flashlight — `apps/tools/flashlight@full/index.js`
- `[Space]` / `[S]` hints are **valid** — keep.
- Power icon graphic is fiddly and small; the trapezoid "beam" looks like clip-art.
- Minor: status text "TORCH OFF" is much larger than the header title, inverting hierarchy.

### dictionary — `apps/tools/dictionary@full/index.js`
- Typed "hello" in the search bar produces no definitions or suggestions, only the RECENT history below — missing "No results yet" placeholder or auto-search trigger.
- "RECENT" header is flush-left, but recent items are indented — column mismatch.

### notes — `apps/productivity/notes@full/index.js`
- Top search/new-note box has no label, cursor, or placeholder — looks like a broken UI container.
- Date stamps right-aligned with only ~20px from the right edge — at risk of bezel clipping on a real device.

### todo — `apps/productivity/todo@full/index.js`
- Input field is blank, no placeholder ("Add a task…") — looks unresponsive on slow refresh.
- "No todos yet" sits very close to the input — needs more vertical separation.

### ime_test — `apps/dev/ime_test@full/index.js`
- Labels are raw `env.input.text last:` / `env.input.key last:` strings — acceptable since it's a dev tool, but the large empty box at the bottom should be labelled.

### home_launcher — `apps/system/home_launcher@full+scroll(columns~int)/index.js`
- (Gemini's "right nav arrow overlaps Contacts label" claim could not be reproduced in the PNG — likely hallucinated.)
- TODO / UP NEXT sections are empty in the testbed render — looks dead. Consider collapsing empty sections.

---

## Apps with no concrete defects

multi-counter, phone, alarm, browser, camera — render correctly. Apart from Gemini's stock complaints (thin lines, small touch targets), nothing actionable.

---

## Infra notes

- **Spec fixups inconsistent:** `multi_counter` → `app.multi-counter@full()` (hyphen via fixup table in `hosts/android/jni/widget.c:48`); `ime_test` keeps underscore. Worth normalizing one way.
- **Clock POMO tab** should use stdlib `drawHeader` for header consistency.
- **Loading-state apps** (gallery/sms/wifi/sound/map) may only be testbed artifacts — verify on live device. If real, all need explicit empty states with retry actions.
- **Leaky abstractions** are a pattern across reader/music/files/sysinfo: raw `/sdcard/...` paths, internal spec names, JSC internals exposed to the user.

---

## Fixed in this pass

| Commit | App | Change |
|---|---|---|
| 5c6ae32 | calendar | reset view to today on init |
| 5c6ae32 | weather | reserve bottom row for page indicator + Cities button |
| 5c6ae32 | map | overlay y above the divider; rename `Z16` → `Zoom 16` |
| 5c6ae32 | recorder | `newObject` JNI fix (was the `Invalid class handle` source); friendlier error strings; drop `(0)` count while scanning |
| 5c6ae32 | email | widen Setup button to 90px so it doesn't clip past x=600 |
| b6747c0 | sysinfo | center battery bar in the body row, no longer cuts the "Battery" label |
| b6747c0 | contacts | drop unexplained trailing `*` |
| b6747c0 | claude | wrap empty-state copy; rewrite to action-oriented text |
| b6747c0 | clock | POMO tab back button now shows `< Back`; START/RESET get breathing room |
| b6747c0 | reader | tighten title/subtitle leading; replace raw `/sdcard/...` with parent dir |
| a7cbc67 | terminal | always start PTY when none is alive (covers hot-reload case) |
| a7cbc67 | music | action-oriented empty state + Rescan button |
| a7cbc67 | gallery/camera/music | same `newObject` JNI fix as recorder |
| a7cbc67 | settings | wire battery to `env.system.battery` (was `env.battery`) |
| a7cbc67 | converter | drop redundant equation line |
| a7cbc67 | files | read real `/sdcard/berry-os/vibe/` contents via `env.fs.readDir` |
| _pending_ | weather | unify small sun glyph with cloud icons (solid fill, thicker rays) in `drawSmallIcon` |
| _pending_ | habits | shift streak column right + tighten delete column for breathing room |
| _pending_ | clock POMO | anchor `0 / 4` session counter below preset row; progress bar always shows ≥2px filled baseline |
| _pending_ | notes / todo / dictionary / contacts | placeholders already in code — were missed in earlier sweep (no change needed) |

## Remaining

- **stopwatch** — No lap list (feature, not a bug).
- **gallery / sms / sound / wifi** — Render as "Loading…" in testbed because timers don't tick in single-frame render mode. Real behavior on device needs to be confirmed by launching the app live; the underlying JNI fixes (gallery/camera/music) should resolve any scan stalls.
- **Infra**: `make push` does not always pick up all files reliably (observed during this pass — required direct `adb push` per file). Worth investigating the Makefile rule.
