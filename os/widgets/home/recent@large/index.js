// Recent Berrry apps for the iOS Home Screen widget surface (hosts/ios/
// WidgetSurface.h): words, newest first, from data/widgets/recent.json (the
// launcher writes it). Each zone id is the app's spec, so a tap opens it.
function recent(env) {
  try {
    var list = JSON.parse(env.fs.read('widgets/recent.json') || '[]');
    return (list instanceof Array ? list : []).filter(function(r) {
      return r && typeof r.label === 'string' && /^app\.[a-z0-9._+-]+@[a-z]+(\(\))?$/.test(r.spec || '');
    });
  } catch (e) { return []; }
}

function short(label) { return String(label).toLowerCase(); }

module.exports = {
  onInput(events, env) {
    for (var i = 0; i < events.length; i++) {
      var hit = events[i].hit;
      if (hit && hit.indexOf('app.') === 0) { env.navigate(hit.replace(/\(\)$/, '') + '()'); return true; }
    }
    return false;
  },

  render(ctx, env) {
    var W = env.w, H = env.h, k = uiScale(env);
    ctx.setPaper(false);
    ctx.clear('#000000');
    ctx.setColor('#FFFFFF');
    var pad = uiPx(env, 14);
    var list = recent(env);
    if (!list.length) {
      ctx.setFont(Math.round(14 * k));
      ctx.fillText('Open some apps in Berrry', pad, pad);
      return;
    }
    // Two columns when the widget is wide (medium), one when square (small).
    var cols = W > H * 1.5 ? 2 : 1;
    if (W > H * 1.5 && list.length > 4) cols = 3;
    var perCol = Math.ceil(Math.min(list.length, cols * 3) / cols);
    var colW = Math.floor((W - pad * 2) / cols);
    var rowH = Math.min(uiPx(env, 40), Math.floor((H - pad * 2) / Math.max(perCol, 1)));
    var size = Math.round(rowH * 0.55);
    ctx.setFont(size);
    var top = pad + Math.floor((H - pad * 2 - rowH * perCol) / 2);
    var n = Math.min(list.length, cols * perCol);
    for (var i = 0; i < n; i++) {
      var c = Math.floor(i / perCol), r = i % perCol;
      var x = pad + c * colW, y = top + r * rowH;
      var m = ctx.measureText(short(list[i].label));
      ctx.fillText(short(list[i].label), x, y + Math.floor((rowH - m.height) / 2), colW - pad);
      env.hitZone(x, y, colW, rowH, list[i].spec.replace(/\(\)$/, ''));
    }
  }
};
