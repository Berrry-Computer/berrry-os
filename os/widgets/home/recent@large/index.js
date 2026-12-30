// Recent Berrry apps for the iOS Home Screen widget surface (hosts/ios/
// WidgetSurface.h): launcher tiles (icon + label), newest first, from data/widgets/recent.json (the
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
    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var pad = uiPx(env, 12);
    var list = recent(env);
    if (!list.length) {
      ctx.setFont(Math.round(14 * k));
      ctx.fillText('Open some apps in Berrry', pad, pad);
      return;
    }
    // Launcher tiles (icon + label, as on Berrry's home screen), laid out to
    // the widget's shape: 2x2 small, 4x1 medium, 4x2 large, 6x2 extra large.
    var wide = W > H * 1.5, cols = wide ? (W > H * 2.6 ? 6 : 4) : (W > uiPx(env, 250) ? 4 : 2);
    var rows = wide ? (H > uiPx(env, 200) ? 2 : 1) : (W > uiPx(env, 250) ? 2 : 2);
    var n = Math.min(list.length, cols * rows);
    rows = Math.ceil(n / cols);
    var cellW = Math.floor((W - pad * 2) / cols), cellH = Math.floor((H - pad * 2) / Math.max(rows, 1));
    var labelSize = Math.max(Math.round(12 * k), Math.min(Math.round(15 * k), Math.floor(cellH * 0.16)));
    var icon = Math.max(8, Math.min(cellW - pad, cellH - labelSize - uiPx(env, 10), uiPx(env, 64)));
    var top = pad + Math.floor((H - pad * 2 - cellH * rows) / 2);
    ctx.setFont(labelSize);
    for (var i = 0; i < n; i++) {
      var x = pad + (i % cols) * cellW, y = top + Math.floor(i / cols) * cellH;
      var block = icon + uiPx(env, 6) + labelSize;
      var iy = y + Math.floor((cellH - block) / 2), ix = x + Math.floor((cellW - icon) / 2);
      var spec = list[i].spec.replace(/\(\)$/, '');
      env.renderIcon(spec + '()', { x: ix, y: iy, w: icon, h: icon });
      ctx.setColor(THEME.ink);
      ctx.setFont(labelSize);
      var label = short(list[i].label);
      ctx.setTextAlign('center');
      ctx.fillText(label, x + Math.floor(cellW / 2), iy + icon + uiPx(env, 6), cellW - uiPx(env, 4));
      ctx.setTextAlign('left');
      env.hitZone(x, y, cellW, cellH, spec);
    }
  }
};
