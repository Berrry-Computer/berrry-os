# Vibe OS UI Review — March 2026

Automated review: all widgets rendered via CLI testbed with pre-populated fixture state, reviewed by Gemini 3 Flash + manual screenshot inspection.

## Summary Table

| App | Rating | Key Issue |
|-----|--------|-----------|
| alarm | OK | Works with fixtures, minor alignment |
| battleship | Needs Fix | Grids too small, "sunk" text overlaps ship labels |
| calendar | OK | Gray "No events" text; events don't show (fixture key format?) |
| chess | **Critical** | "undefined" text on every square — piece name lookup broken |
| clock | **Critical** | Zone names show "undefined" — fixture field mismatch |
| contacts | OK | Renders well with fixture data |
| converter | OK | Shows "42 mm = 4.2 cm", minor alignment |
| dictionary | OK | Shows "No matches" — expected, needs HTTP for lookup |
| files | OK | Minor GO button alignment |
| flashlight | OK | Minimal UI by design |
| habits | OK | Renders with fixture data, day header alignment off |
| home launcher | Needs Fix | Child widget area shows raw spec string placeholder |
| keydebug | **Critical** | Shows `[object Object]` — events rendered without formatting |
| manual | Good | Clean layout, pagination works |
| morse | OK | Renders with fixture data |
| music | OK | Track list visible, progress bar works |
| notes | **Critical** | Date column shows "undefined NaN" — timestamp field mismatch |
| radio | OK | Station list from HTTP works |
| reader | Needs Fix | Separator lines strike through file path text |
| roguelike | Needs Fix | Map tiny, ~70% empty space below |
| settings | Good | Clean sections |
| solitaire | Needs Fix | Gray foundation suits (e-ink violation), cards small |
| stopwatch | Needs Fix | Lap deltas show "+0-1:0-52" — formatting bug |
| sysinfo | OK | Battery bar renders correctly |
| techdemo | OK | Maze renders, thin lines |
| terminal | OK | Setup screen expected |
| todos | OK | Checkbox items render from fixture |
| typingrpg | **Critical** | Completely blank white screen in battle mode |
| weather | OK | Data from HTTP, clean layout |
| wordchain | OK | Chain renders correctly, gray on inactive row |
| calculator | Needs Fix | Inconsistent border weights on rightmost column |
| pomodoro | Needs Fix | Timer too small, button misalignment |
| fonttest | Needs Fix | Box drawing characters broken/misaligned |
| battery (small) | N/A | Small widget, renders correctly at intended size |
| clock (small) | N/A | Small widget, renders correctly at intended size |
| date (small) | N/A | Small widget, renders correctly at intended size |

## Critical Bugs

### 1. Chess — "undefined" on every square
![](output/app.chess@full().png)
Every board square displays "undefined" text overlaid on pieces. The fixture provides single-char strings (`"R"`, `"N"`, etc.) but the rendering code expects a different format.
**File:** `vibe/apps/app.chess@full().js`
**Fix:** Check how `board[]` entries are converted to display text — likely expects objects or a lookup table.

### 2. Clock — zone names show "undefined"
![](output/app.clock@full().png)
Zones render as `undefined 12:37 +9:00`. Fixture provides `{ name: "Tokyo", offset: 9 }` but widget reads a different property.
**File:** `vibe/apps/app.clock@full().js`
**Fix:** Check zone object property name — may be `label`, `city`, or `zone`.

### 3. Notes — "undefined NaN" dates
![](output/input.notes.editor@full+markdown+autosave(title~str).png)
Note list shows "undefined NaN" in the date column. Fixture uses `ts` (epoch ms) but the widget likely expects a different field name or format.
**File:** `vibe/apps/input.notes.editor@full+markdown+autosave(title~str).js`
**Fix:** Check date field name and format expectations.

### 4. Key Debug — `[object Object]`
![](output/app.keydebug@full().png)
Events array contains objects but renders them via implicit toString(). Either the fixture format is wrong (should be strings) or the widget needs to format event objects.
**File:** `vibe/apps/app.keydebug@full().js`
**Fix:** Check what format real keypress events are stored in.

### 5. Typing RPG — blank white screen
![](output/app.typingrpg@full().png)
Battle mode renders as completely empty white canvas. The widget's render function likely guards on fields not present in the fixture.
**File:** `vibe/apps/app.typingrpg@full().js`
**Fix:** Inspect render function for required battle-state fields and update fixture.

## High Priority

### 6. Stopwatch — broken lap delta formatting
![](output/app.stopwatch@full().png)
Lap deltas show `+0-1:0-52` instead of readable format. The delta calculation or `formatMs`/`formatSec` has a sign handling bug.
**File:** `vibe/apps/app.stopwatch@full().js`

### 7. Reader — separators through text
![](output/app.reader@full().png)
Horizontal dividers cut through the `/sdcard/vibe/` file path text. The separator Y doesn't account for the two-line (title + path) layout.
**File:** `vibe/apps/app.reader@full().js`

### 8. Battleship — text overlap in ship counters
![](output/app.battleship@full().png)
"Enemy sunk: 0/5" row has ship type abbreviations (Car, Bat, Cru, Sub, Des) overlapping the counter. Also grids are too small for 600px width.
**File:** `vibe/apps/app.battleship@full().js`

### 9. Calculator — inconsistent borders
Rightmost column has thicker borders than other columns (double-stroke from adjacent strokeRect).
**File:** `vibe/apps/interactive.calculator@full+history+scientific().js`

### 10. Solitaire — gray foundation suits
Foundation placeholders use light gray which violates e-ink guidelines. Must be black outlines.
**File:** `vibe/apps/app.solitaire@full().js`

## Medium Priority — E-ink Violations

### 11. Gray text in multiple apps
E-ink displays cannot render gray reliably. These apps use gray for text:
- **Calendar:** "No events" is gray
- **Notes:** Subtitle preview text is gray
- **Word Chain:** Inactive row letters are gray
- **Home Launcher:** Widget placeholder text is gray

### 12. Roguelike map too small
Map renders as tiny ASCII (~6 rows) with ~70% of screen empty. Should scale font size or map dimensions to use available 600x800 space.
**File:** `vibe/apps/app.roguelike@full().js`

### 13. Pomodoro timer undersized
Main timer display is too small relative to 800px height. Should be the dominant visual element.
**File:** `vibe/apps/interactive.timer.pomodoro@medium+controls+sound(duration~int,sessions~int).js`

## Low Priority — Polish

- **Techdemo:** Maze walls are 1-2px, may ghost on e-ink. Use 2-3px minimum.
- **Home launcher:** Icon stroke weights vary between apps.
- **Battleship:** Grids only use ~60% of width, could expand.
- **Fonttest:** Box drawing characters misaligned (likely monospace rendering issue in node-canvas vs device).

## Fixture Mismatches (testbed-only, not app bugs)

These need fixture updates to match actual widget state format:

| Widget | Issue | Action |
|--------|-------|--------|
| chess | Board uses single chars, app expects different format | Inspect `app.chess` board encoding |
| clock | Zone uses `name`, app uses different field | Inspect zone object shape |
| keydebug | Events are objects, may need to be strings | Inspect event storage format |
| notes | Uses `ts` field, app may use `date`/`updatedAt` | Inspect note object shape |
| typingrpg | Battle state missing required fields | Inspect render guards |
| calendar | Events key `"2026-3-13"` may need different format | Inspect event key format |
| dictionary | Lookup needs HTTP, can't pre-populate results | Consider mock HTTP responses |

## Testbed Improvements

1. **Child widget rendering** — `env.render()` draws gray placeholder. Should render actual children (especially for home launcher).
2. **Fix fixture formats** — Align with actual widget state shapes.
3. **Simulate input** — Some widgets need Enter key to trigger actions from pre-populated input.
4. **Mock HTTP responses** — Pre-populate httpCache for dictionary, radio searches.
