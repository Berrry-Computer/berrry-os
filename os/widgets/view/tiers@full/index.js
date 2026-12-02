// view.tiers@full - a stacked "ladder" page for the pager (and anywhere).
// params: { tiers: [{tag, label, detail}] }
// For escalating levels (privilege tiers, a layer stack): top band = lowest,
// a left accent column fills more segments the further down you go, so the
// escalation reads at a glance. e-ink: solid fills + rules, no colour.

function wrap(ctx, text, maxW) {
  var words = String(text || '').split(' ');
  var lines = [], cur = '';
  for (var i = 0; i < words.length; i++) {
    var t = cur ? cur + ' ' + words[i] : words[i];
    if (ctx.measureText(t).width > maxW && cur) { lines.push(cur); cur = words[i]; }
    else cur = t;
  }
  if (cur) lines.push(cur);
  return lines;
}

module.exports = {
  name: 'view.tiers',

  render: function (ctx, env) {
    var p = env.params || {};
    var tiers = p.tiers || [];
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var n = Math.max(1, tiers.length);
    var top = GAP, gapY = GAP;
    var bandH = Math.floor((H - top - gapY * (n - 1) - GAP) / n);
    if (bandH < 72) bandH = 72;

    var accentW = 16;

    for (var i = 0; i < tiers.length; i++) {
      var t = tiers[i] || {};
      var by = top + i * (bandH + gapY);
      if (by + 50 > H) break;

      // band outline
      ctx.setColor('#000000');
      ctx.setLineWidth(RULE);
      ctx.strokeRect(PAD, by, W - PAD * 2, bandH);
      ctx.setLineWidth(1);

      // left accent column: n segments, first (i+1) filled = escalation
      var segH = Math.floor(bandH / n);
      for (var s = 0; s < n; s++) {
        var sy = by + s * segH;
        if (s <= i) ctx.fillRect(PAD, sy, accentW, segH);
        else { ctx.setLineWidth(1); ctx.strokeRect(PAD, sy, accentW, segH); }
      }

      var tx = PAD + accentW + GAP + 2;
      var innerW = W - tx - PAD - GAP;

      // tag (bold-ish via a filled pill)
      ctx.setColor('#000000');
      ctx.setFont(FONT.small, 'bold');
      var tag = String(t.tag || ('T' + i));
      var tw = ctx.measureText(tag).width;
      ctx.fillRect(tx, by + GAP, tw + GAP * 2, FONT.small + 8);
      ctx.setColor('#FFFFFF');
      ctx.fillText(tag, tx + GAP, by + GAP + 4);

      // label
      ctx.setColor('#000000');
      ctx.setFont(FONT.body, 'bold');
      ctx.fillText(truncateText(ctx, String(t.label || ''), innerW), tx, by + GAP + FONT.small + 12);

      // detail (wrapped, up to 2 lines)
      if (t.detail) {
        ctx.setFont(FONT.small);
        var lines = wrap(ctx, t.detail, innerW);
        var dy = by + GAP + FONT.small + 12 + FONT.body + 6;
        for (var l = 0; l < lines.length && l < 2; l++) {
          ctx.fillText(lines[l], tx, dy + l * (FONT.small + 4));
        }
      }
    }
  }
};
