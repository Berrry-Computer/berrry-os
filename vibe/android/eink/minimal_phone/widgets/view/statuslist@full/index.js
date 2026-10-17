// view.statuslist@full - a status checklist page for the pager (and anywhere).
// params: { items: [{label, status, note}], caption? }
//   status: 'done' | 'new' | 'gap' | 'blocked' | 'partial'
// Better than a flowchart for "what's integrated / what's missing": the shape
// is state, not sequence. e-ink: status is a drawn glyph + word, never colour.

var LABELS = { done: 'DONE', 'new': 'NEW', gap: 'GAP', blocked: 'BLOCKED', partial: 'PARTIAL' };

function glyph(ctx, status, x, y, s) {
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE);
  ctx.strokeRect(x, y, s, s);
  if (status === 'done' || status === 'new') {
    ctx.fillRect(x, y, s, s);
  } else if (status === 'partial') {
    ctx.fillRect(x, y, Math.floor(s / 2), s);
  } else if (status === 'blocked') {
    ctx.drawLine(x, y, x + s, y + s);
    ctx.drawLine(x + s, y, x, y + s);
  } // gap = outline only
  ctx.setLineWidth(1);
}

module.exports = {
  name: 'view.statuslist',

  render: function (ctx, env) {
    var p = env.params || {};
    var items = p.items || [];
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var top = GAP;
    if (p.caption) {
      ctx.setFont(FONT.small);
      var capY = top + FONT.small;
      centerText(ctx, truncateText(ctx, String(p.caption), W - PAD * 2), capY, W);
      top = capY + GAP * 2;
    }

    var n = Math.max(1, items.length);
    var gs = 26;
    var avail = H - top - GAP;
    var rowH = Math.max(52, Math.min(96, Math.floor(avail / n)));

    for (var i = 0; i < items.length; i++) {
      var it = items[i] || {};
      var ry = top + i * rowH;
      if (ry + 40 > H) break;   // don't overflow the slot

      glyph(ctx, it.status, PAD, ry + 2, gs);

      var tx = PAD + gs + GAP;
      // right-aligned status word
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      var tag = LABELS[it.status] || '';
      var tagW = tag ? ctx.measureText(tag).width : 0;
      if (tag) rightText(ctx, tag, ry + 2, W - PAD);

      // label
      ctx.setFont(FONT.body);
      var labelW = W - tx - PAD - (tag ? tagW + GAP : 0);
      ctx.fillText(truncateText(ctx, String(it.label || ''), labelW), tx, ry + 2);

      // note (second line, indented under the label)
      if (it.note) {
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, String(it.note), W - tx - PAD), tx, ry + FONT.body + 8);
      }

      // row rule
      ctx.setColor('#000000');
      ctx.fillRect(PAD, ry + rowH - GAP, W - PAD * 2, RULE);
    }
  }
};
