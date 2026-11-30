// Notification design 1/4: the shape (docs/notification-access.md), drawn as
// three layers with arrows. Sized from env.h so it fits the pick modal.
var S = require('../next_a@full/_slide.js');

// Down arrow from (cx, y0) to (cx, y1) with a label to its right.
function arrow(ctx, cx, y0, y1, label) {
  ctx.setColor('#000000');
  ctx.fillRect(cx - 2, y0, 4, y1 - y0 - 10);
  ctx.fillPolygon([cx - 10, y1 - 12, cx + 10, y1 - 12, cx, y1]);
  if (label) {
    ctx.setFont(FONT.small, 'mono');
    ctx.fillText(label, cx + 16, (y0 + y1 - FONT.small) / 2);
  }
}

// Height of a layer showing n detail lines.
function layerH(n) { return 12 + FONT.small + 6 + FONT.body + 10 + n * (FONT.small + 6) + 6; }

// A layer: tag, title, then as many detail lines as fit in h.
function layer(ctx, x, y, w, h, tag, title, details, inv) {
  S.box(ctx, x, y, w, h, inv);
  ctx.setColor(inv ? '#FFFFFF' : '#000000');
  ctx.setFont(FONT.small, 'bold');
  ctx.fillText(tag, x + 14, y + 12);
  var ty = y + 12 + FONT.small + 6;
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(title, x + 14, ty, w - 28);
  ty += FONT.body + 10;
  ctx.setFont(FONT.small, 'mono');
  for (var i = 0; i < details.length && ty + FONT.small <= y + h - 8; i++) {
    ctx.fillText(details[i], x + 14, ty, w - 28);
    ty += FONT.small + 6;
  }
  ctx.setColor('#000000');
}

module.exports = { render: function (ctx, env) {
  ctx.clear('#FFFFFF');
  var y = S.title(ctx, env, 'NOTIFICATIONS 1/4', 'Java holds truth, JS pulls');
  var c = S.compact(env);
  var x = PAD, W = env.w - PAD * 2, cx = env.w / 2;

  // Height budget: two layers, two arrows, the reader row, a footnote.
  var foot = c ? 0 : FONT.small * 2 + 22;
  var avail = env.h - y - PAD - foot;
  var arrowH = Math.max(36, Math.min(56, Math.round(avail * 0.11)));
  var chipH = Math.max(44, Math.min(64, Math.round(avail * 0.14)));
  // Two detail lines when there is room for them, one otherwise.
  var lh = (avail - arrowH * 2 - chipH) / 2 >= layerH(2) ? layerH(2) : layerH(1);

  layer(ctx, x, y, W, lh, 'ANDROID · SYSTEM-BOUND', 'Notification listener',
        ['posted / removed  ->  rev++', 'open  cancel  action  reply'], true);
  y += lh;
  arrow(ctx, cx, y, y + arrowH, 'ping');
  y += arrowH;

  layer(ctx, x, y, W, lh, 'JS · ONE HEADLESS SERVICE', 'service.notif',
        ['rev changed?  ->  activeJson()', "__bus.emit('notif_changed')"], false);
  y += lh;
  arrow(ctx, cx, y, y + arrowH, "cacheShared('notif')");
  y += arrowH;

  // Readers: three chips sharing one row.
  var names = ['Shade', 'Home strip', 'Agents'];
  var cw = (W - GAP * 2) / 3;
  for (var i = 0; i < names.length; i++) {
    var bx = x + i * (cw + GAP);
    S.box(ctx, bx, y, cw, chipH, false);
    ctx.setFont(FONT.body, 'bold');
    var tw = ctx.measureText(names[i]).width;
    ctx.fillText(names[i], bx + (cw - tw) / 2, y + (chipH - FONT.body) / 2);
  }
  y += chipH;

  if (foot) {
    y += 22;
    ctx.setFont(FONT.small);
    ctx.fillText('Copies the shipped in-call path (snapshot + rev)', x, y, W);
    ctx.fillText('and the shake listener (one ping, no payload).', x, y + FONT.small + 6, W);
  }
} };
