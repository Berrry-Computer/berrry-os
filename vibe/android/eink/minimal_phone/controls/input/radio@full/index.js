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

// ── 80s receiver faceplate helpers ──

function drawScrew(ctx, env, cx, cy) {
  var r = uiSize(6, env, { min: 6, max: 9 });
  ctx.setLineWidth(2);
  ctx.drawCircle(cx, cy, r);
  ctx.drawLine(cx - Math.floor(r / 2), cy + Math.floor(r / 2), cx + Math.floor(r / 2), cy - Math.floor(r / 2));
  ctx.setLineWidth(1);
}

// Cassette-deck key: thick cap border + inner bevel, inverts while pressed.
// opts.latched draws it held-down (filled) like a mechanical latching key.
// opts.label draws mono text instead of an icon (e.g. TUNE IN).
// opts.capH extends the tap target below the key, over the silkscreen caption.
function drawKey(ctx, env, icon, x, y, w, h, id, opts) {
  var bevel = uiSize(5, env, { min: 5, max: 8 });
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
  ctx.strokeRect(x + bevel, y + bevel, w - bevel * 2, h - bevel * 2);
  if (opts && opts.label) {
    ctx.setFont(FONT.label, 'mono');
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
  ctx.setFont(FONT.label, 'mono');
  var m = ctx.measureText(label);
  ctx.fillText(label, x + Math.floor((w - m.width) / 2), y);
}

module.exports = {
  name: 'Radio',

  init(env) {
    if (!env.audio && !hasJni(env, 'audio')) return;   // no MediaPlayer off Android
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
    if (!env.audio && !hasJni(env, 'audio')) return false;   // let Back pop; nothing else to handle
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
    if (!env.audio && !hasJni(env, 'audio')) {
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

    // ══ Faceplate chrome ══
    // Minimal Phone full-screen mode reports enough height to miss the old
    // height-only compact breakpoint, but 600px width still needs dense chrome
    // so the preset memory list is useful.
    var narrowW = W <= 640;
    var compactH = H < 760 || narrowW;
    var tightH = H < 700;
    var vGap = tightH ? 4 : (compactH ? 5 : GAP);
    var frameInset = compactH ? uiSize(6, env, { min: 6, max: 12 }) : uiSize(8, env, { min: 8, max: 16 });
    var screwInset = compactH ? uiSize(18, env, { min: 18, max: 28 }) : uiSize(22, env, { min: 22, max: 34 });
    var smallGap = tightH ? 4 : (compactH ? 5 : uiSize(6, env, { min: 6, max: 10 }));
    var chromeGap = tightH ? 5 : (compactH ? 6 : uiSize(10, env, { min: 10, max: 18 }));
    ctx.setLineWidth(RULE);
    ctx.strokeRect(frameInset, frameInset, W - frameInset * 2, H - frameInset * 2);
    ctx.setLineWidth(1);
    drawScrew(ctx, env, screwInset, screwInset);
    drawScrew(ctx, env, W - screwInset, screwInset);
    drawScrew(ctx, env, screwInset, H - screwInset);
    drawScrew(ctx, env, W - screwInset, H - screwInset);

    // ── Header: back, model plate, band badge ──
    // This faceplate has bespoke chrome rather than drawHeader(), so apply the
    // physical top clearance explicitly. The outer frame/screws are decorative;
    // all interactive header content starts below the cutout/corner arc.
    var screenTop = uiHeaderTopInset(env);
    var headerY = screenTop + PAD;
    var backW = uiTouchSize(env, 120, { min: 120, max: 184 });
    var backH = compactH ? uiTouchSize(env, 42, { min: 42, max: 58 }) : uiTouchSize(env, 48, { min: 48, max: 68 });
    var backIcon = uiIconSize(env, 18, { min: 18, max: 28 });
    var backIsPressed = pressing(env, 0, screenTop, backW, PAD + backH);
    if (backIsPressed) {
      ctx.fillRect(0, screenTop, backW, PAD + backH);
      ctx.setColor('#FFFFFF');
    }
    ctx.setFont(FONT.label, 'mono');
    var backM = ctx.measureText('BACK');
    var backTextX = PAD + backIcon + Math.floor(GAP / 2);
    var backY = headerY + Math.floor((backH - backM.height) / 2);
    drawIcon(ctx, 'back', PAD, backY + Math.floor((backM.height - backIcon) / 2), backIcon, backIcon);
    ctx.fillText('BACK', backTextX, backY);
    if (backIsPressed) ctx.setColor('#000000');
    // This receiver uses custom header chrome instead of drawHeader(), so it
    // must publish the canonical Back id itself. Addressed dispatch drops a
    // bare-space tap before legacy render-time geometry can inspect it.
    env.hitZone(0, screenTop, backW, PAD + backH, 'back_btn');

    // Model plate (boxed, like a stamped badge)
    ctx.setFont(FONT.title);
    var model = 'RADIO RX-86';
    var mm = ctx.measureText(model);
    var platePadX = uiSize(14, env, { min: 14, max: 24 });
    var plateH = Math.max(
      compactH ? uiTouchSize(env, 30, { min: 30, max: 44 }) : uiTouchSize(env, 36, { min: 36, max: 56 }),
      mm.height + smallGap * 2
    );
    var plateW = mm.width + platePadX * 2;
    var plateX = Math.floor((W - plateW) / 2);
    ctx.setLineWidth(RULE);
    ctx.strokeRect(plateX, headerY, plateW, plateH);
    ctx.setLineWidth(1);
    ctx.fillText(model, plateX + platePadX, headerY + Math.floor((plateH - mm.height) / 2));

    ctx.setFont(FONT.label, 'mono');
    var badge = 'FM/ST';
    var bm = ctx.measureText(badge);
    ctx.fillText(badge, W - PAD - bm.width, headerY + Math.floor((plateH - bm.height) / 2));

    // Double pinstripe under header
    var y = headerY + plateH + vGap;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    ctx.fillRect(PAD, y + RULE + Math.max(3, Math.floor(GAP / 3)), W - PAD * 2, 1);
    y += RULE + chromeGap;

    // ── Tuning dial window ──
    var dialX = PAD, dialW = W - PAD * 2;
    var dialH = tightH ? uiSize(42, env, { min: 42, max: 58 }) :
      (compactH ? uiSize(48, env, { min: 48, max: 68 }) : uiSize(58, env, { min: 58, max: 88 }));
    ctx.setLineWidth(RULE);
    ctx.strokeRect(dialX, y, dialW, dialH);
    ctx.setLineWidth(1);

    var scalePad = uiSize(16, env, { min: 16, max: 28 });
    ctx.setFont(FONT.label, 'mono');
    var fmM = ctx.measureText('FM');
    var mhz = 'MHz';
    var mhzm = ctx.measureText(mhz);
    var scaleX = dialX + Math.max(scalePad, Math.ceil(fmM.width) + scalePad);
    var scaleR = dialX + dialW - Math.max(scalePad, Math.ceil(mhzm.width) + scalePad);
    var scaleW = scaleR - scaleX;
    var tickTop = y + Math.floor(dialH * (tightH ? 0.32 : 0.45));
    var majorH = tightH ? uiSize(20, env, { min: 20, max: 28 }) : uiSize(14, env, { min: 14, max: 22 });
    var minorH = tightH ? uiSize(12, env, { min: 12, max: 18 }) : uiSize(8, env, { min: 8, max: 14 });
    var nLabels = 11; // 88..108 MHz every 2
    for (var li = 0; li < nLabels; li++) {
      var fx = scaleX + Math.floor(scaleW * li / (nLabels - 1));
      var lbl = String(88 + li * 2);
      var lm = ctx.measureText(lbl);
      if (!tightH) ctx.fillText(lbl, fx - Math.floor(lm.width / 2), y + smallGap);
      ctx.fillRect(fx - 1, tickTop, 2, majorH); // major tick
      if (li < nLabels - 1) {
        for (var ti = 1; ti < 4; ti++) {
          var sx = scaleX + Math.floor(scaleW * (li + ti / 4) / (nLabels - 1));
          ctx.fillRect(sx, tickTop, 1, minorH); // minor tick
        }
      }
    }
    if (!tightH) {
      ctx.fillText('FM', dialX + Math.floor(scalePad / 2), y + dialH - FONT.label - smallGap);
      ctx.fillText(mhz, dialX + dialW - Math.floor(scalePad / 2) - mhzm.width, y + dialH - FONT.label - smallGap);
    }

    // Needle tracks position in the station list
    var nlen = s.stations.length;
    var frac = nlen > 1 ? (s.current == null ? 0 : s.current) / (nlen - 1) : 0;
    var nx = scaleX + Math.floor(scaleW * frac);
    ctx.fillRect(nx - Math.floor(RULE / 2), y + smallGap, RULE, dialH - smallGap * 2);

    // Tap dial to tune straight to that spot on the band
    env.hitZone(dialX, y, dialW, dialH, 'dial');
    env.cache('_dialGeom', [scaleX, scaleW]);
    y += dialH + vGap;

    // ── Search row ──
    var fieldH = compactH ? uiTouchSize(env, 42, { min: 42, max: 58 }) : uiTouchSize(env, 48, { min: 48, max: 72 });
    ctx.setFont(FONT.label, 'mono');
    var goW = Math.max(
      uiSize(110, env, { min: 110, max: 220 }),
      Math.ceil(ctx.measureText('TUNE IN').width) + GAP * 3
    );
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
      placeholder: 'Search stations...',
      hideOnSubmit: true,
      managed: true
    });
    s.editing = search.focused;

    if (clearW) {
      drawKey(ctx, env, 'close', searchCols[1].x, y, searchCols[1].w, fieldH, 'clear_search');
    }
    var goCol = searchCols[searchCols.length - 1];
    drawKey(ctx, env, null, goCol.x, y, goCol.w, fieldH, 'search_btn', { label: 'TUNE IN' });
    y += fieldH + chromeGap;

    // ── VFD display (black panel, white mono text) ──
    var dpX = PAD, dpW = W - PAD * 2;
    var dpH = tightH ? uiSize(62, env, { min: 62, max: 82 }) :
      (compactH ? uiSize(72, env, { min: 72, max: 96 }) : uiSize(92, env, { min: 92, max: 128 }));
    ctx.fillRect(dpX, y, dpW, dpH);
    ctx.setColor('#FFFFFF');
    var displayPad = tightH ? uiSize(6, env, { min: 6, max: 10 }) :
      (compactH ? uiSize(8, env, { min: 8, max: 14 }) : uiSize(11, env, { min: 11, max: 18 }));
    var dlx = dpX + displayPad;
    var dlw = dpW - displayPad * 2;

    var st = (s.current != null) ? s.stations[s.current] : null;
    ctx.setFont(FONT.section, 'mono');
    var line1;
    if (s.loading) line1 = 'SCANNING...';
    else if (st) line1 = st.name.toUpperCase();
    else line1 = '-- SELECT STATION --';
    var line1M = ctx.measureText('Mg');
    ctx.fillText(truncateText(ctx, line1, dlw), dlx, y + displayPad);

    ctx.setFont(FONT.label, 'mono');
    var smallM = ctx.measureText('Mg');
    var line2 = '';
    if (s.error) {
      line2 = 'ERR ' + s.error;
    } else if (st) {
      if (st.cc || st.country) line2 += st.cc || st.country;
      if (st.tags) line2 += (line2 ? ' - ' : '') + st.tags;
      if (st.codec) line2 += (line2 ? ' | ' : '') + st.codec;
    }
    // Status row: metadata/error left, volume + transport state right. Keep it
    // to one measured row so transient errors never overprint STOP/PLAY.
    var stat = '';
    if (s.current != null) stat += 'P' + pad2(s.current + 1) + '  ';
    stat += s.buffering ? '~TUNING' : (s.playing ? '>PLAY' : ' STOP');
    var rstat = 'VOL ' + s.volume + (s.playing && !s.buffering ? '  ST' : '');
    var rm = ctx.measureText(rstat);
    var statY = y + dpH - displayPad - smallM.height;
    var leftStat = line2 || stat;
    ctx.fillText(truncateText(ctx, leftStat, dlw - rm.width - GAP), dlx, statY);
    ctx.fillText(rstat, dlx + dlw - rm.width, statY);
    ctx.setColor('#000000');
    if (s.buffering) env.timer(500);
    y += dpH + chromeGap;

    // ── Transport keys (cassette-deck style) ──
    var keyH = tightH ? uiTouchSize(env, 46, { min: 46, max: 62 }) :
      (compactH ? uiTouchSize(env, 54, { min: 54, max: 72 }) : uiTouchSize(env, 64, { min: 64, max: 96 }));
    var skipW = compactH ? uiTouchSize(env, 72, { min: 72, max: 108 }) : uiTouchSize(env, 84, { min: 84, max: 128 });
    var playW = compactH ? uiSize(132, env, { min: 132, max: 200 }) : uiSize(150, env, { min: 150, max: 232 });
    var keyGap = compactH ? uiSize(10, env, { min: 10, max: 18 }) : uiSize(14, env, { min: 14, max: 24 });
    var capH = tightH ? uiSize(12, env, { min: 12, max: 20 }) :
      (compactH ? uiSize(16, env, { min: 16, max: 26 }) : uiSize(22, env, { min: 22, max: 34 }));
    var totalW = skipW * 2 + playW + keyGap * 2;
    var tbx = Math.floor((W - totalW) / 2);
    var captY = y + keyH + Math.floor(GAP / 2);

    drawKey(ctx, env, 'skip_prev', tbx, y, skipW, keyH, 'btn_prev', { capH: capH });
    keyCaption(ctx, 'DOWN', tbx, captY, skipW);
    tbx += skipW + keyGap;
    drawKey(ctx, env, s.playing ? 'stop' : 'play', tbx, y, playW, keyH, 'btn_play',
      { latched: s.playing, capH: capH });
    keyCaption(ctx, 'PLAY/STOP', tbx, captY, playW);
    tbx += playW + keyGap;
    drawKey(ctx, env, 'skip_next', tbx, y, skipW, keyH, 'btn_next', { capH: capH });
    keyCaption(ctx, 'UP', tbx, captY, skipW);
    var afterKeysGap = tightH ? 3 : (compactH ? 4 : Math.floor(GAP / 2));
    y = Math.max(y + keyH + capH, captY + FONT.label + afterKeysGap);

    // ── Volume fader ──
    var volH = tightH ? uiTouchSize(env, 36, { min: 36, max: 50 }) :
      (compactH ? uiTouchSize(env, 42, { min: 42, max: 58 }) : uiTouchSize(env, 48, { min: 48, max: 72 }));
    var volPadY = tightH ? 2 : (compactH ? 3 : 4);
    var volY = y + volPadY;
    var volKeyW = volH;
    drawKey(ctx, env, 'minus', PAD, volY, volKeyW, volH, 'btn_vol_down');
    drawKey(ctx, env, 'plus', W - PAD - volKeyW, volY, volKeyW, volH, 'btn_vol_up');

    var faderGap = compactH ? uiSize(10, env, { min: 10, max: 18 }) : uiSize(16, env, { min: 16, max: 28 });
    var trkX = PAD + volKeyW + faderGap;
    var trkW = W - (PAD + volKeyW + faderGap) * 2;
    var trkCY = volY + Math.floor(volH * 0.3);
    // tick ruler
    for (var vi = 0; vi <= 10; vi++) {
      var vx = trkX + Math.floor(trkW * vi / 10);
      ctx.fillRect(vx - 1, trkCY - uiSize(10, env, { min: 10, max: 16 }), 2, vi % 5 === 0 ? uiSize(10, env, { min: 10, max: 16 }) : uiSize(6, env, { min: 6, max: 10 }));
    }
    // track + knob
    ctx.fillRect(trkX, trkCY + 2, trkW, RULE);
    var knobX = trkX + Math.floor(trkW * s.volume / 100);
    var knobW = uiSize(14, env, { min: 14, max: 22 });
    var knobH = uiSize(22, env, { min: 22, max: 34 });
    ctx.fillRect(knobX - Math.floor(knobW / 2), trkCY - Math.floor(knobH * 0.36), knobW, knobH);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(knobX - 1, trkCY - Math.floor(knobH * 0.18), 2, Math.floor(knobH * 0.64)); // grip line
    ctx.setColor('#000000');

    ctx.setFont(FONT.label, 'mono');
    var labelY = volY + volH - FONT.label;
    ctx.fillText('MIN', trkX, labelY);
    keyCaption(ctx, 'VOLUME', trkX, labelY, trkW);
    var maxm = ctx.measureText('MAX');
    ctx.fillText('MAX', trkX + trkW - maxm.width, labelY);

    // Tap the fader to set volume directly
    env.hitZone(trkX - Math.floor(faderGap / 2), volY, trkW + faderGap, volH, 'vol_bar');
    env.cache('_volGeom', [trkX, trkW]);
    y += volH + volPadY * 2 + vGap;

    // ── Preset memory list ──
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + smallGap;
    ctx.setFont(FONT.label, 'mono');
    ctx.fillText('PRESET MEMORY', PAD, y);
    var cnt = s.loading ? 'SCANNING...' : (s.stations.length + ' STATIONS');
    var cm = ctx.measureText(cnt);
    ctx.fillText(cnt, W - PAD - cm.width, y);
    y += ctx.measureText('Mg').height + smallGap;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + Math.floor(vGap / 2);

    ctx.setFont(FONT.body, 'mono');
    var bodyM = ctx.measureText('Mg');
    ctx.setFont(FONT.small);
    var metaM = ctx.measureText('Mg');
    var showStationMeta = !tightH;
    var rowPadY = tightH ? 4 : (compactH ? 5 : uiSize(8, env, { min: 8, max: 14 }));
    var rowH = showStationMeta
      ? Math.max(
          compactH ? uiTouchSize(env, 44, { min: 44, max: 62 }) : uiTouchSize(env, 56, { min: 56, max: 84 }),
          rowPadY * 2 + bodyM.height + Math.floor(vGap / 2) + metaM.height
        )
      : Math.max(
          uiTouchSize(env, 34, { min: 34, max: 46 }),
          rowPadY * 2 + bodyM.height
        );
    var listH = Math.max(0, H - y - PAD - frameInset);
    ctx.setFont(FONT.body, 'mono');
    var presetNumW = Math.max(
      uiSize(38, env, { min: 38, max: 72 }),
      Math.ceil(ctx.measureText('00').width) + GAP * 2
    );
    var metaY = rowPadY + bodyM.height + Math.floor(vGap / 2);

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

        if (isCurrent) {
          ctx.fillRect(x, iy, w, rowH - 2);
          ctx.setColor('#FFFFFF');
        }

        // Preset number, hardware-style
        ctx.setFont(FONT.body, 'mono');
        ctx.fillText(pad2(i + 1), x + GAP, iy + rowPadY);
        var nameX = x + GAP + presetNumW;

        ctx.setFont(FONT.body);
        var playIcon = isPlaying ? '>>  ' : '';
        var maxNameW = w - GAP - (nameX - x) - (playIcon ? ctx.measureText(playIcon).width : 0);
        var name = playIcon + truncateText(ctx, st.name, maxNameW);
        ctx.fillText(name, nameX, iy + rowPadY);

        ctx.setFont(FONT.small);
        var meta = '';
        if (st.cc || st.country) meta += st.cc || st.country;
        if (st.tags) meta += (meta ? ' - ' : '') + st.tags;
        if (showStationMeta && meta) {
          ctx.fillText(truncateText(ctx, meta, w - GAP - (nameX - x)), nameX, iy + metaY);
        }

        if (isCurrent) ctx.setColor('#000000');

        if (!isCurrent) {
          ctx.fillRect(x, iy + rowH - RULE, w, RULE);
        }

        env.hitZone(x, iy, w, rowH, id);
      }
    });
  },

  // The stream is the player's, not ours: leaving keeps it on air.
  destroy(env) {
    env.cancelTimers();
    if (!env.audio && !hasJni(env, 'audio')) return;
    env.hideKeyboard();
  }
};

// Mirror the player's status into the widget state. Only a radio-owned
// player counts; when Music has taken it over this receiver shows STOP.
function syncFromPlayer(env, s) {
  if (env.audio) player.poll(env);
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
