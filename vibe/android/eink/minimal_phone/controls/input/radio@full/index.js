// Playback goes through lib/_player.js, the one MediaPlayer shared with
// Music: leaving the app keeps the station on air, and tuning here silences
// whatever Music was playing. s.playing / s.buffering are mirrors of the
// player's status (see syncFromPlayer), kept because the faceplate reads them
// everywhere.
var player = require('./_player.js');

// Heartbeat: how often to check the stream is still alive, and how many
// silent-drop reconnects to attempt before giving up. A WiFi<->cellular
// hand-off can take several seconds, so 6 tries * ~3s covers the gap.
var HEARTBEAT_MS = 3000;
var MAX_RECONNECT = 6;

// ── Round-4 receiver helpers ──

// A vector icon centred in a key, drawn in the key's label colour (drawKey
// opts.draw). sz caps the square icon box (drawIcon insets its own glyph).
function iconDraw(ctx, icon, sz) {
  return function(x, y, w, h) {
    var b = Math.min(w, h, sz);
    drawIcon(ctx, icon, x + Math.floor((w - b) / 2), y + Math.floor((h - b) / 2), b, b);
  };
}

module.exports = {
  name: 'Radio',

  init(env) {
    if (!player.available(env)) return;   // no MediaPlayer off Android
    initState(env, {
      stations: [],
      loading: false,
      playing: false,
      current: null,
      scrollY: 0,
      query: '',
      focus: null,
      editing: false,
      error: null,
      volume: 80,
    });
    // A station started earlier keeps playing in the player: pick its preset
    // back up (by url) instead of showing STOP over a live stream.
    syncFromPlayer(env, env.state);

    // Refetch if empty, or if a previously cached list still contains
    // http:// streams (unplayable — Android blocks cleartext).
    var stale = env.state.stations.length === 0;
    for (var i = 0; i < env.state.stations.length && !stale; i++) {
      if ((env.state.stations[i].url || '').indexOf('https:') !== 0) stale = true;
    }
    if (stale) fetchStations(env, '');
  },

  // All input handled here; render() is draw-only so the heartbeat timer can
  // never re-trigger a tune/volume change. The dial and fader need geometry
  // that only render can compute -- it publishes them through env.cache.
  onInput(events, env) {
    if (!player.available(env)) return false;   // let Back pop; nothing else to handle
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      syncFromPlayer(env, s);
      if (handleBack(env)) return true;

      var field = fieldInput(env, s, 'query', {
        id: 'search_field',
        focusKey: 'focus',
        keyboard: 'text',
        filter: 'text',
        hideOnSubmit: true
      });
      s.editing = field.focused;
      if (field.submitted) {
        s.scrollY = 0;
        fetchStations(env, s.query);
        return true;
      }
      if (field.handled) return { handled: true, repaint: field.repaint };

      if (s.focus !== 'search_field') {
        var k = env.input.key;
        if (k === 'p') { togglePlay(env, s); return true; }
        if (k === 'n') { skipStation(env, s, 1); return true; }
        if (k === 'b') { skipStation(env, s, -1); return true; }
        // Arrows are reserved for list paging (pageListInput wires them up)
        if (k === '-') { adjustVolume(env, s, -10); return true; }
        if (k === '=' || k === '+') { adjustVolume(env, s, 10); return true; }
      }

      var hit = env.input.hit;
      if (hit === 'search_btn') { s.focus = null; s.editing = false; env.hideKeyboard(); s.scrollY = 0; fetchStations(env, s.query); return true; }
      if (hit === 'btn_play') { togglePlay(env, s); return true; }
      if (hit === 'btn_prev') { skipStation(env, s, -1); return true; }
      if (hit === 'btn_next') { skipStation(env, s, 1); return true; }
      if (hit === 'btn_vol_down') { adjustVolume(env, s, -10); return true; }
      if (hit === 'btn_vol_up') { adjustVolume(env, s, 10); return true; }
      if (hit === 'clear_search') { s.query = ''; s.focus = null; s.editing = false; env.hideKeyboard(); return true; }

      if (hit === 'dial') {
        var dg = env.cache('_dialGeom');
        var nlen = s.stations.length;
        if (dg && nlen > 0) {
          var dfrac = (env.input.touch.x - dg[0]) / dg[1];
          var idx = Math.round(dfrac * (nlen - 1));
          if (idx < 0) idx = 0;
          if (idx >= nlen) idx = nlen - 1;
          s.current = idx;
          playStation(env, s, s.stations[idx].url);
          return true;
        }
        return false;
      }

      if (hit === 'vol_bar') {
        var vg = env.cache('_volGeom');
        if (vg) {
          var vfrac = (env.input.touch.x - vg[0]) / vg[1];
          s.volume = clamp(Math.round(vfrac * 10) * 10, 0, 100);
          player.setVolume(env, s.volume / 100);
          return true;
        }
        return false;
      }

      if (hit && hit.indexOf('st_') === 0) {
        var i = parseInt(hit.slice(3), 10);
        var st = s.stations[i];
        if (st) {
          if (s.current === i && s.playing) stopRadio(env, s);
          else { s.current = i; playStation(env, s, st.url); }
          return true;
        }
        return false;
      }

      return pageListInput(env, { stateKey: 'scrollY' });
    });
  },

  render(ctx, env) {
    if (!player.available(env)) {
      drawUnavailable(ctx, env, 'Radio', 'Radio streams play through the Android media player.');
      return;
    }
    var s = env.state;
    var W = env.w, H = env.h;
    syncFromPlayer(env, s);
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // --- Heartbeat: detect silent drops and auto-reconnect ---
    // MediaPlayer never tells us when a network stream dies (the common
    // cause: connectivity switches WiFi<->cellular). Poll isPlaying() while
    // we think we're playing; if it goes false, re-tune the same station a
    // few times before giving up. Gated on !buffering so an in-flight
    // (re)connect is never interrupted, and on a single in-flight poll.
    // Only runs while the faceplate is on screen; in the background the
    // stream just plays until it drops.
    var reconnecting = !!env.scratch('reconnecting');
    if ((s.playing && !s.buffering && s.current != null) || (reconnecting && !s.buffering)) {
      env.timer(HEARTBEAT_MS);
      if (!env.scratch('healthPending')) {
        env.scratch('healthPending', true);
        player.isPlaying(env, function(alive) {
          env.scratch('healthPending', false);
          syncFromPlayer(env, s);
          if (s.buffering) return; // a (re)connect is in flight
          if (!s.playing && !env.scratch('reconnecting')) return; // user stopped
          if (alive) { env.scratch('reconnects', 0); env.scratch('reconnecting', false); return; }
          var n = env.scratch('reconnects') || 0;
          if (env.log) env.log('radio: heartbeat drop station=' + stationName(s) + ' reconnect=' + (n + 1) + '/' + MAX_RECONNECT);
          if (n >= MAX_RECONNECT) {
            stopRadio(env, s);
            s.error = 'stream dropped';
            if (env.log) env.log('radio: stream dropped; reconnect budget exhausted station=' + stationName(s));
            env.scratch('reconnects', 0);
            return;
          }
          env.scratch('reconnects', n + 1);
          reconnect(env, s);
        });
      }
    } else if (s.focus !== 'search_field' && !s.buffering) {
      // Idle: stop the recurring timer so e-ink isn't refreshed for nothing.
      env.cancelTimers();
    }

    // ── Header: Back, title, band indicator ──
    // The band caption carries the stereo pilot: 'FM' idle, 'Stereo' on air.
    var onAir = s.playing && !s.buffering;
    var y = drawHeader(ctx, env, 'Radio', { action: { label: onAir ? 'Stereo' : 'FM' } });
    y += GAP;

    // Controls keep a natural size on every screen; whatever height is left
    // goes to the preset list (round 4: tall screens grow content, not keys).
    var edge = uiLine(env, 2);
    ctx.setFont(FONT.small);
    var smallH = textHeight(ctx);

    // ── Tuning dial ──
    // Positional, not a real frequency: the needle tracks the preset index.
    var dialX = PAD, dialW = W - PAD * 2;
    var dialPad = GAP;
    var majorH = uiPx(env, 14), minorH = uiPx(env, 8);
    var dialH = dialPad + smallH + Math.floor(GAP / 2) + majorH + dialPad;
    ctx.setLineWidth(edge);
    ctx.strokeRect(dialX, y, dialW, dialH);
    ctx.setLineWidth(1);
    var scalePad = Math.max(uiPx(env, 16), Math.ceil(ctx.measureText('108').width / 2) + GAP);
    var scaleX = dialX + scalePad;
    var scaleW = dialW - scalePad * 2;
    var tickTop = y + dialPad + smallH + Math.floor(GAP / 2);
    var nLabels = 11; // 88..108 MHz every 2
    var tickW = uiLine(env, 2);
    for (var li = 0; li < nLabels; li++) {
      var fx = scaleX + Math.floor(scaleW * li / (nLabels - 1));
      var lbl = String(88 + li * 2);
      ctx.fillText(lbl, fx - Math.floor(ctx.measureText(lbl).width / 2), y + dialPad);
      ctx.fillRect(fx - Math.floor(tickW / 2), tickTop, tickW, majorH);
      if (li < nLabels - 1) {
        for (var ti = 1; ti < 4; ti++) {
          var sx = scaleX + Math.floor(scaleW * (li + ti / 4) / (nLabels - 1));
          ctx.fillRect(sx, tickTop + majorH - minorH, Math.max(1, Math.floor(tickW / 2)), minorH);
        }
      }
    }
    var nlen = s.stations.length;
    var frac = nlen > 1 ? (s.current == null ? 0 : s.current) / (nlen - 1) : 0;
    var nx = scaleX + Math.floor(scaleW * frac);
    var needleW = uiLine(env, 4);
    var needleTop = tickTop - Math.floor(GAP / 2);
    ctx.fillRect(nx - Math.floor(needleW / 2), needleTop, needleW, y + dialH - Math.floor(dialPad / 2) - needleTop);
    // Tap dial to tune straight to that spot on the band
    env.hitZone(dialX, y, dialW, dialH, 'dial');
    env.cache('_dialGeom', [scaleX, scaleW]);
    y += dialH + GAP;

    // ── Search row ──
    var fieldH = uiPx(env, 48);
    ctx.setFont(FONT.body);
    var goW = Math.ceil(ctx.measureText('Tune in').width) + GAP * 4;
    var clearW = (s.query.length > 0 && !s.editing) ? fieldH : 0;
    var searchCols = clearW
      ? layoutX(PAD, W - PAD * 2).split([-1, clearW, goW], GAP)
      : layoutX(PAD, W - PAD * 2).split([-1, goW], GAP);

    var search = inputField(ctx, env, s, 'query', {
      id: 'search_field',
      focusKey: 'focus',
      x: searchCols[0].x,
      y: y,
      w: searchCols[0].w,
      h: fieldH,
      keyboard: 'text',
      filter: 'text',
      placeholder: 'Search stations',
      hideOnSubmit: true,
      managed: true
    });
    s.editing = search.focused;

    var iconSz = fieldH;
    if (clearW) {
      drawKey(ctx, env, null, searchCols[1].x, y, searchCols[1].w, fieldH, 'clear_search',
        { draw: iconDraw(ctx, 'close', iconSz) });
    }
    var goCol = searchCols[searchCols.length - 1];
    drawKey(ctx, env, 'Tune in', goCol.x, y, goCol.w, fieldH, 'search_btn');
    y += fieldH + GAP * 2;

    // ── Now playing ──
    var st = (s.current != null) ? s.stations[s.current] : null;
    ctx.setFont(FONT.title, 'bold');
    var line1;
    if (s.loading) line1 = 'Scanning…';
    else if (st) line1 = st.name;
    else line1 = 'Select a station';
    ctx.fillText(truncateText(ctx, line1, W - PAD * 2), PAD, y);
    y += textHeight(ctx) + Math.floor(GAP / 2);

    ctx.setFont(FONT.small);
    var meta = '';
    if (s.error) {
      meta = 'Error: ' + s.error;
    } else if (st) {
      if (st.cc || st.country) meta += st.cc || st.country;
      if (st.tags) meta += (meta ? ' · ' : '') + st.tags;
      if (st.codec) meta += (meta ? ' · ' : '') + st.codec;
    }
    // Status: metadata/error left, transport state right, one measured row so
    // a transient error never overprints the state.
    var stat = s.buffering ? 'Tuning…' : (s.playing ? 'Playing' : 'Stopped');
    if (s.current != null) stat = 'Preset ' + (s.current + 1) + ' · ' + stat;
    var rm = ctx.measureText(stat);
    ctx.fillText(stat, W - PAD - rm.width, y);
    if (meta) ctx.fillText(truncateText(ctx, meta, W - PAD * 2 - rm.width - GAP * 2), PAD, y);
    if (s.buffering) env.timer(500);
    y += smallH + GAP * 2;

    // ── Transport keys ──
    var skipW = uiPx(env, 80), playW = uiPx(env, 144), keyGap = GAP * 2;
    var keyH = uiKeyHeight(env, uiPx(env, 56), { min: 56, max: 72 });
    var tIcon = keyH;
    var tbx = Math.floor((W - (skipW * 2 + playW + keyGap * 2)) / 2);
    drawKey(ctx, env, null, tbx, y, skipW, keyH, 'btn_prev', { draw: iconDraw(ctx, 'skip_prev', tIcon) });
    tbx += skipW + keyGap;
    drawKey(ctx, env, null, tbx, y, playW, keyH, 'btn_play',
      { on: s.playing, draw: iconDraw(ctx, s.playing ? 'stop' : 'play', tIcon) });
    tbx += playW + keyGap;
    drawKey(ctx, env, null, tbx, y, skipW, keyH, 'btn_next', { draw: iconDraw(ctx, 'skip_next', tIcon) });
    y += keyH + GAP * 2;

    // ── Volume: −/+ keys around a plain 2px bar ──
    var volH = uiPx(env, 48);
    var vIcon = volH;
    drawKey(ctx, env, null, PAD, y, volH, volH, 'btn_vol_down', { draw: iconDraw(ctx, 'minus', vIcon) });
    drawKey(ctx, env, null, W - PAD - volH, y, volH, volH, 'btn_vol_up', { draw: iconDraw(ctx, 'plus', vIcon) });
    var faderGap = GAP * 2;
    var trkX = PAD + volH + faderGap;
    var trkW = W - (PAD + volH + faderGap) * 2;
    ctx.setFont(FONT.small);
    var barH = uiPx(env, 12);
    var vBlockH = smallH + Math.floor(GAP / 2) + barH;
    var vTop = y + Math.floor((volH - vBlockH) / 2);
    ctx.fillText('Volume', trkX, vTop);
    var vlbl = String(s.volume);
    ctx.setFont(FONT.small, 'bold');
    ctx.fillText(vlbl, trkX + trkW - ctx.measureText(vlbl).width, vTop);
    var barY = vTop + smallH + Math.floor(GAP / 2);
    ctx.setLineWidth(edge);
    ctx.strokeRect(trkX, barY, trkW, barH);
    ctx.setLineWidth(1);
    var fillW = Math.floor(trkW * s.volume / 100);
    if (fillW > 0) ctx.fillRect(trkX, barY, fillW, barH);
    // Tap the bar to set volume directly
    env.hitZone(trkX - Math.floor(faderGap / 2), y, trkW + faderGap, volH, 'vol_bar');
    env.cache('_volGeom', [trkX, trkW]);
    y += volH + GAP * 2;

    // ── Presets ──
    y = sectionLabel(ctx, env, 'Presets', y,
      { right: s.loading ? 'Scanning…' : (s.stations.length + ' stations') });

    ctx.setFont(FONT.body, 'bold');
    var nameH = textHeight(ctx);
    var rowPadY = GAP;
    var rowH = Math.max(uiPx(env, 56), rowPadY * 2 + nameH + Math.floor(GAP / 2) + smallH);
    var listH = Math.max(0, H - y - PAD);
    ctx.setFont(FONT.body);
    var presetNumW = Math.ceil(ctx.measureText('00').width) + GAP * 2;
    var textTop = Math.floor((rowH - nameH - Math.floor(GAP / 2) - smallH) / 2);
    var metaDy = textTop + nameH + Math.floor(GAP / 2);

    pageList(ctx, env, {
      items: s.stations,
      y: y,
      h: listH,
      rowH: rowH,
      stateKey: 'scrollY',
      managed: true,
      renderItem: function(i, x, iy, w) {
        var st = s.stations[i];
        var id = 'st_' + i;
        var isCurrent = s.current === i;
        var isPlaying = isCurrent && s.playing;
        var pressed = env.input.pressed === id;
        var dark = isCurrent ? !pressed : pressed;

        if (dark) {
          ctx.fillRect(x, iy, w, rowH);
          ctx.setColor('#FFFFFF');
        }

        // Preset number, right-aligned in its column
        ctx.setFont(FONT.body);
        var num = String(i + 1);
        ctx.fillText(num, x + GAP + presetNumW - GAP * 2 - ctx.measureText(num).width, iy + textTop);
        var nameX = x + GAP + presetNumW;
        var textW = w - GAP - (nameX - x);

        var stateW = 0;
        if (isPlaying) {
          ctx.setFont(FONT.small);
          var pl = s.buffering ? 'Tuning…' : 'Playing';
          stateW = ctx.measureText(pl).width + GAP * 2;
          ctx.fillText(pl, x + w - GAP - ctx.measureText(pl).width, iy + textTop);
        }

        ctx.setFont(FONT.body, 'bold');
        ctx.fillText(truncateText(ctx, st.name, textW - stateW), nameX, iy + textTop);

        ctx.setFont(FONT.small);
        var meta = '';
        if (st.cc || st.country) meta += st.cc || st.country;
        if (st.tags) meta += (meta ? ' · ' : '') + st.tags;
        if (meta) ctx.fillText(truncateText(ctx, meta, textW), nameX, iy + metaDy);

        if (dark) ctx.setColor('#000000');
        else ctx.fillRect(x, iy + rowH - edge, w, edge);

        env.hitZone(x, iy, w, rowH, id);
      }
    });
  },

  // The stream is the player's, not ours: leaving keeps it on air.
  destroy(env) {
    env.cancelTimers();
    if (!player.available(env)) return;
    env.hideKeyboard();
  }
};

// Mirror the player's status into the widget state. Only a radio-owned
// player counts; when Music has taken it over this receiver shows STOP.
function syncFromPlayer(env, s) {
  if (player.nativeTransport(env)) player.poll(env);
  var ps = player.status(env);
  var ours = ps.source === 'radio' && ps.queue.length > 0;
  s.playing = ours && ps.playing;
  s.buffering = ours && ps.buffering;
  if (ours && (ps.playing || ps.buffering)) {
    var url = ps.queue[ps.index] && ps.queue[ps.index].path;
    var cur = s.current != null ? s.stations[s.current] : null;
    if (!cur || cur.url !== url) {
      for (var i = 0; i < s.stations.length; i++) {
        if (s.stations[i].url === url) { s.current = i; break; }
      }
    }
  }
}

function tune(env, s, url, cb) {
  var st = s.current != null ? s.stations[s.current] : null;
  player.setVolume(env, (s.volume == null ? 80 : s.volume) / 100);
  player.play(env, {
    queue: [{ name: (st && st.name) || 'Radio', path: url, stream: true }],
    index: 0,
    source: 'radio',
    label: (st && st.name) || 'Radio',
    owner: 'input.radio@full()',
    queueKey: 'radio',
    cb: cb
  });
  syncFromPlayer(env, s);
}

function stopRadio(env, s) {
  env.scratch('reconnecting', false);
  player.stop(env);
  syncFromPlayer(env, s);
}

function playStation(env, s, url) {
  s.error = null;
  env.scratch('reconnects', 0); // fresh user-initiated tune resets the budget
  env.scratch('reconnecting', false);
  if (env.log) env.log('radio: tune station=' + stationName(s));
  tune(env, s, url, function(err) {
    syncFromPlayer(env, s);
    if (err) {
      // Strip java exception prefix for a readable one-liner
      s.error = err.replace(/^.*Exception:?\s*/, '').slice(0, 80) || 'stream failed';
      if (env.log) env.log('radio: tune failed station=' + stationName(s) + ' err=' + s.error);
    } else if (env.log) {
      env.log('radio: tune ok station=' + stationName(s));
    }
  });
}

// Re-tune the current station after a silent drop. Unlike playStation this
// keeps the heartbeat alive on failure (the new network may not be up yet):
// the 'reconnecting' scratch flag keeps the timer armed so the next tick
// retries until MAX_RECONNECT is hit.
function reconnect(env, s) {
  if (s.current == null || !s.stations[s.current]) return;
  s.error = 'reconnecting';
  env.scratch('reconnecting', true);
  if (env.log) env.log('radio: reconnect start station=' + stationName(s));
  tune(env, s, s.stations[s.current].url, function(err) {
    syncFromPlayer(env, s);
    if (err) {
      if (env.log) env.log('radio: reconnect failed station=' + stationName(s) + ' err=' + String(err).slice(0, 80));
    } else {
      s.error = null;
      env.scratch('reconnecting', false);
      if (env.log) env.log('radio: reconnect ok station=' + stationName(s));
    }
  });
}

function stationName(s) {
  if (s.current == null || !s.stations || !s.stations[s.current]) return '-';
  return String(s.stations[s.current].name || 'Unknown').slice(0, 48);
}

function togglePlay(env, s) {
  if (s.playing || s.buffering) {
    stopRadio(env, s);
  } else if (s.current != null && s.stations[s.current]) {
    playStation(env, s, s.stations[s.current].url);
  }
}

function skipStation(env, s, dir) {
  if (s.stations.length === 0) return;
  var next;
  if (s.current == null) {
    next = dir > 0 ? 0 : s.stations.length - 1;
  } else {
    next = s.current + dir;
    if (next < 0) next = s.stations.length - 1;
    if (next >= s.stations.length) next = 0;
  }
  s.current = next;
  playStation(env, s, s.stations[next].url);
}

function adjustVolume(env, s, delta) {
  s.volume = clamp(s.volume + delta, 0, 100);
  player.setVolume(env, s.volume / 100);
}

function fetchStations(env, query) {
  var s = env.state;
  s.loading = true;
  s.error = null;

  var base = 'https://de1.api.radio-browser.info/json/stations/search';
  // is_https: cleartext http is blocked by Android (targetSdk 28, no
  // usesCleartextTraffic) — only https streams can actually play.
  var params = '?limit=50&order=clickcount&reverse=true&hidebroken=true&is_https=true';
  if (query && query.length > 0) {
    params += '&name=' + encodeURIComponent(query);
  } else {
    params += '&countrycode=US';
  }

  env.http(base + params, function(resp) {
    s.loading = false;
    if (resp.error) {
      s.error = resp.error;
      return;
    }
    try {
      var data = resp.json || JSON.parse(resp.body);
      s.stations = [];
      for (var i = 0; i < data.length; i++) {
        var d = data[i];
        if (d.url_resolved || d.url) {
          s.stations.push({
            name: d.name || 'Unknown',
            url: d.url_resolved || d.url,
            tags: (d.tags || '').split(',').slice(0, 3).join(', '),
            cc: d.countrycode || '',
            country: d.country || '',
            codec: d.codec || ''
          });
        }
      }
    } catch(e) {
      s.error = 'Parse error';
    }
  });
}
