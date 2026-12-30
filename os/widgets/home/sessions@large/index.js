// Agent sessions for the iOS Home Screen widget surface (hosts/ios/
// WidgetSurface.h): a search bar and the newest Claude / Codex / Fx sessions
// from data/widgets/sessions.json (services/widget_feed).
//
// Zone ids are what a tap opens (BerrryWidgets.swift makes each app.* id a
// berrry:// link): the search bar opens the session search with the keyboard
// up, a row resumes its session (app.agentlink@full). A `time:<ms>` zone is
// not drawn here: the widget lays iOS's own relative time ("2 min ago") over
// it, so it stays right between redraws.
function sessions(env) {
  try {
    var data = JSON.parse(env.fs.read('widgets/sessions.json') || 'null');
    return data && data.sessions instanceof Array ? data.sessions : [];
  } catch (e) { return []; }
}

function link(s) {
  return 'app.agentlink@full?provider=' + encodeURIComponent(s.provider) + '&id=' + encodeURIComponent(s.id);
}

module.exports = {
  onInput(events, env) {
    for (var i = 0; i < events.length; i++) {
      var hit = events[i].hit;
      if (hit && hit.indexOf('app.') === 0) { env.navigate('app.claude@full()'); return true; }
    }
    return false;
  },

  render(ctx, env) {
    var W = env.w, H = env.h, k = uiScale(env);
    ctx.clear(THEME.bg);
    var pad = uiPx(env, 12);
    // Search bar.
    var barH = Math.min(uiPx(env, 36), Math.floor(H * 0.28));
    // Search field, drawn the way drawTextField draws one: an ink outline.
    ctx.setColor(THEME.ink);
    ctx.setLineWidth(Math.max(1, Math.round(k))); // 1 pt: RULE (3 pt) is heavy at widget size
    ctx.strokeRect(pad, pad, W - pad * 2, barH);
    // Magnifier drawn, not a glyph (not every font has U+2315).
    var r = Math.round(barH * 0.16), cx = pad + Math.round(barH * 0.55), cy = pad + Math.round(barH * 0.46);
    ctx.setLineWidth(Math.max(2, Math.round(barH * 0.06)));
    ctx.drawCircle(cx, cy, r);
    ctx.drawLine(cx + Math.round(r * 0.7), cy + Math.round(r * 0.7), cx + Math.round(r * 1.6), cy + Math.round(r * 1.6));
    ctx.setFont(Math.round(barH * 0.42));
    var m = ctx.measureText('Search or ask…');
    ctx.fillText('Search or ask…', cx + r * 3, pad + Math.floor((barH - m.height) / 2));
    env.hitZone(0, 0, W, pad + barH + Math.floor(pad / 2), 'app.agentlink@full?search=1');

    var list = sessions(env);
    var top = pad * 2 + barH, avail = H - top - pad;
    var rowH = Math.max(uiPx(env, 28), Math.min(uiPx(env, 34), Math.floor(avail / 4)));
    var rows = Math.max(0, Math.min(list.length, Math.floor(avail / rowH)));
    if (!list.length) {
      ctx.setColor(THEME.ink);
      ctx.setFont(Math.round(14 * k));
      ctx.fillText('No agent sessions yet', pad, top + uiPx(env, 8));
      return;
    }
    var fs = Math.round(rowH * 0.4);
    var timeW = Math.round(fs * 5.5);
    for (var i = 0; i < rows; i++) {
      var s = list[i], y = top + i * rowH;
      ctx.setColor(THEME.ink);
      if (i) ctx.fillRect(pad, y, W - pad * 2, Math.max(1, Math.round(k)));
      ctx.setFont(fs);
      var th = ctx.measureText('Ag').height, ty = y + Math.floor((rowH - th) / 2);
      // Live dot, provider, title.
      var x = pad;
      if (s.live) { ctx.fillCircle(x + Math.round(fs * 0.25), y + Math.floor(rowH / 2), Math.max(2, Math.round(fs * 0.22))); }
      x += Math.round(fs * 0.8);
      ctx.fillText(s.provider, x, ty);
      x += Math.round(fs * 3.6);
      ctx.fillText(s.title || '(untitled)', x, ty, Math.max(10, W - pad - timeW - x - pad));
      env.hitZone(0, y, W, rowH, link(s));
      if (s.mtime) env.hitZone(W - pad - timeW, y, timeW, rowH, 'time:' + Math.round(s.mtime));
    }
  }
};
