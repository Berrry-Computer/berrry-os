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

## E-ink rules

Same as everything else (see `design-system.md`): black on white,
2-3px strokes (thin lines vanish on e-ink), no gradients/shadows,
gray only for non-meaning decoration.
