// Map search — a standalone nav-stack screen (not an in-widget s.mode of the
// map). Searches Nominatim and returns {lat, lon, label} to whoever pushed it
// via navigateForResult; the map recenters on the result. Back with no pick
// just returns nothing.

var _results = null;    // Nominatim results (transient, not state)
var _searching = false;
var _error = null;

function runSearch(env, q) {
  if (!q || _searching) return;
  _searching = true; _results = null; _error = null;
  var url = 'https://nominatim.openstreetmap.org/search?q=' +
            encodeURIComponent(q) + '&format=json&limit=8';
  env.http(url, { headers: { 'User-Agent': 'VibeOS-Map/1.0' } }, function(res) {
    _searching = false;
    if (res.json && res.json.length) _results = res.json;
    else { _results = []; _error = 'No results'; }
  });
}

module.exports = {
  name: 'app.mapsearch',

  init: function (env) {
    initState(env, { q: '' });
    _results = null; _searching = false; _error = null;
  },

  render: function (ctx, env) {
    var W = env.w, H = env.h, s = env.state;
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    if (handleBack(env)) return;

    var y = drawHeader(ctx, env, 'Search');
    var inp = env.input;

    // Text input
    if (inp.key && inp.key !== 'Enter' && inp.key !== 'Backspace' && inp.text) {
      s.q += inp.text;
    }
    if (inp.key === 'Backspace') s.q = s.q.slice(0, -1);
    if (inp.key === 'Enter' && s.q) runSearch(env, s.q);

    y += GAP;
    var fieldW = W - PAD * 2 - 80 - GAP;
    drawTextField(ctx, env, s.q, PAD, y, fieldW, 44, 'q',
      { focused: true, placeholder: 'Place or address' });
    drawButton(ctx, env, 'Go', W - PAD - 80, y, 80, 44, 'go', { filled: true });
    if (inp.hit === 'go' && s.q) runSearch(env, s.q);
    y += 44 + GAP;

    if (_searching) { ctx.setFont(FONT.body); centerText(ctx, 'Searching...', y + 30, W); return; }
    if (_error) { ctx.setFont(FONT.body); centerText(ctx, _error, y + 30, W); return; }
    if (!_results) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'Type a place, press Enter', y + 30, W);
      return;
    }

    var rowH = 64;
    scrollList(ctx, env, {
      items: _results, y: y, h: H - y - PAD, rowH: rowH, stateKey: 'rscroll',
      renderItem: function (i, x, ry, w) {
        var r = _results[i];
        var id = 'r:' + i;
        env.hitZone(x, ry, w, rowH - GAP, id);
        if (env.input.hit === id) {
          returnResult(env, env.params && env.params._resultToken, {
            lat: parseFloat(r.lat), lon: parseFloat(r.lon),
            label: (r.display_name || '').split(',')[0]
          });
          return;
        }
        ctx.setColor('#000000'); ctx.setLineWidth(RULE);
        ctx.strokeRect(x, ry, w, rowH - GAP);
        ctx.setFont(FONT.body);
        ctx.fillText(truncateText(ctx, r.display_name || '', w - 16), x + 8, ry + 8);
        ctx.setFont(FONT.small);
        ctx.fillText(parseFloat(r.lat).toFixed(4) + ', ' + parseFloat(r.lon).toFixed(4),
          x + 8, ry + 8 + FONT.body + 4);
      }
    });
  },

  destroy: function (env) { _results = null; }
};
