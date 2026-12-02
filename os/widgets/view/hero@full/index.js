// view.hero@full - a title/statement slide. One big idea, few words.
// params: { title, sub?, foot? }  (title can be \n-split into lines)
// e-ink: big black type on white, centered, a single rule for structure.

function fitFont(ctx, text, maxSize, maxW) {
  var s = maxSize;
  while (s > 16) {
    ctx.setFont(s, 'bold');
    if (ctx.measureText(text).width <= maxW) break;
    s -= 2;
  }
  return s;
}

module.exports = {
  name: 'view.hero',

  render: function (ctx, env) {
    var p = env.params || {};
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var maxW = W - PAD * 2;
    var lines = String(p.title || '').split('\n');

    // Measure a title block, vertically centered in the upper 60%.
    var titleSize = 46;
    for (var i = 0; i < lines.length; i++) {
      titleSize = Math.min(titleSize, fitFont(ctx, lines[i], 46, maxW));
    }
    var lineH = titleSize + 10;
    var blockH = lines.length * lineH;
    var cy = Math.floor(H * 0.40);
    var ty = cy - Math.floor(blockH / 2);

    ctx.setFont(titleSize, 'bold');
    for (var j = 0; j < lines.length; j++) {
      centerText(ctx, lines[j], ty + j * lineH, W);
    }

    // Rule under the title.
    var ruleY = ty + blockH + GAP * 2;
    ctx.fillRect(Math.floor(W * 0.25), ruleY, Math.floor(W * 0.5), RULE);

    // Subtitle.
    if (p.sub) {
      ctx.setFont(FONT.body);
      var subLines = String(p.sub).split('\n');
      for (var k = 0; k < subLines.length; k++) {
        centerText(ctx, subLines[k], ruleY + GAP * 2 + FONT.body + k * (FONT.body + 6), W);
      }
    }

    // Footer line.
    if (p.foot) {
      ctx.setFont(FONT.small);
      centerText(ctx, String(p.foot), H - PAD - FONT.small, W);
    }
  }
};
