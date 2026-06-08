var android = require('./_android.js');

// Heartbeat: how often to check the stream is still alive, and how many
// silent-drop reconnects to attempt before giving up. A WiFi<->cellular
// hand-off can take several seconds, so 6 tries * ~3s covers the gap.
var HEARTBEAT_MS = 3000;
var MAX_RECONNECT = 6;

// ── 80s receiver faceplate helpers ──

function drawScrew(ctx, cx, cy) {
  ctx.setLineWidth(2);
  ctx.drawCircle(cx, cy, 6);
  ctx.drawLine(cx - 3, cy + 3, cx + 3, cy - 3);
  ctx.setLineWidth(1);
}

// Cassette-deck key: thick cap border + inner bevel, inverts while pressed.
// opts.latched draws it held-down (filled) like a mechanical latching key.
// opts.label draws mono text instead of an icon (e.g. TUNE IN).
// opts.capH extends the tap target below the key, over the silkscreen caption.
function drawKey(ctx, env, icon, x, y, w, h, id, opts) {
  var isPressed = pressing(env, x, y, w, h + ((opts && opts.capH) || 0));
  var latched = opts && opts.latched;
  var show = latched ? !isPressed : isPressed;
  if (show) {
    ctx.fillRect(x, y, w, h);
    ctx.setColor('#FFFFFF');
  } else {
    ctx.setLineWidth(RULE);
    ctx.strokeRect(x, y, w, h);
  }
  ctx.setLineWidth(1);
  ctx.strokeRect(x + 5, y + 5, w - 10, h - 10);
  if (opts && opts.label) {
    ctx.setFont(16, 'mono');
    var m = ctx.measureText(opts.label);
    ctx.fillText(opts.label, x + Math.floor((w - m.width) / 2), y + Math.floor((h - m.height) / 2));
  } else {
    drawIcon(ctx, icon, x, y, w, h);
  }
  if (show) ctx.setColor('#000000');
  env.hitZone(x, y, w, h + ((opts && opts.capH) || 0), id);
}

// Silkscreen caption centered under a key
function keyCaption(ctx, label, x, y, w) {
  ctx.setFont(14, 'mono');
  var m = ctx.measureText(label);
  ctx.fillText(label, x + Math.floor((w - m.width) / 2), y);
}

module.exports = {
  name: 'Radio',

  init(env) {
    initState(env, {
      stations: [],
      loading: false,
      playing: false,
      current: null,
      scrollY: 0,
      query: '',
      editing: false,
      error: null,
      volume: 80,
      _playerHandle: -1,
    });
    // Re-adopt a stream that survived hot reload (live handle parked in
    // env.cache by radioPlay). If there's none, the handle in state is
    // stale (process restart) — forget it.
    if (!android.radioAdopt(env, env.state)) {
      env.state._playerHandle = -1;
      env.state.playing = false;
      env.state.buffering = false;
    }

    // Refetch if empty, or if a previously cached list still contains
    // http:// streams (unplayable — Android blocks cleartext).
    var stale = env.state.stations.length === 0;
    for (var i = 0; i < env.state.stations.length && !stale; i++) {
      if ((env.state.stations[i].url || '').indexOf('https:') !== 0) stale = true;
    }
    if (stale) fetchStations(env, '');
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (handleBack(env)) return;

    // --- Input handling ---
    if (!s.editing) {
      var k = env.input.key;
      if (k === 's') { s.editing = true; }
      else if (k === 'p') { togglePlay(env, s); }
      else if (k === 'n') { skipStation(env, s, 1); }
      else if (k === 'b') { skipStation(env, s, -1); }
      // Arrows are reserved for list scrolling (scrollList wires them up)
      else if (k === '-') { adjustVolume(env, s, -10); }
      else if (k === '=' || k === '+') { adjustVolume(env, s, 10); }
    } else {
      var k = env.input.key;
      var t = env.input.text;
      if (k === 'Backspace') { s.query = s.query.slice(0, -1); }
      else if (k === 'Enter') { s.editing = false; s.scrollY = 0; fetchStations(env, s.query); }
      else if (k === 'Escape') { s.editing = false; }
      else if (t && t.length === 1) { s.query += t; }
    }

    // --- Hit zone actions ---
    if (env.input.hit === 'search_field') { s.editing = true; env.timer(500); }
    if (env.input.hit === 'search_btn') { s.editing = false; s.scrollY = 0; fetchStations(env, s.query); }
    if (env.input.hit === 'btn_play') { togglePlay(env, s); }
    if (env.input.hit === 'btn_prev') { skipStation(env, s, -1); }
    if (env.input.hit === 'btn_next') { skipStation(env, s, 1); }
    if (env.input.hit === 'btn_vol_down') { adjustVolume(env, s, -10); }
    if (env.input.hit === 'btn_vol_up') { adjustVolume(env, s, 10); }
    if (env.input.hit === 'clear_search') { s.query = ''; }

    // --- Heartbeat: detect silent drops and auto-reconnect ---
    // MediaPlayer never tells us when a network stream dies (the common
    // cause: connectivity switches WiFi<->cellular). Poll isPlaying() while
    // we think we're playing; if it goes false, re-tune the same station a
    // few times before giving up. Gated on !buffering so an in-flight
    // (re)connect is never interrupted, and on a single in-flight poll.
    if (s.playing && !s.buffering && s.current != null) {
      env.timer(HEARTBEAT_MS);
      if (!env.scratch('healthPending')) {
        env.scratch('healthPending', true);
        android.radioIsPlaying(env, s, function(alive) {
          env.scratch('healthPending', false);
          if (!s.playing || s.buffering) return; // state moved on
          if (alive) { env.scratch('reconnects', 0); return; }
          var n = env.scratch('reconnects') || 0;
          if (n >= MAX_RECONNECT) {
            android.radioStop(env, s);
            s.error = 'stream dropped';
            env.scratch('reconnects', 0);
            return;
          }
          env.scratch('reconnects', n + 1);
          reconnect(env, s);
        });
      }
    } else if (!s.editing && !s.buffering) {
      // Idle: stop the recurring timer so e-ink isn't refreshed for nothing.
      env.cancelTimers();
    }

    // ══ Faceplate chrome ══
    ctx.setLineWidth(RULE);
    ctx.strokeRect(8, 8, W - 16, H - 16);
    ctx.setLineWidth(1);
    drawScrew(ctx, 22, 22);
    drawScrew(ctx, W - 22, 22);
    drawScrew(ctx, 22, H - 22);
    drawScrew(ctx, W - 22, H - 22);

    // ── Header: back, model plate, band badge ──
    var hy = 22;
    var backIsPressed = pressing(env, 0, 0, 120, 48);
    if (backIsPressed) {
      ctx.fillRect(0, 0, 120, 48);
      ctx.setColor('#FFFFFF');
    }
    drawIcon(ctx, 'back', 38, hy - 2, 18, 18);
    ctx.setFont(14, 'mono');
    ctx.fillText('BACK', 60, hy);
    if (backIsPressed) ctx.setColor('#000000');

    // Model plate (boxed, like a stamped badge)
    ctx.setFont(FONT.title);
    var model = 'RADIO RX-86';
    var mm = ctx.measureText(model);
    var plateW = mm.width + 28;
    var plateX = Math.floor((W - plateW) / 2);
    ctx.setLineWidth(RULE);
    ctx.strokeRect(plateX, 14, plateW, 36);
    ctx.setLineWidth(1);
    ctx.fillText(model, plateX + 14, 14 + Math.floor((36 - mm.height) / 2));

    ctx.setFont(14, 'mono');
    var badge = 'FM/ST';
    var bm = ctx.measureText(badge);
    ctx.fillText(badge, W - 44 - bm.width, hy);

    // Double pinstripe under header
    var y = 58;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    ctx.fillRect(PAD, y + RULE + 3, W - PAD * 2, 1);
    y += 12;

    // ── Tuning dial window ──
    var dialX = PAD, dialW = W - PAD * 2, dialH = 58;
    ctx.setLineWidth(RULE);
    ctx.strokeRect(dialX, y, dialW, dialH);
    ctx.setLineWidth(1);

    var scaleX = dialX + 16;
    var scaleW = dialW - 32;
    ctx.setFont(14, 'mono');
    var nLabels = 11; // 88..108 MHz every 2
    for (var li = 0; li < nLabels; li++) {
      var fx = scaleX + Math.floor(scaleW * li / (nLabels - 1));
      var lbl = String(88 + li * 2);
      var lm = ctx.measureText(lbl);
      ctx.fillText(lbl, fx - Math.floor(lm.width / 2), y + 6);
      ctx.fillRect(fx - 1, y + 26, 2, 14); // major tick
      if (li < nLabels - 1) {
        for (var ti = 1; ti < 4; ti++) {
          var sx = scaleX + Math.floor(scaleW * (li + ti / 4) / (nLabels - 1));
          ctx.fillRect(sx, y + 26, 1, 8); // minor tick
        }
      }
    }
    ctx.fillText('FM', dialX + 8, y + dialH - 18);
    var mhz = 'MHz';
    var mhzm = ctx.measureText(mhz);
    ctx.fillText(mhz, dialX + dialW - 8 - mhzm.width, y + dialH - 18);

    // Needle tracks position in the station list
    var nlen = s.stations.length;
    var frac = nlen > 1 ? (s.current == null ? 0 : s.current) / (nlen - 1) : 0;
    var nx = scaleX + Math.floor(scaleW * frac);
    ctx.fillRect(nx - 1, y + 4, 3, dialH - 8);

    // Tap dial to tune straight to that spot on the band
    env.hitZone(dialX, y, dialW, dialH, 'dial');
    if (env.input.hit === 'dial' && nlen > 0) {
      var dfrac = (env.input.touch.x - scaleX) / scaleW;
      var idx = Math.round(dfrac * (nlen - 1));
      if (idx < 0) idx = 0;
      if (idx >= nlen) idx = nlen - 1;
      s.current = idx;
      playStation(env, s, s.stations[idx].url);
    }
    y += dialH + GAP;

    // ── Search row ──
    var fieldH = 48;
    var goW = 110;
    var clearW = (s.query.length > 0 && !s.editing) ? 48 : 0;
    var fieldW = W - PAD * 2 - goW - GAP - (clearW ? clearW + GAP : 0);

    drawTextField(ctx, env, s.query, PAD, y, fieldW, fieldH, 'search_field', {
      focused: s.editing,
      placeholder: 'Search stations...'
    });

    var bx = PAD + fieldW + GAP;
    if (clearW) {
      drawKey(ctx, env, 'close', bx, y, clearW, fieldH, 'clear_search');
      bx += clearW + GAP;
    }
    drawKey(ctx, env, null, bx, y, goW, fieldH, 'search_btn', { label: 'TUNE IN' });
    y += fieldH + 10;

    // ── VFD display (black panel, white mono text) ──
    var dpX = PAD, dpW = W - PAD * 2, dpH = 86;
    ctx.fillRect(dpX, y, dpW, dpH);
    ctx.setColor('#FFFFFF');
    var dlx = dpX + 14;
    var dlw = dpW - 28;

    var st = (s.current != null) ? s.stations[s.current] : null;
    ctx.setFont(20, 'mono');
    var line1;
    if (s.loading) line1 = 'SCANNING...';
    else if (st) line1 = st.name.toUpperCase();
    else line1 = '-- SELECT STATION --';
    ctx.fillText(truncateText(ctx, line1, dlw), dlx, y + 10);

    ctx.setFont(14, 'mono');
    var line2 = '';
    if (s.error) {
      line2 = 'ERR ' + s.error;
    } else if (st) {
      if (st.cc || st.country) line2 += st.cc || st.country;
      if (st.tags) line2 += (line2 ? ' - ' : '') + st.tags;
      if (st.codec) line2 += (line2 ? ' | ' : '') + st.codec;
    }
    if (line2) ctx.fillText(truncateText(ctx, line2, dlw), dlx, y + 38);

    // Status row: preset / transport state left, volume + stereo right
    var stat = '';
    if (s.current != null) stat += 'P' + pad2(s.current + 1) + '  ';
    stat += s.buffering ? '~TUNING' : (s.playing ? '>PLAY' : ' STOP');
    ctx.fillText(stat, dlx, y + 60);
    var rstat = 'VOL ' + s.volume + (s.playing && !s.buffering ? '  ST' : '');
    var rm = ctx.measureText(rstat);
    ctx.fillText(rstat, dlx + dlw - rm.width, y + 60);
    ctx.setColor('#000000');
    if (s.buffering) env.timer(500);
    y += dpH + 10;

    // ── Transport keys (cassette-deck style) ──
    var keyH = 64;
    var skipW = 84, playW = 150;
    var totalW = skipW * 2 + playW + 14 * 2;
    var tbx = Math.floor((W - totalW) / 2);
    var captY = y + keyH + 4;

    drawKey(ctx, env, 'skip_prev', tbx, y, skipW, keyH, 'btn_prev', { capH: 22 });
    keyCaption(ctx, 'DOWN', tbx, captY, skipW);
    tbx += skipW + 14;
    drawKey(ctx, env, s.playing ? 'stop' : 'play', tbx, y, playW, keyH, 'btn_play',
      { latched: s.playing, capH: 22 });
    keyCaption(ctx, 'PLAY/STOP', tbx, captY, playW);
    tbx += playW + 14;
    drawKey(ctx, env, 'skip_next', tbx, y, skipW, keyH, 'btn_next', { capH: 22 });
    keyCaption(ctx, 'UP', tbx, captY, skipW);
    y += keyH + 22;

    // ── Volume fader ──
    var volH = 48;
    var volKeyW = 48;
    drawKey(ctx, env, 'minus', PAD, y, volKeyW, volH, 'btn_vol_down');
    drawKey(ctx, env, 'plus', W - PAD - volKeyW, y, volKeyW, volH, 'btn_vol_up');

    var trkX = PAD + volKeyW + 16;
    var trkW = W - (PAD + volKeyW + 16) * 2;
    var trkCY = y + 14;
    // tick ruler
    for (var vi = 0; vi <= 10; vi++) {
      var vx = trkX + Math.floor(trkW * vi / 10);
      ctx.fillRect(vx - 1, trkCY - 10, 2, vi % 5 === 0 ? 10 : 6);
    }
    // track + knob
    ctx.fillRect(trkX, trkCY + 2, trkW, RULE);
    var knobX = trkX + Math.floor(trkW * s.volume / 100);
    ctx.fillRect(knobX - 7, trkCY - 8, 14, 22);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(knobX - 1, trkCY - 4, 2, 14); // grip line
    ctx.setColor('#000000');

    ctx.setFont(14, 'mono');
    ctx.fillText('MIN', trkX, y + volH - 14);
    keyCaption(ctx, 'VOLUME', trkX, y + volH - 14, trkW);
    var maxm = ctx.measureText('MAX');
    ctx.fillText('MAX', trkX + trkW - maxm.width, y + volH - 14);

    // Tap the fader to set volume directly
    env.hitZone(trkX - 8, y - 4, trkW + 16, volH, 'vol_bar');
    if (env.input.hit === 'vol_bar') {
      var vfrac = (env.input.touch.x - trkX) / trkW;
      s.volume = Math.max(0, Math.min(100, Math.round(vfrac * 10) * 10));
      android.radioSetVolume(env, s, s.volume / 100);
    }
    y += volH + GAP;

    // ── Preset memory list ──
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + 6;
    ctx.setFont(14, 'mono');
    ctx.fillText('PRESET MEMORY', PAD, y);
    var cnt = s.loading ? 'SCANNING...' : (s.stations.length + ' STATIONS');
    var cm = ctx.measureText(cnt);
    ctx.fillText(cnt, W - PAD - cm.width, y);
    y += 20;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + 4;

    var rowH = 56;
    var listH = H - y - 36;

    scrollList(ctx, env, {
      items: s.stations,
      y: y,
      h: listH,
      rowH: rowH,
      stateKey: 'scrollY',
      renderItem: function(i, x, iy, w) {
        var st = s.stations[i];
        var id = 'st_' + i;
        var isCurrent = s.current === i;
        var isPlaying = isCurrent && s.playing;

        if (isCurrent) {
          ctx.fillRect(x, iy, w, rowH - 2);
          ctx.setColor('#FFFFFF');
        }

        // Preset number, hardware-style
        ctx.setFont(18, 'mono');
        ctx.fillText(pad2(i + 1), x + GAP, iy + 8);
        var nameX = x + GAP + 38;

        ctx.setFont(FONT.body);
        var playIcon = isPlaying ? '>>  ' : '';
        var maxNameW = w - GAP - (nameX - x) - (playIcon ? ctx.measureText(playIcon).width : 0);
        var name = playIcon + truncateText(ctx, st.name, maxNameW);
        ctx.fillText(name, nameX, iy + 8);

        ctx.setFont(FONT.small);
        var meta = '';
        if (st.cc || st.country) meta += st.cc || st.country;
        if (st.tags) meta += (meta ? ' - ' : '') + st.tags;
        if (meta) {
          ctx.fillText(truncateText(ctx, meta, w - GAP - (nameX - x)), nameX, iy + 30);
        }

        if (isCurrent) ctx.setColor('#000000');

        if (!isCurrent) {
          ctx.fillRect(x + GAP, iy + rowH - RULE, w - GAP * 2, RULE);
        }

        env.hitZone(x, iy, w, rowH, id);

        if (env.input.hit === id) {
          if (isCurrent && s.playing) {
            android.radioStop(env, s);
          } else {
            s.current = i;
            playStation(env, s, st.url);
          }
        }
      }
    });
  },

  destroy(env) {
    env.cancelTimers();
    android.radioStop(env, env.state);
  }
};

function playStation(env, s, url) {
  s.error = null;
  env.scratch('reconnects', 0); // fresh user-initiated tune resets the budget
  android.radioPlay(env, s, url, function(err) {
    if (err) {
      // Strip java exception prefix for a readable one-liner
      s.error = err.replace(/^.*Exception:?\s*/, '').slice(0, 80) || 'stream failed';
    }
  });
}

// Re-tune the current station after a silent drop. Unlike playStation this
// keeps the heartbeat alive on failure (the new network may not be up yet),
// so the next tick retries until MAX_RECONNECT is hit.
function reconnect(env, s) {
  if (s.current == null || !s.stations[s.current]) return;
  s.error = 'reconnecting';
  android.radioPlay(env, s, s.stations[s.current].url, function(err) {
    if (err) {
      s.playing = true;    // radioPlay cleared these on failure; re-arm so
      s.buffering = false; // the heartbeat polls + retries on the next tick
    }
  });
}

function togglePlay(env, s) {
  if (s.playing) {
    android.radioStop(env, s);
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
  s.volume = Math.max(0, Math.min(100, s.volume + delta));
  android.radioSetVolume(env, s, s.volume / 100);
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
