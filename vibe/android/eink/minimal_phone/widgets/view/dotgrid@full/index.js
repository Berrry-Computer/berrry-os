// view.dotgrid@full - a capability grid: one dot per item, filled = have,
// hollow = missing. Shows breadth/coverage at a glance (a presentation visual,
// not a table). params: { items: [{label, on}], cols?, caption? }
// e-ink: solid vs outline circle, label under each.

module.exports = {
  name: 'view.dotgrid',

  render: function (ctx, env) {
    var p = env.params || {};
    var items = p.items || [];
    var cols = p.cols || 4;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var top = GAP * 2;
    if (p.caption) {
      ctx.setFont(FONT.body);
      var capY = top + FONT.body;
      centerText(ctx, String(p.caption), capY, W);
      top = capY + GAP * 3;
    }

    var n = items.length;
    var rows = Math.max(1, Math.ceil(n / cols));
    var cellW = Math.floor((W - PAD * 2) / cols);
    var avail = H - top - GAP;
    var rowH = Math.min(140, Math.floor(avail / rows));
    var r = Math.min(Math.floor(cellW * 0.22), Math.floor(rowH * 0.30));

    for (var i = 0; i < n; i++) {
      var it = items[i] || {};
      var col = i % cols, row = Math.floor(i / cols);
      var cx = PAD + col * cellW + Math.floor(cellW / 2);
      var cyDot = top + row * rowH + r + GAP;

      ctx.setColor('#000000');
      if (it.on === false) {
        ctx.setLineWidth(RULE);
        ctx.drawCircle(cx, cyDot, r);
        ctx.setLineWidth(1);
      } else {
        ctx.fillCircle(cx, cyDot, r);
      }

      // label under the dot (two short lines allowed on space)
      ctx.setFont(FONT.small);
      var label = truncateText(ctx, String(it.label || ''), cellW - GAP);
      var lm = ctx.measureText(label);
      ctx.fillText(label, cx - Math.floor(lm.width / 2), cyDot + r + GAP + 2);
    }
  }
};
