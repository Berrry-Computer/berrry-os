// view.picture — one image, aspect-fit into the widget's rect, with a rule
// border and an optional caption. Made for deck slides ({type:'slide', spec:
// 'view.picture@full()', params:{path, caption}}); path is relative to
// vibe/data (or absolute). Draw-only: no input, no pager.

module.exports = {
  name: 'view.picture',

  render(ctx, env) {
    var p = env.params || {};
    var w = env.w, h = env.h;
    ctx.clear('#ffffff');
    var capH = 0;
    if (p.caption) {
      ctx.setFont(FONT.small);
      capH = ctx.measureText('Mg').height + GAP;
    }
    var boxH = Math.max(1, h - capH);
    var info = p.path ? env.imageInfo(p.path) : null;
    if (!info || !info.width) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      centerText(ctx, p.path ? 'Missing ' + p.path : 'No picture', Math.floor(boxH / 2) - 9, w);
      return;
    }
    // Fit, then frame exactly the drawn image.
    var dw = w - RULE * 2, dh = Math.floor(info.height * dw / info.width);
    if (dh > boxH - RULE * 2) { dh = boxH - RULE * 2; dw = Math.floor(info.width * dh / info.height); }
    var x = Math.floor((w - dw) / 2), y = RULE;
    env.image(p.path, x, y, dw, dh, env.screen && env.screen.eink ? { dither: 'bayer', levels: 8 } : undefined);
    ctx.setColor('#000000');
    ctx.setLineWidth(RULE);
    ctx.strokeRect(x - RULE, y - RULE, dw + RULE * 2, dh + RULE * 2);
    if (p.caption) {
      ctx.setFont(FONT.small);
      centerText(ctx, String(p.caption), y + dh + RULE + Math.floor(GAP / 2), w);
    }
  }
};
