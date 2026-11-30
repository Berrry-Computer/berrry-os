// Map search — a standalone nav-stack screen (not an in-widget s.mode of the
// map). Searches Nominatim and returns {lat, lon, label} to whoever pushed it
// via navigateForResult; the map recenters on the result. Back with no pick
// just returns nothing.

var _results = null;    // Nominatim results (transient, not state)
var _searching = false;
var _error = null;
var _gen = 0;           // bumped whenever the three above change (tree deps)

// Nominatim is strict: calendar locations like "3535 Lake Tahoe Blvd, South
// Lake Tahoe, CA 96150, USA, South Lake Tahoe, CA, 96150, US" (Google repeats
// the tail) or "Redwood room, 4th floor, 123 Market St, SF" find nothing.
// Try simpler forms in turn, then Photon (fuzzier, also OSM) as a last resort.
function queryVariants(q) {
  var out = [];
  function add(v) { v = v.trim(); if (v && out.indexOf(v) < 0) out.push(v); }
  add(q);
  var parts = q.split(',').map(function(p) { return p.trim(); }).filter(Boolean);
  // Cut at the first part that repeats an earlier one.
  var seen = {}, cut = [];
  for (var i = 0; i < parts.length; i++) {
    var k = parts[i].toLowerCase();
    if (seen[k]) break;
    seen[k] = true; cut.push(parts[i]);
  }
  add(cut.join(', '));
  // Drop floor/room/suite parts, then leading parts (venue names) one at a time.
  var plain = cut.filter(function(p) {
    return !/\b(floor|fl\.?|room|rm\.?|suite|ste\.?|unit|apt\.?|building|bldg)\b|^#/i.test(p);
  });
  add(plain.join(', '));
  // Never past the street line (it starts with the house number).
  for (var d = 1; d < plain.length - 1 && !/^\d/.test(plain[d - 1]); d++) add(plain.slice(d).join(', '));
  return out;
}

function runSearch(env, q) {
  if (!q || _searching) return;
  _searching = true; _results = null; _error = null; _gen++;
  var variants = queryVariants(q), vi = 0, netErr = null;
  function done(list, err) {
    _searching = false;
    _results = list || [];
    if (!_results.length) _error = err || 'No results';
    _gen++;
  }
  function photon() {
    var url = 'https://photon.komoot.io/api/?limit=8&q=' + encodeURIComponent(q);
    env.http(url, { headers: { 'User-Agent': 'VibeOS-Map/1.0' } }, function(res) {
      var f = (res.json && res.json.features) || [];
      done(f.map(function(x) {
        var p = x.properties || {}, c = (x.geometry && x.geometry.coordinates) || [];
        var street = [p.housenumber, p.street].filter(Boolean).join(' ');
        return { lat: c[1], lon: c[0],
                 display_name: [p.name, street, p.city, p.state, p.country].filter(Boolean).join(', ') };
      }), netErr);
    });
  }
  function next() {
    if (vi >= variants.length) { photon(); return; }
    var url = 'https://nominatim.openstreetmap.org/search?q=' +
              encodeURIComponent(variants[vi++]) + '&format=json&limit=8';
    env.http(url, { headers: { 'User-Agent': 'VibeOS-Map/1.0' } }, function(res) {
      if (res.json && res.json.length) { done(res.json); return; }
      if (isNetError(res)) { done([], netErrorText(res, env)); return; }
      next();
    });
  }
  next();
}

// A query handed over by lib/_intents.js openPlace (a tapped address): fill
// the field, search right away and go back to the map on the top hit (a
// tapped address names one place; Nominatim's near-duplicates add nothing).
// No hit leaves the search open with the query to edit.
var _autoPick = false;
function takeQuery(env) {
  var q = env.cacheShared && env.cacheShared('_mapsearchQuery');
  if (!q) return;
  env.cacheShared('_mapsearchQuery', null);
  env.state.q = String(q);
  _autoPick = true;
  runSearch(env, env.state.q);
}

module.exports = {
  name: 'app.mapsearch',

  init: function (env) {
    initState(env, { q: '' });
    _results = null; _searching = false; _error = null; _gen++;
    _autoPick = false;
    takeQuery(env);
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

  // Retained tree (uiTreeMode): header, the search row (field + Go), then a
  // message card or the paged results (ui.pageList). Without a layer engine
  // render() paints the same tree.
  layout: function (env) { autoTick(env); return uiTreeMode(env) ? searchTree(env) : null; },

  render: function (ctx, env) {
    autoTick(env);
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, searchTree(env));
  },

  destroy: function (env) { _results = null; }
};

function autoTick(env) {
  takeQuery(env);
  if (_autoPick && !_searching && _results) {
    _autoPick = false;
    if (_results.length) {
      var r = _results[0];
      returnResult(env, env.params && env.params._resultToken, {
        lat: parseFloat(r.lat), lon: parseFloat(r.lon),
        label: (r.display_name || '').split(',')[0]
      });
    }
  }
}

function searchTree(env) {
  var W = env.w, H = env.h, s = env.state;
  var hdr = ui.header(env, 'Search');
  var y = uiHeaderHeight(env);

  var fieldH = uiTouchSize(env, 44, { min: 44, max: 78 });
  var mc = env._ctx;
  mc.save();
  mc.setFont(FONT.body);
  var goW = Math.max(uiTouchSize(env, 80, { min: 80, max: 140 }), buttonWidth(mc, 'Go'));
  mc.restore();
  var fieldW = W - PAD * 2 - goW - GAP;
  // The field's per-frame duties (inputField does them while drawing, which a
  // kept canvas skips): its rect for fieldInput's outside-tap test and the
  // keyboard assertion.
  env.cache('_fieldRect:q', [PAD, y, fieldW, fieldH]);
  if (env.showKeyboard) env.showKeyboard('text');
  // The caret blinks on LCD: its phase is a dep, and the tick that wakes the
  // next phase is armed here (drawTextField arms it only when it repaints).
  _caretTick(env);
  var fy = y;
  // From y 0 (under the header card): a canvas at y 0 draws untranslated, so
  // the fractional field geometry rounds exactly as render() always did.
  var field = ui.canvas({
    key: 'field', x: 0, y: 0, w: W, h: Math.ceil(fy + fieldH + GAP * 2), origin: 'widget', zones: true,
    deps: [W, fy, fieldW, fieldH, goW, String(s.q == null ? '' : s.q),
           env.cache('_fieldCursor:q') || null, env.cache('_fieldSelection:q') || null,
           _caretVisible(env), (env.input || {}).pressed || null],
    transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#000000');
      ctx.setFont(FONT.body);
      inputField(ctx, env, s, 'q', {
        id: 'q',
        managed: true,
        x: PAD,
        y: fy,
        w: fieldW,
        h: fieldH,
        focused: true,
        placeholder: 'Place or address'
      });
      drawButton(ctx, env, 'Go', W - PAD - goW, fy, goW, fieldH, 'go', { filled: true, size: FONT.body });
    }
  }).enter({ opacity: 1, scale: 1 });
  y += fieldH + GAP * 2;

  var msg = _searching ? 'Searching...' : _error ? _error : !_results ? 'Type a place, press Enter' : null;
  if (msg) {
    var my = y;
    return ui.zstack({ key: 'search' }, [hdr, field, ui.canvas({
      key: 'msg', x: 0, y: my, w: W, h: H - my, origin: 'widget', deps: [msg, W, my],
      transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#000000');
        ctx.setFont(_results || _searching ? FONT.body : FONT.small);
        centerText(ctx, msg, my + GAP * 2, W);
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }

  var rowH = uiTouchSize(env, 64, { min: 64, max: 116 });
  return ui.zstack({ key: 'search' }, [hdr, field, ui.pageList(env, {
    items: _results, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'rscroll',
    version: _gen,
    renderItem: function (i, x, ry, w, ctx) {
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
  })]);
}
