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

  // Input is handled here; render() is draw-only. Result rows index the
  // module-level _results list, which this handler reads directly.
  onInput: function (events, env) {
    return eachInputEvent(env, events, function (env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var hit = (env.input || {}).hit;

      var field = fieldInput(env, s, 'q', { id: 'q', focused: true });
      if (field.submitted && s.q) { runSearch(env, s.q); return true; }
      if (hit === 'go' && s.q) { runSearch(env, s.q); return true; }

      if (hit && hit.indexOf('r:') === 0 && _results) {
        var r = _results[parseInt(hit.slice(2), 10)];
        if (!r) return false;
        returnResult(env, env.params && env.params._resultToken, {
          lat: parseFloat(r.lat), lon: parseFloat(r.lon),
          label: (r.display_name || '').split(',')[0]
        });
        return true;
      }

      return field.changed || pageListInput(env, { stateKey: 'rscroll' }).changed;
    });
  },

  render: function (ctx, env) {
    var W = env.w, H = env.h, s = env.state;
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Search');

    var fieldH = uiTouchSize(env, 44, { min: 44, max: 78 });
    ctx.setFont(FONT.body);
    var goW = Math.max(uiTouchSize(env, 80, { min: 80, max: 140 }), buttonWidth(ctx, 'Go'));
    var fieldW = W - PAD * 2 - goW - GAP;
    inputField(ctx, env, s, 'q', {
      id: 'q',
      managed: true,
      x: PAD,
      y: y,
      w: fieldW,
      h: fieldH,
      focused: true,
      placeholder: 'Place or address'
    });
    drawButton(ctx, env, 'Go', W - PAD - goW, y, goW, fieldH, 'go', { filled: true, size: FONT.body });
    y += fieldH + GAP * 2;

    if (_searching) { ctx.setFont(FONT.body); centerText(ctx, 'Searching...', y + GAP * 2, W); return; }
    if (_error) { ctx.setFont(FONT.body); centerText(ctx, _error, y + GAP * 2, W); return; }
    if (!_results) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'Type a place, press Enter', y + GAP * 2, W);
      return;
    }

    var rowH = uiTouchSize(env, 64, { min: 64, max: 116 });
    pageList(ctx, env, {
      items: _results, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'rscroll',
      managed: true,
      renderItem: function (i, x, ry, w) {
        var r = _results[i];
        env.hitZone(x, ry, w, rowH - GAP, 'r:' + i);
        ctx.setColor('#000000'); ctx.setLineWidth(uiLine(env, 2));
        ctx.strokeRect(x, ry, w, rowH - GAP);
        ctx.setLineWidth(1);
        ctx.setFont(FONT.body);
        var nameH = ctx.measureText('Mg').height;
        ctx.fillText(truncateText(ctx, r.display_name || '', w - GAP * 3), x + GAP * 1.5, ry + GAP);
        ctx.setFont(FONT.small);
        ctx.fillText(parseFloat(r.lat).toFixed(4) + ', ' + parseFloat(r.lon).toFixed(4),
          x + GAP * 1.5, ry + GAP + nameH + GAP / 2);
      }
    });
  },

  destroy: function (env) { _results = null; }
};
