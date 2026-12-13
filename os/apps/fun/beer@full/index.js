// A pocket pint, inspired by the original phone beer novelty apps.
module.exports = {
  name: 'app.beer',
  params: {},
  init(env) { env.state.level = 5; },
  onInput(events, env) {
    return eachInputEvent(env, events, function(e) {
      var hit = e.input.hit, key = e.input.key;
      if (hit === 'drink' || key === ' ' || key === 'Enter') {
        if (e.state.level > 0) e.state.level--;
        else e.state.level = 5;
        return true;
      }
      if (hit === 'refill' || key === 'r' || key === 'R') {
        e.state.level = 5;
        return true;
      }
      return false;
    });
  },
  render(ctx, env) {
    var w = env.w, h = env.h, level = env.state.level;
    ctx.clear('#ffffff');
    var top = drawHeader(ctx, env, 'Beer');
    var buttonH = uiTouchSize(env, 56);
    var bottom = h - buttonH - PAD * 3;
    var gh = Math.max(80, bottom - top - uiSize(85, env));
    var gw = Math.min(w * 0.68, gh * 0.62);
    var x = (w - gw) / 2, y = top + uiSize(28, env);
    var inset = Math.max(4, gw * 0.035);
    var innerX = x + inset, innerW = gw - inset * 2;
    var innerBottom = y + gh - inset;
    var beerH = (gh - inset * 2) * level / 5;

    // Dark, bubbly beer also reads clearly on a monochrome display.
    ctx.setColor('#b77a20');
    if (beerH > 0) ctx.fillRect(innerX, innerBottom - beerH, innerW, beerH);
    ctx.setColor('#f6e5ad');
    if (beerH > 0) {
      var foamY = innerBottom - beerH;
      var foamH = Math.min(gh * 0.085, beerH * 0.45);
      ctx.fillRect(innerX, foamY, innerW, foamH);
      for (var i = 0; i < 6; i++) {
        ctx.fillCircle(innerX + innerW * (i + 0.5) / 6, foamY + foamH, foamH * 0.45);
      }
      ctx.setColor('#f4ce78');
      for (var j = 0; j < 14; j++) {
        var bx = innerX + innerW * (0.12 + ((j * 37) % 76) / 100);
        var by = innerBottom - beerH * (0.12 + ((j * 23) % 70) / 100);
        if (by > foamY + foamH * 1.5) ctx.fillCircle(bx, by, Math.max(2, gw * (0.008 + (j % 3) * 0.003)));
      }
    }
    ctx.setColor('#000000');
    ctx.setLineWidth(Math.max(3, gw * 0.018));
    ctx.drawLine(x, y, x + gw, y);
    ctx.drawLine(x, y, x + gw * 0.06, y + gh);
    ctx.drawLine(x + gw, y, x + gw * 0.94, y + gh);
    ctx.drawLine(x + gw * 0.06, y + gh, x + gw * 0.94, y + gh);
    ctx.setLineWidth(1);
    env.hitZone(x, y, gw, gh, 'drink');
    ctx.setFont(uiSize(FONT.small, env));
    centerText(ctx, level ? 'Tap the glass to drink' : 'Cheers! Tap to refill', bottom + GAP, w);
    drawButton(ctx, env, 'Refill', w * 0.25, h - buttonH - PAD, w * 0.5, buttonH, 'refill');
  }
};
