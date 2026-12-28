// A list of words that open apps: the Home Screen widget surface's launcher
// (hosts/ios/WidgetSurface.h; docs/ios-berrry-os.md, "Home Screen widget").
// Each word's hit zone id is the app's spec, so a tap on the iOS widget opens
// that app, and a tap inside Berrry navigates to it. The list is
// data/home-words.json ([{"label": "notes", "spec": "app.notes@full"}, ...]),
// else the defaults below.
var DEFAULT_WORDS = [
  { label: 'notes', spec: 'app.notes@full' },
  { label: 'todo', spec: 'app.todo@full' },
  { label: 'calendar', spec: 'app.calendar@full' },
  { label: 'weather', spec: 'app.weather@full' },
  { label: 'terminal', spec: 'app.terminal@full' },
  { label: 'reader', spec: 'app.reader@full' },
  { label: 'music', spec: 'app.music@full' },
  { label: 'wine', spec: 'app.wine@full' },
];

function words(env) {
  var text = env.fs && env.fs.read ? env.fs.read('home-words.json') : null;
  if (text) {
    try {
      var list = JSON.parse(text).filter(function (w) {
        return w && typeof w.label === 'string' && /^app\.[a-z0-9._+-]+@[a-z]+$/.test(w.spec || '');
      });
      if (list.length) return list;
    } catch (e) {}
  }
  return DEFAULT_WORDS;
}

module.exports = {
  onInput(events, env) {
    for (var i = 0; i < events.length; i++) {
      var hit = events[i].hit;
      if (hit && hit.indexOf('app.') === 0) { env.navigate(hit + '()'); return true; }
    }
    return false;
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    ctx.setPaper(false);
    ctx.clear('#000000');
    ctx.setColor('#FFFFFF');
    var list = words(env);
    var pad = uiPx(env, 14);
    // As many rows as fit at a readable size; a small widget shows the first few.
    var minRow = uiPx(env, 26);
    var rows = Math.max(1, Math.min(list.length, Math.floor((H - pad * 2) / minRow)));
    var rowH = Math.min(uiPx(env, 44), Math.floor((H - pad * 2) / rows));
    var size = Math.max(12, Math.round(rowH * 0.62 / Math.max(1, uiScale(env))) );
    ctx.setFont(size * uiScale(env));
    var top = pad + Math.floor((H - pad * 2 - rowH * rows) / 2);
    for (var i = 0; i < rows; i++) {
      var y = top + i * rowH;
      var m = ctx.measureText(list[i].label);
      ctx.fillText(list[i].label, pad, y + Math.floor((rowH - m.height) / 2), W - pad * 2);
      env.hitZone(0, y, W, rowH, list[i].spec);
    }
  },
};
