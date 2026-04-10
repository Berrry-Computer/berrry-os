# Vibe OS Design System

The visual language used by widgets in `vibe/apps/`. Defined by constants and helpers in `vibe/apps/_stdlib.js` and reinforced by convention across the ~60 shipped apps.

The display is a 600×800 e-ink panel. Every choice below is shaped by that constraint: high contrast, no animation, big touch targets, no decoration that depends on smooth gradients.

## Palette

There are two colors. That is the entire palette.

- **Black** `#000000` — text, icons, rules, button fills, focus indicators
- **White** `#FFFFFF` — backgrounds, inverted-on-press text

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

One font (`fonts/default.ttf`) plus a monospace face accessed via `ctx.setFont(size, 'mono')`. Sizes are points, fixed by role:

```js
FONT = {
  jumbo:   64,  // hero numerics (clock face, timer countdown)
  hero:    42,  // single big number / single primary stat
  heading: 28,  // section heading inside an app
  title:   22,  // app title shown by drawHeader()
  section: 20,  // tab labels, group headings
  body:    18,  // body copy, list rows, button labels
  back:    18,  // the "Back" affordance in drawHeader()
  small:   16,  // captions, metadata, dense lists
  label:   15,  // pill labels, axis labels
}
```

Rules:

- Minimum size in any widget: `FONT.small` (16). Anything smaller becomes illegible after dithering.
- Pick from `FONT`. Do not pass raw point sizes to `ctx.setFont` unless the size is genuinely outside the scale (a one-off splash, a digit drawn at the size of the hero region).
- Vertically centering text in a box of height `h`: `y = boxY + Math.floor((h - measuredH) / 2)`. `fillText` draws downward from the top of the cell.

## Layout

- Outer margin everywhere: `PAD` (20) on all four sides.
- Header occupies the top of full-screen apps; body starts at the `y` returned by `drawHeader()`.
- Rows in lists are typically `rowH = FONT.body + GAP * 2` (≈48px) at minimum so each row meets the touch-target floor.
- Multi-column grids: divide `env.w - PAD * 2` evenly. Use `pageList` rather than hand-rolled pagination.
- Coordinates are widget-local — `(0,0)` is the top-left of the widget's slot, not the screen.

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
| `drawHeader(ctx, env, title)` → `y` | Standard top bar: back affordance + centered title + 3px rule. Returns the y where body content should start. |
| `handleBack(env)` → `bool` | Centralized back handling — Escape key OR `back_btn` hitZone. Call at the top of `render` and bail out if it returns true. |
| `drawButton(ctx, env, label, x, y, w, h, id, opts)` | Stroked or filled button with inversion. `opts.filled`, `opts.ghost`. |
| `drawIconButton(ctx, env, icon, x, y, w, h, id, opts)` | Same as `drawButton` but with a vector glyph from `drawIcon`. |
| `drawTextField(ctx, env, text, x, y, w, h, id, opts)` | Single-line text input with cursor blink. `opts.focused`, `opts.placeholder`. |
| `drawIcon(ctx, name, x, y, w, h)` | Vector glyph library. Names: `back`, `chevron_left`, `chevron_right`, `close`, `delete`, `plus`, `minus`, `up`, `down`, `play`, `stop`, `pause`, `prev`/`skip_prev`, `next`/`skip_next`, `search`. |
| `scrollList(ctx, env, opts)` | Scrollable list with swipe + arrow + PageUp/Down handling and clipping. Required: `items`, `y`, `h`, `rowH`, `renderItem(i, x, y, w)`. |
| `pageList(ctx, env, opts)` | Paginated grid with page indicator. Adds `cols`, `wrap`. |
| `drawPageIndicator(ctx, env, page, total, x, y, w, h)` | < ○ ● ○ > indicator. Tappable left/right halves, dots up to 6, "N / M" beyond. |
| `centerText(ctx, text, y, w)` / `rightText(ctx, text, y, w)` | Measure-and-place shortcuts. |
| `truncateText(ctx, text, maxW)` | Binary-search ellipsis truncation. |
| `initState(env, defaults)` | Bulk default-init for `env.state` keys that are still null. |
| `pad2`, `formatMs`, `formatHMS`, `formatSec` | Time formatting helpers. |

If you find yourself drawing your own back button, your own scroll math, or your own press-inversion code, stop and use the helper. The point is consistency across apps.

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

    var y = drawHeader(ctx, env, 'TITLE');
    y += GAP;

    // body — use scrollList / pageList / drawButton / drawTextField
  },
};
```

Notes:

- Always `ctx.clear('#FFFFFF')` first. The framebuffer is not cleared between widgets.
- Reset `ctx.setColor('#000000')` after `clear` and after any helper that may have inverted the color (`drawButton`, `drawHeader`).
- Titles are uppercase short labels (`'CLOCK'`, `'SETTINGS'`, `'WEATHER'`) — concise enough to fit beside the back button.
- State persists automatically — anything you put on `env.state` is auto-saved as JSON after `init` and `render`.

## Tabs

When an app has 2–4 modes, render them as a tab strip directly under the header (see `app.clock@full().js` for the canonical implementation):

- Equal-width cells across `env.w - PAD * 2`.
- Active tab is filled black with white text. Inactive tabs are stroked black on white.
- Tab height ≈38px. Font: `FONT.small`.
- A small `•` appended to a tab label indicates background activity (e.g. a running timer).
- A `RULE`-thick separator below the tab strip.

For >4 modes, switch to a paged grid (`pageList`) or a scrolling menu (`scrollList`).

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
