# App Icons

Each app directory can ship an `icon.js` next to `index.js`
(e.g. `apps/games/card/solitaire@full/icon.js`). It exports a single
render function:

```js
module.exports = function(ctx, env) { /* draw into env.w x env.h */ };
```

Icons are loaded on demand by `env.renderIcon(spec, {x, y, w, h})` and
cached after first load. The home launcher calls `renderIcon` for each
app tile. Draw in local coordinates (0,0 = top-left of the icon slot);
size everything off `env.w` / `env.h`, never hardcode pixels.

## Opaque overlapping shapes

The icon canvas is **not** cleared to white per shape — you draw onto
whatever is already there (tile background, and earlier shapes you
drew). A `strokeRect` only paints the outline, so the interior stays
transparent and shows whatever is behind it.

When shapes overlap (stacked cards, layered windows, a badge over an
icon), each shape that should occlude what's beneath it must be
**filled before it's stroked**:

```js
// WRONG — back/middle cards are just outlines, show through each other
ctx.setColor('#000000');
ctx.strokeRect(x, y, w, h);

// RIGHT — fill white, then stroke the outline
ctx.setColor('#FFFFFF');
ctx.fillRect(x, y, w, h);
ctx.setColor('#000000');
ctx.strokeRect(x, y, w, h);
```

This is what the solitaire icon does for each of its three stacked
cards so the back cards don't bleed through the front one.

## Consistent stroke width

Every icon in the launcher set derives one stroke width from the slot
size and uses it for the whole drawing, so the line weight reads the
same across all tiles regardless of slot size:

```js
var s = Math.min(env.w, env.h);          // base off the short side
var t = Math.max(2, Math.floor(s / 25)); // ~one weight; floor of 2px for e-ink
ctx.setColor('#000000');
ctx.setLineWidth(t);
```

`s / 25` is the house value (a few use `s / 18` for a chunkier piece —
fine, but pick one `t` per icon and stay with it). Don't mix `setLineWidth`
values mid-icon for decoration; a single weight is what makes the set
look like a set.

`drawLine` thickness is honored, but a thick diagonal stroke can look
ragged — for hands/needles/diagonals, build a quad and `fillPolygon` it
at width `t` instead (see the `thickLine` helper in
`apps/time/clock@full/icon.js`).

## Visual weight & sizing

- **Size off `s = Math.min(w, h)`, center on `cx/cy`.** Never hardcode
  pixels; the slot size varies. Express every dimension as a fraction
  of `s` (`s * 0.34` for a clock radius, `s * 0.82` for a tall piece).
- **Fill the slot consistently.** The motif should occupy roughly
  0.6–0.8 of `s` with a little margin — not a tiny glyph floating in a
  big tile, not bleeding to the edges. Match the optical mass of the
  neighbours.
- **Prefer outline silhouettes** over heavy solid fills as the default,
  so weights match. Many icons were deliberately converted from filled
  to stroked "so it matches the rest of the launcher set"
  (`internet/weather`, `media/music`, `productivity/calendar`). Solid
  `fillPolygon` silhouettes are fine when the shape *is* the icon
  (`games/board/chess` king) — just keep one icon internally consistent.
- **One motif, low detail.** At tile size, fine detail turns to mud.
  Use the single clearest emblem (a spade, a sun, a `>_` prompt), not a
  scene.

## Text in icons

The font has no bold weight. For a heavier numeral/glyph (e.g. the `31`
on the calendar), fake it by overdrawing with a 1px offset:

```js
var b = Math.max(1, Math.floor(s / 80));
ctx.fillText(num, nx, ny);
ctx.fillText(num, nx + b, ny);
ctx.fillText(num, nx, ny + b);
ctx.fillText(num, nx + b, ny + b);
```

Use `'mono'` as the font name when the glyph is terminal-flavoured
(`system/terminal` uses `>_` in mono).

## E-ink rules

Same as everything else (see `design-system.md`): black on white,
2-3px strokes (thin lines vanish on e-ink), no gradients/shadows,
gray only for non-meaning decoration.
