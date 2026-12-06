// _officelist.js -- the file list the office apps (sheet, deck, doc) open on:
// newest first, one row per file (bold name, a detail line under it), paged
// when there are more than fit. Each row is a 'file:<id>' zone; the app opens
// what was tapped. The empty state stays the app's own.
//
//   draw(ctx, env, y, items, rowH)  items [{id, name, mtime, detail}];
//                                   detail: a string or fn(item, stamp) ->
//                                   string, called for shown rows only
//   input(env)    -> repaint?       swipes, arrows and pager taps (onInput)
//   stamp(mtime)  -> '14:05' today, else '3/5'

var KEY = 'listPage';

function stamp(mtime) {
  var when = new Date(mtime), now = new Date();
  return when.toDateString() === now.toDateString()
    ? pad2(when.getHours()) + ':' + pad2(when.getMinutes())
    : (when.getMonth() + 1) + '/' + when.getDate();
}

function draw(ctx, env, y, items, rowH) {
  items = items.slice().sort(function (a, b) { return b.mtime - a.mtime; });
  var W = env.w, h = env.h - y - PAD;
  if (items.length > Math.max(1, Math.floor(h / rowH))) h = env.h - y - uiPagerHeight(env);
  var top = Math.round(rowH / 6), sub = Math.round(rowH * 7 / 12);
  pageList(ctx, env, {
    items: items, y: y, h: h, rowH: rowH, margin: 0, stateKey: KEY, managed: true,
    renderItem: function (i, x, ry) {
      var it = items[i];
      env.hitZone(0, ry, W, rowH, 'file:' + it.id);
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText(it.name, PAD, ry + top, W - PAD * 2);
      ctx.setFont(FONT.small);
      var d = typeof it.detail === 'function' ? it.detail(it, stamp(it.mtime)) : it.detail;
      if (d) ctx.fillText(d, PAD, ry + sub, W - PAD * 2);
      ctx.fillRect(PAD, ry + rowH - 1, W - PAD * 2, 1);
    }
  });
}

function input(env) { return pageListInput(env, { stateKey: KEY }); }

module.exports = { draw: draw, input: input, stamp: stamp };
