# Berrry OS Design System

The visual language used by Berrry OS widgets. Defined by constants and helpers in `_stdlib.js` (at `os/lib/_stdlib.js`) and reinforced by convention across the shipped apps.

The display is a 600×800 e-ink panel. Every choice below is shaped by that constraint: high contrast, no animation, big touch targets, no decoration that depends on smooth gradients.

## Palette

There are two colors. That is the entire palette.

- **Ink** `THEME.ink` (`#000000`) — text, icons, rules, button fills, focus indicators
- **Bg** `THEME.bg` (`#FFFFFF`) — backgrounds, inverted-on-press text

Write them by name, like `FONT`: `ctx.clear(THEME.bg)`, `ctx.setColor(THEME.ink)`
(`THEME` in `_stdlib.js`). The values are still black and white; naming them
means a theme (dark mode, the status-bar icon color) changes one place.
A color that means something by itself (a game board, a chess piece, a
Windows desktop, controls over live video) stays a literal: games, wine and
the camera's content overlay do.

`setTheme(env, {bg, ink})` switches them for every screen: `THEME` changes in
place, `THEME.gen` goes up (it is part of every `env.layer` version, so cached
pages redraw), the kernel sends the host the new status-bar icon color, and
the caller's `onInput` returns `true` to repaint. Only the plumbing exists:
no second theme ships, and a JS reload resets `THEME` to black on white.

On a color LCD (iPad, iPhone, the A142) the engine draws the same palette as
paper: `#FFFFFF` becomes warm paper `#F5F0E6`, `#000000` warm ink `#2E2A25`,
and every gray in between maps along that line (`paper_color` in
`engine/engine.h`; `env.screen.paper` says it is on). Keep writing black and
white; a widget with its own palette opts out with `ctx.setPaper(false)`.

Light grays may appear on rare decorative backgrounds (selected row tint, disabled hint), but they MUST NOT carry meaning. If information depends on a color difference, use black-on-white vs. white-on-black instead.

E-ink dithers grays into noise, so any gray fill in the path of text becomes unreadable. When in doubt, invert (fill a black rect, draw white text).

## Spacing constants

From `_stdlib.js`:

| Constant | Value | Use |
|---|---|---|
| `PAD`  | 20  | Outer screen margin and the gutter between major regions |
| `GAP`  | 8   | Vertical/horizontal gap between sibling elements |
| `RULE` | 3   | Stroke width for separator lines (1px disappears on e-ink) |

Use these names rather than literal numbers — the numbers may shift, but the relationships should not.

## Typography

Round 4 (the current reference; renders and the mock live with the design
round, the rules are below). **Inter** is the UI face on every host (Android,
Kindle, iOS, all on the shared QuickJS engine), with a real bold weight:
`ctx.setFont(size, 'bold')`. A host without `Inter-Bold.ttf` draws regular,
silently. The terminal/code face stays `ctx.setFont(size, 'mono')` (Hack /
Droid Sans Mono). Inter ships in `testbed/fonts/` and is copied to
`vibe/fonts/` by `scripts/fetch-fonts.sh`, to the Kindle extension by its
builder, and into the iOS bundle by `tools/ios/prepare-font-resources.mjs`.

One type scale, sizes in points (scaled with the screen like `PAD`/`GAP`):

```js
FONT = {
  jumbo:   64,  // hero time / temperature (bold)
  hero:    42,  // results: calculator result, converter answer (bold)
  heading: 28,  // keypad digits (FONT.key is the same 28)
  title:   22,  // app title in drawHeader() (bold)
  section: 20,  // legacy group heading; new code uses sectionLabel()
  body:    18,  // body copy, list rows, key labels
  back:    18,  // "Back" in drawHeader()
  small:   16,  // captions: counts, "All day", "Tomorrow", "Page 1"
  label:   16,  // section labels: bold caps, 1px tracking
}
```

Rules:

- **Capitals only in section labels** (`sectionLabel`/`drawCaps`: bold
  `FONT.label`, 1px tracking). Titles, keys and captions are never capitals:
  no "LIVE", "TOMORROW", "ALL DAY", "PAGE 1", and no `'CALCULATOR'` titles.
- Captions are plain `FONT.small`, usually on the right margin.
- Bold carries emphasis: titles, the one key that is on, results, a row's
  key number (a city's time, a forecast's temps). Not whole paragraphs.
- Minimum size in any widget: `FONT.small` (16).
- Vertically centering text in a box of height `h`: `midTextY(ctx, y, h)`.
  `fillText` draws downward from the top of the cell.

## Round 4 rules

- **One rule under the header**, 3px (`RULE`), never a double rule. The
  header is a chevron + "Back", then the bold title (or header tabs).
- **Keys and buttons are a plain 2px edge.** A black fill means on /
  primary (bold white label). No inner lines, no thick op-key frames, no
  rounded corners on keys or calendar blocks.
- **Spacing in GAP steps.** Labels sit one GAP under an icon; a section
  label is followed by one GAP.
- **Tall screens: controls keep their natural size, extra height goes to
  content.** Keys are about square, at least the touch floor and at most
  100dp (`uiKeyHeight`); a taller screen shows more history lines, more
  rows, more air between groups. Never stretch a keypad to fill a phone.
- **X on the right margin** for row delete (`drawRowClose`), 28dp glyph,
  full touch lane.
- Hour lines in a timeline stay a light gray hairline (decoration only).

## Layout
## Layout

- Outer margin everywhere: `PAD` (20) on all four sides.
- Header occupies the top of full-screen apps; body starts at the `y` returned by `drawHeader()`.
- Rows in lists are typically `rowH = FONT.body + GAP * 2` (≈48px) at minimum so each row meets the touch-target floor.
- Multi-column grids: divide `env.w - PAD * 2` evenly. Use `pageList` rather than hand-rolled pagination.
- Coordinates are widget-local — `(0,0)` is the top-left of the widget's slot, not the screen.

### Layout helpers

Three helpers in `_stdlib.js` handle vertical stacking, column geometry, and wrapping flow layouts. Use them instead of manual y/x arithmetic to avoid overlapping elements.

#### `layoutY(startY)` — vertical cursor

Tracks a y position that advances as you place elements top-to-bottom. The most common helper — use it for every screen that stacks more than 2-3 elements.

```js
var ly = layoutY(y);          // y typically from drawHeader()
ly.text(ctx, str, opts)       // draw text, advance by measured height
                              //   opts: {x, center: w, right: w, gap: extra}
ly.rule(ctx, w, x)            // draw RULE-thick line, advance by RULE + GAP
ly.gap(n)                     // advance by n (default GAP)
ly.reserve(h)                 // return current y, advance by h — draw there yourself
ly.advance(h)                 // advance without drawing
ly.y                          // read/write position directly
```

**Nesting for multi-column variable heights:** create independent cursors at the same y, then rejoin:

```js
var left = layoutY(ly.y);
var right = layoutY(ly.y);
// draw into each column independently...
ly.y = Math.max(left.y, right.y);  // advance past tallest
```

#### `layoutX(x, w)` — column geometry

Stateless helper that returns arrays of `{x, w}` spans. No cursor, no state — just geometry.

```js
var lx = layoutX(PAD, env.w - PAD * 2);

lx.cols(n)                    // n equal-width columns
lx.cols(n, gap)               // with gap between columns

lx.split([40, -1, 60])       // fixed 40px, stretch, fixed 60px
lx.split([0.3, 0.7])         // 30% / 70% fractional
lx.split([40, -1, 60], GAP)  // with gaps between
```

Common patterns:

```js
// Label + stretch bar + value (settings row, HP bar)
var parts = lx.split([30, -1, 60]);
var ry = ly.reserve(20);
ctx.fillText('HP', parts[0].x, ry);
drawHpBar(ctx, parts[1].x, ry, parts[1].w, 14, cur, max);
ctx.fillText(cur + '/' + max, parts[2].x, ry);

// Equal stat columns
var cols = lx.cols(3);
var ry = ly.reserve(FONT.small);
ctx.fillText('ATK 24', cols[0].x, ry);
ctx.fillText('DEF 18', cols[1].x, ry);
ctx.fillText('SPD 15', cols[2].x, ry);

// Button grid
var btns = lx.cols(4, GAP);
for (var c = 0; c < 4; c++)
  drawButton(ctx, env, keys[c], btns[c].x, ry, btns[c].w, 48, ...);
```

#### `flowRow(ctx, env, opts)` — wrapping tags/chips

Lays out variable-width items left-to-right, wrapping to new rows when they exceed the available width. Returns total height consumed.

```js
var h = flowRow(ctx, env, {
  items: ['Fire+3', 'Poison', 'Stun', 'Haste'],  // strings or objects
  x: PAD, y: ly.y, w: env.w - PAD * 2,
  rowH: 36,                   // height per row
  gap: GAP,                   // gap between items (default GAP)
  render: fn(item, i, x, y, w, h)  // optional custom renderer
});
ly.advance(h);
```

If `render` is omitted, items are drawn as pill buttons via `drawButton`. Items that are strings are measured with `ctx.measureText`; objects should have a `.w` property.

#### Combining helpers

Typical full-screen app using all three:

```js
function render(ctx, env) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var W = env.w;
  var y = drawHeader(ctx, env, 'Character');
  var ly = layoutY(y);
  var lx = layoutX(PAD, W - PAD * 2);

  // Bars: label + stretch + value
  var barRow = lx.split([30, -1, 60]);
  ctx.setFont(FONT.small);
  var ry = ly.reserve(20);
  ctx.fillText('HP', barRow[0].x, ry);
  drawHpBar(ctx, barRow[1].x, ry, barRow[1].w, 14, hp, maxHp);
  ctx.fillText(hp + '/' + maxHp, barRow[2].x, ry);
  ly.gap();
  ly.rule(ctx, W);

  // Stat grid
  var cols = lx.cols(3);
  var ry = ly.reserve(FONT.small);
  ctx.fillText('ATK 24', cols[0].x, ry);
  ctx.fillText('DEF 18', cols[1].x, ry);
  ctx.fillText('SPD 15', cols[2].x, ry);
  ly.gap();
  ly.rule(ctx, W);

  // Wrapping buff tags
  var fh = flowRow(ctx, env, {
    items: buffs, x: PAD, y: ly.y, w: W - PAD * 2, rowH: 32
  });
  ly.advance(fh);

  // Bottom-anchored nav
  ly.y = env.h - 56;
  ly.rule(ctx, W);
  var nav = lx.cols(3, GAP);
  var ry = ly.reserve(44);
  drawButton(ctx, env, 'Back', nav[0].x, ry, nav[0].w, 40, 'back');
}
```

## Touch targets

- **Minimum tap zone: 72×72.** Buttons, list rows, tab cells, and the back affordance must all clear this. `drawButton` enforces a 48px floor on its `h` parameter, but you should still pass `>= 72` for primary actions.
- Always register a `hitZone` for anything tappable, even if it visually looks like an icon. Max 128 zones per frame.
- Never rely on hover, long-press menus, or drag-to-reorder as the only way to reach a function. The keyboard or a single tap must work.

## Press feedback (the inversion idiom)

E-ink can't animate, so every interactive element communicates touch by **inverting** while pressed:

- A *stroked* button fills black and draws its label in white when pressed.
- A *filled* button strokes its outline and draws its label in black when pressed.
- The back affordance, tab cells, page indicators, and pill toggles all follow the same rule.

`drawButton`, `drawIconButton`, `drawTextField`, and `drawPageIndicator` already implement this; use them rather than re-drawing the inversion logic. The implementation key is `env.input.pressed === id` (held) versus `env.input.hit === id` (tapped this frame).

## Component vocabulary

Reach for these helpers before drawing primitives. They are the "components" of the design system.

| Helper | Role |
|---|---|
| `drawHeader(ctx, env, title, opts)` → `y` | Standard top bar: chevron + "Back", centered bold title, one 3px rule. `opts.action` for a right-hand action, `opts.tabs {items, selected, ids\|idPrefix}` for joined keys in place of the title (Clock). Returns the y where body content should start. |
| `handleBack(env)` → `bool` | Centralized back handling — Escape key OR `back_btn` hitZone. Call at the top of `render` and bail out if it returns true. |
| `drawButton(ctx, env, label, x, y, w, h, id, opts)` | Round-4 key with a 48px floor: 2px edge, `opts.filled`/`opts.on` = black. `opts.size` sets the label font (bold when filled or `opts.bold`). `opts.ghost`. |
| `drawKey(ctx, env, label, x, y, w, h, id, opts)` → tapped | The keypad key, no minimum height: 2px edge, `opts.on` black + bold, `opts.size`, `opts.bold`, `opts.draw(x,y,w,h)` for an icon key. |
| `drawSegmented(ctx, env, items, x, y, w, h, selected, ids, opts)` → index | Joined keys sharing one 2px edge, the selected one on (Day/Week/Month, Clock/Alarm/Timer). `ids` array or prefix. |
| `uiKeyHeight(env, cellW, {min, max})` | A key's natural height: ~square, >= 72dp, <= 100dp. |
| `sectionLabel(ctx, env, text, y, {right, x, w})` → `y` | Bold caps label with 1px tracking, optional plain caption on the right; returns y + label + GAP. `drawCaps`/`capsWidth` are the raw pieces. |
| `drawRule(ctx, env, y, {x, w})` → `y` | The one separator, `RULE` thick, PAD to PAD. |
| `drawCheckbox(ctx, env, x, y, size, on)` | 2px box; on = black with a white tick. Centre it on the text line. |
| `drawRowClose(ctx, env, rowY, rowH, id)` → tapped | 28dp X on the right margin with a full-height touch lane. |
| `uiPx(env, n)` / `uiLine(env, n)` | n dp at this screen's scale / a stroke never thinner than n. |
| `textHeight(ctx)` / `midTextY(ctx, y, h)` | Line height of the current font / the y that centres it in a box. |
| `drawIconButton(ctx, env, icon, x, y, w, h, id, opts)` | Same as `drawButton` but with a vector glyph from `drawIcon`. |
| `drawTextField(ctx, env, text, x, y, w, h, id, opts)` | Single-line text input with cursor blink. `opts.focused`, `opts.placeholder`. |
| `drawIcon(ctx, name, x, y, w, h)` | Vector glyph library. Names: `back`, `chevron_left`, `chevron_right`, `close`, `delete`, `plus`, `minus`, `up`, `down`, `play`, `stop`, `pause`, `prev`/`skip_prev`, `next`/`skip_next`, `search`. |
| `scrollList(ctx, env, opts)` | Scrollable list with swipe + arrow + PageUp/Down handling and clipping. Required: `items`, `y`, `h`, `rowH`, `renderItem(i, x, y, w)`. |
| `pageList(ctx, env, opts)` | Paginated grid with page indicator. Adds `cols`, `wrap`. |
| `drawPageIndicator(ctx, env, page, total, x, y, w, h)` | < ○ ● ○ > indicator. Tappable left/right halves, dots up to 6, "N / M" beyond. |
| `layoutY(startY)` | Vertical layout cursor. Tracks y position as you stack elements. `.text()`, `.rule()`, `.gap()`, `.reserve(h)`, `.advance(h)`, `.y` read/write. Nest by creating more cursors. |
| `layoutX(x, w)` | Column geometry. `.cols(n, gap)` for equal columns, `.split([sizes], gap)` for fixed/stretch/fractional splits. Returns `[{x, w}, ...]`. |
| `flowRow(ctx, env, opts)` | Wrapping flow layout for variable-width items (tags, chips). Returns total height consumed. |
| `centerText(ctx, text, y, w)` / `rightText(ctx, text, y, w)` | Measure-and-place shortcuts. |
| `truncateText(ctx, text, maxW)` | Binary-search ellipsis truncation. |
| `initState(env, defaults)` | Bulk default-init for `env.state` keys that are still null. |
| `pad2`, `formatMs`, `formatHMS`, `formatSec` | Time formatting helpers. |

If you find yourself drawing your own back button, your own scroll math, or your own press-inversion code, stop and use the helper. The point is consistency across apps.

## App styles

Every full-screen app is one of three styles. Pick one before laying out; the
style decides who owns the screen edges.

| Style | Who owns the screen | Chrome | Examples |
| --- | --- | --- | --- |
| **Chrome** | the app's structure | opaque header (`drawHeader`: Back + title + rule), optional opaque bottom bar; body between them | Settings, Notes, Contacts, Mail, lists and forms |
| **Content** | the content (a camera feed, a photo, a map, a video, a page) | none of its own: the content runs edge to edge under the status bar; Back and controls are small floating buttons over it, hidden or minimal when idle | Camera, Gallery viewer, Map, video, reader |
| **Device** | a drawn object that imitates hardware | the object is the UI: dials, keys, a display window; no header bar, Back is part of the object or a small corner key | Radio, Tuner, Recorder, Clock, Calculator |

Rules:

- **Chrome** is the default and the only style that uses `drawHeader` as a bar.
- **Content** never gives the content a framed pane between two bars. Controls
  float over it with enough contrast to read on any image (a filled pill, not
  an outline). On e-ink a content app may fall back to a chrome layout when
  its content cannot refresh (Camera's luma path).
- **Device** draws its object to fill `env.w`/`env.h` from type and touch
  metrics, not a fixed bitmap size, so it holds at 600x800, 1084x2412 and
  1236x1648.
- All three keep a reachable Back (a `back_btn` zone) on touch-only phones.
- The status bar's icons follow the screen top: dark over light, white over
  dark. The kernel takes it from `THEME.bg`; a screen whose top is dark
  whatever the theme (a camera feed, a dark device face) says so with
  `surface: 'dark'` in its `module.exports` (`'light'` for the reverse). The
  Android status bar shows only while a soft keyboard is up.
- A host-drawn surface either sits under the canvas or over it. Android's
  `env.camera` is under it (`status().behind`): clear the rect with
  `ctx.clearRect` and draw the controls on top (`camera@full`'s
  `renderContent`). iOS's camera and every `env.web` are still over it: keep
  controls off that rect.

## App skeleton

The canonical full-screen app structure observed across most of `app.*.js`:

```js
module.exports = {
  init(env) {
    initState(env, { /* defaults */ });
  },

  render(ctx, env) {
    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Title');
    y += GAP;

    // body — use scrollList / pageList / drawButton / drawTextField
  },
};
```

Notes:

- Always `ctx.clear('#FFFFFF')` first. The framebuffer is not cleared between widgets.
- Reset `ctx.setColor('#000000')` after `clear` and after any helper that may have inverted the color (`drawButton`, `drawHeader`).
- Titles are short words in sentence case (`'Clock'`, `'Settings'`, `'Weather'`), drawn bold — concise enough to fit beside the back button.
- State persists automatically — anything you put on `env.state` is auto-saved as JSON after `init` and `render`.

## Tabs

When an app has 2–4 modes, put them in the header row as joined plain keys:
`drawHeader(ctx, env, null, { tabs: { items: ['Clock', 'Alarm', 'Timer'], selected: tab, idPrefix: 'tab_' } })`.
The current tab is on (black, bold); the header's one rule sits under them.
A view switch inside the body (Calendar's Day/Week/Month) uses
`drawSegmented` the same way. A small `•` appended to a label marks
background activity (a running timer).

For >4 modes, switch to a paged grid (`pageList`).

## Icons

`drawIcon` covers the common UI glyphs in a uniform geometric style: 2–3px strokes, centered in their rect, sized to `min(w, h)`. App-specific glyphs should follow the same rules:

- Stroke ≥2px.
- Pure black on white.
- No fills with anti-aliased edges (the dither will eat them).
- If you need a complex glyph, draw it as filled rectangles, lines, and circles using the `ctx` primitives — that is what the icons in `_stdlib.js` do, and it stays crisp under e-ink dithering.

App icons (`{spec}.icon.js`) follow the same drawing rules but render at the launcher's icon size and should remain recognizable down to ~64px.

## Input expectations

Every interactive widget should respond to **both** touch and the QWERTY keyboard:

- `Escape` → back (handled by `handleBack`).
- `Enter` → primary action (submit form, confirm dialog).
- `ArrowUp`/`ArrowDown` → list navigation. `scrollList` and `pageList` already wire this up.
- `ArrowLeft`/`ArrowRight` → page or tab navigation.
- Letters/digits → text input where a field is focused; otherwise treat as a hotkey if the app has obvious one-letter actions.

`env.input.text` already accounts for the Alt layer, so you do not need to map W→1 yourself when reading a digit.

## Things not to do

- Don't use grayscale text or icons.
- Don't draw with `ctx.setAlpha()` other than `1.0` for information-bearing pixels.
- Don't animate. `env.timer(ms)` is for periodic data refresh (clock tick, network poll), not for tweens.
- Don't draw 1px lines as separators. Use `RULE`.
- Don't invent new spacing values. Use multiples of `GAP` and `PAD`.
- Don't roll your own back button or page indicator — use the helpers.
- Don't display information using shadow, gradient, or color contrast. Use position, weight (font size), or inversion.
