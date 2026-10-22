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
// Sizes are written for the 600x800 panel and scaled with uiPx: the faceplate
// is a fixed design, so it grows with the screen instead of clamping.

function drawScrew(ctx, env, cx, cy, r) {
  ctx.setLineWidth(uiLine(env, 2));
  ctx.drawCircle(cx, cy, r);
  var d = Math.floor(r * 0.6);
  ctx.drawLine(cx - d, cy + d, cx + d, cy - d);
  ctx.setLineWidth(1);
}

// The faceplate outline: a stroke of width t, rounded to radius r so the
// corners stay concentric with a rounded screen.
function drawBezel(ctx, env, x, y, w, h, r, t) {
  if (r > 0) {
    ctx.fillRoundRect(x, y, w, h, r);
    ctx.setColor('#FFFFFF');
    ctx.fillRoundRect(x + t, y + t, w - t * 2, h - t * 2, Math.max(0, r - t));
    ctx.setColor('#000000');
  } else {
    ctx.setLineWidth(t);
    ctx.strokeRect(x, y, w, h);
    ctx.setLineWidth(1);
  }
}

// Cassette-deck key: thick cap border + inner bevel, inverts while pressed.
// opts.latched draws it held-down (filled) like a mechanical latching key.
// opts.label draws mono text instead of an icon (e.g. TUNE IN).
// opts.capH extends the tap target below the key, over the silkscreen caption.
// opts.busy: half-latched while a station connects -- the cap is stippled
// grey (neither the white "press to play" nor the black "on air") and
// carries a boxed label instead of the icon.
function drawKey(ctx, env, icon, x, y, w, h, id, opts) {
  var bevel = uiPx(env, 5);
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
  ctx.setLineWidth(uiLine(env, 1));
  ctx.strokeRect(x + bevel, y + bevel, w - bevel * 2, h - bevel * 2);
  ctx.setLineWidth(1);
  if (opts && opts.busy && !show) {
    // 50% checker in screen-scaled cells (1px cells would be ~36k fillRects
    // on a 2.6x screen).
    var c = Math.max(1, uiPx(env, 1)), ix = x + bevel + 1, iy = y + bevel + 1;
    var iw = w - bevel * 2 - 2, ih = h - bevel * 2 - 2;
    for (var py = 0, row = 0; py < ih; py += c, row++) {
      for (var qx = (row % 2) * c; qx < iw; qx += c * 2) {
        ctx.fillRect(ix + qx, iy + py, Math.min(c, iw - qx), Math.min(c, ih - py));
      }
    }
    ctx.setFont(FONT.label, 'mono');
    var bm = ctx.measureText(opts.busy), bpx = uiPx(env, 8), bpy = uiPx(env, 4);
    var bw = bm.width + bpx * 2, bh = bm.height + bpy * 2;
    var bx = x + Math.floor((w - bw) / 2), by = y + Math.floor((h - bh) / 2);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(bx, by, bw, bh);
    ctx.setColor('#000000');
    ctx.setLineWidth(uiLine(env, 2));
    ctx.strokeRect(bx, by, bw, bh);
    ctx.setLineWidth(1);
    ctx.fillText(opts.busy, bx + bpx, by + bpy);
  } else if (opts && opts.label) {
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
    return eachInputEvent(env, events, function(env, ev) {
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

      // A finger that went down on the fader sets the volume where it is: a
      // tap, a drag (every reported move) or a quick flick. Spend the gesture
      // so the station list does not page on the same stroke.
      var vg = env.cache('_volGeom');
      var vt = (ev && ev.touch) || env.input.touch || {};
      var vk = ev && ev.kind;
      var onFader = vg && vt.downX >= vg[2] && vt.downX < vg[2] + vg[4] &&
                    vt.downY >= vg[3] && vt.downY < vg[3] + vg[5];
      if (onFader && (hit === 'vol_bar' || vk === 'drag' || vk === 'dragend' || vk === 'swipe')) {
        var vd = (ev && ev.drag) || {};
        var vx = (vk === 'drag' || vk === 'dragend') && vd.x != null ? vd.x : vt.x;
        var vol = clamp(Math.round((vx - vg[0]) / vg[1] * 10) * 10, 0, 100);
        spendGesture(env);
        if (vol === s.volume) return { handled: true, repaint: false };
        s.volume = vol;
        player.setVolume(env, s.volume / 100);
        return true;
      }
      if (hit === 'vol_bar') return false;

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

    // ══ Faceplate ══
    // The whole receiver is one square-cornered box inside the screen's safe
    // area: below a camera cutout, and pulled in from a rounded screen's
    // edges just far enough that its corners clear the corner arc (a square
    // corner on the diagonal of a radius-r arc needs r * (1 - 1/sqrt 2)).
    // Every size is a 600x800 design value scaled with uiPx.
    function px(n) { return uiPx(env, n); }
    var emb = isEmbedded(env);
    var tight = H < px(700);          // short slot: drop the dial numbers + meta lines
    var dense = H < px(900);          // the 600x800 panel: same design, less air
    var edge = px(6);                 // screen edge -> bezel
    var rTop = emb ? 0 : uiTopCornerRadius(env);
    var rBot = emb ? 0 : uiBottomCornerRadius(env);
    var bezR = 0;
    var bezT = RULE;
    var arc = function(r) { return Math.ceil(r * (1 - Math.SQRT1_2)); };
    var top = emb ? 0 : uiScreenSafeInset(env, 'top');
    // A top inset at least as deep as the corner radius already clears it.
    var arcTop = top >= rTop ? 0 : arc(rTop);
    var bx = edge + (emb ? 0 : Math.max(uiScreenSafeInset(env, 'left'),
      uiScreenSafeInset(env, 'right'), arcTop, arc(rBot)));
    var by = edge + Math.max(top, arcTop);
    var bw = W - bx * 2;
    var bh = H - by - edge - (emb ? 0 : Math.max(uiScreenSafeInset(env, 'bottom'), arc(rBot)));
    drawBezel(ctx, env, bx, by, bw, bh, bezR, bezT);

    // Screws sit on the corner diagonals, clear of the rounded arc.
    var screwR = px(7);
    var screwD = Math.max(px(18), Math.ceil(bezR * 0.3) + screwR + px(6));
    var scL = bx + screwD, scR = bx + bw - screwD;
    var scT = by + screwD, scB = by + bh - screwD;
    drawScrew(ctx, env, scL, scT, screwR);
    drawScrew(ctx, env, scR, scT, screwR);
    drawScrew(ctx, env, scL, scB, screwR);
    drawScrew(ctx, env, scR, scB, screwR);

    // Content column inside the bezel
    var X = bx + Math.max(px(14), Math.ceil(bezR * 0.12));
    var CW = bx + bw - X - (X - bx);
    var vGap = tight ? px(5) : px(8);
    var chromeGap = tight ? px(6) : (dense ? px(8) : px(10));

    // ── Header: back, model plate, band badge ──
    // The header row runs between the top screws.
    var headerY = by + px(14);
    var plateH = Math.max(px(40), 0);
    ctx.setFont(FONT.title, 'bold');
    var model = 'RADIO RX-86';
    var mm = ctx.measureText(model);
    plateH = Math.max(plateH, textHeight(ctx) + px(12));
    var hdrL = Math.max(X, scL + screwR + px(14));
    var hdrR = Math.min(X + CW, scR - screwR - px(14));

    var backW = Math.max(px(110), Math.floor(W * 0.22));
    var backIsPressed = pressing(env, bx, by, hdrL - bx + backW, headerY - by + plateH + px(6));
    ctx.setFont(FONT.back);
    var backIcon = Math.round(textHeight(ctx) * 0.9);
    var backTx = hdrL + backIcon + Math.floor(GAP / 2);
    var backTW = ctx.measureText('Back').width;
    var backY = midTextY(ctx, headerY, plateH);
    if (backIsPressed) {
      ctx.fillRect(hdrL - px(6), headerY, backTx + backTW + px(6) - (hdrL - px(6)), plateH);
      ctx.setColor('#FFFFFF');
    }
    drawIcon(ctx, 'back', hdrL, headerY + Math.floor((plateH - backIcon) / 2), backIcon, backIcon);
    ctx.fillText('Back', backTx, backY);
    if (backIsPressed) ctx.setColor('#000000');
    // Bespoke header chrome, so publish the canonical Back id here.
    env.hitZone(bx, by, hdrL - bx + backW, headerY - by + plateH + px(6), 'back_btn');

    // Model plate (boxed, like a stamped badge)
    ctx.setFont(FONT.title, 'bold');
    var platePadX = px(14);
    var plateW = mm.width + platePadX * 2;
    var plateX = Math.floor((W - plateW) / 2);
    ctx.setLineWidth(RULE);
    ctx.strokeRect(plateX, headerY, plateW, plateH);
    ctx.setLineWidth(1);
    ctx.fillText(model, plateX + platePadX, midTextY(ctx, headerY, plateH));

    ctx.setFont(FONT.label, 'mono');
    var badge = s.playing && !s.buffering ? 'FM/ST' : 'FM';
    var bm = ctx.measureText(badge);
    ctx.fillText(badge, hdrR - bm.width, midTextY(ctx, headerY, plateH));

    // Double pinstripe under header
    var y = headerY + plateH + vGap;
    ctx.fillRect(X, y, CW, RULE);
    ctx.fillRect(X, y + RULE + px(3), CW, uiLine(env, 1));
    y += RULE + px(3) + chromeGap;

    // ── Tuning dial window ──
    // Two bands so nothing crosses: the frequency numbers on top, and below
    // them the tick ruler with FM / MHz at its ends. The needle only lives in
    // the tick band.
    ctx.setFont(FONT.label, 'mono');
    var dlh = textHeight(ctx);
    var dialPad = px(dense ? 6 : 8);
    var majorH = px(16), minorH = px(9);
    var bandH = Math.max(majorH + px(6), dlh);
    var numH = tight ? 0 : dlh + px(6);
    var dialH = dialPad + numH + bandH + dialPad;
    var dialX = X, dialW = CW;
    ctx.setLineWidth(RULE);
    ctx.strokeRect(dialX, y, dialW, dialH);
    ctx.setLineWidth(1);

    var fmW = ctx.measureText('FM').width, mhzW = ctx.measureText('MHz').width;
    var n88 = ctx.measureText('88').width, n108 = ctx.measureText('108').width;
    var scaleX = dialX + dialPad + Math.max(fmW + px(10), Math.ceil(n88 / 2));
    var scaleR = dialX + dialW - dialPad - Math.max(mhzW + px(10), Math.ceil(n108 / 2));
    var scaleW = scaleR - scaleX;
    var bandY = y + dialPad + numH;
    var tickBase = bandY + bandH;             // ticks hang up from the band's floor
    var nLabels = 11; // 88..108 MHz every 2
    // Number every 2 MHz when they fit with air between, else every 4.
    var numStep = scaleW / (nLabels - 1) >= n108 + px(8) ? 1 : 2;
    for (var li = 0; li < nLabels; li++) {
      var fx = scaleX + Math.floor(scaleW * li / (nLabels - 1));
      if (!tight && li % numStep === 0) {
        var lbl = String(88 + li * 2);
        ctx.fillText(lbl, fx - Math.floor(ctx.measureText(lbl).width / 2), y + dialPad);
      }
      ctx.fillRect(fx - Math.floor(RULE / 2), tickBase - majorH, RULE, majorH);
      if (li < nLabels - 1) {
        for (var ti = 1; ti < 4; ti++) {
          var sx = scaleX + Math.floor(scaleW * (li + ti / 4) / (nLabels - 1));
          ctx.fillRect(sx, tickBase - minorH, uiLine(env, 1), minorH);
        }
      }
    }
    ctx.fillRect(scaleX, tickBase - uiLine(env, 1), scaleW, uiLine(env, 1));
    ctx.fillText('FM', dialX + dialPad, tickBase - dlh);
    ctx.fillText('MHz', dialX + dialW - dialPad - mhzW, tickBase - dlh);

    // Needle tracks position in the station list
    var nlen = s.stations.length;
    var frac = nlen > 1 ? (s.current == null ? 0 : s.current) / (nlen - 1) : 0;
    var nx = scaleX + Math.floor(scaleW * frac);
    var needleW = Math.max(RULE, px(4));
    ctx.fillRect(nx - Math.floor(needleW / 2), bandY - px(2), needleW, bandH + px(2) + Math.floor(dialPad / 2));

    // Tap dial to tune straight to that spot on the band
    env.hitZone(dialX, y, dialW, dialH, 'dial');
    env.cache('_dialGeom', [scaleX, scaleW]);
    y += dialH + chromeGap;

    // ── Search row ──
    var fieldH = px(tight ? 44 : (dense ? 48 : 52));
    ctx.setFont(FONT.label, 'mono');
    var goW = Math.max(px(116), Math.ceil(ctx.measureText('TUNE IN').width) + GAP * 3);
    var clearW = (s.query.length > 0 && !s.editing) ? fieldH : 0;
    var searchCols = clearW
      ? layoutX(X, CW).split([-1, clearW, goW], GAP)
      : layoutX(X, CW).split([-1, goW], GAP);

    var search = inputField(ctx, env, s, 'query', {
      id: 'search_field',
      focusKey: 'focus',
      x: searchCols[0].x,
      y: y,
      w: searchCols[0].w,
      h: fieldH,
      keyboard: 'text',
      filter: 'text',
      placeholder: 'Search stations…',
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

    // ── VFD display (black panel, white text) ──
    var dpX = X, dpW = CW;
    var displayPad = px(tight ? 7 : 10);
    var st = (s.current != null) ? s.stations[s.current] : null;
    ctx.setFont(FONT.title, 'bold');
    var line1H = textHeight(ctx);
    ctx.setFont(FONT.small);
    var line2H = textHeight(ctx);
    var dpH = displayPad * 2 + line1H + px(tight ? 4 : 8) + line2H;
    ctx.fillRect(dpX, y, dpW, dpH);
    ctx.setColor('#FFFFFF');
    var dlx = dpX + displayPad + px(4);
    var dlw = dpW - (displayPad + px(4)) * 2;

    ctx.setFont(FONT.title, 'bold');
    var line1;
    if (s.loading) line1 = 'Scanning…';
    else if (st) line1 = st.name;
    else line1 = 'Select a station';
    ctx.fillText(truncateText(ctx, line1, dlw), dlx, y + displayPad);

    var line2 = '';
    if (s.error) {
      line2 = 'Error: ' + s.error;
    } else if (st) {
      if (st.cc || st.country) line2 += st.cc || st.country;
      if (st.tags) line2 += (line2 ? ' · ' : '') + st.tags;
      if (st.codec) line2 += (line2 ? ' · ' : '') + st.codec;
    }
    // Status row: metadata/error left, preset + transport state + volume
    // right, measured so the two never overprint.
    var stat = s.buffering ? 'Tuning…' : (s.playing ? 'Playing' : 'Stopped');
    if (s.current != null) stat = 'Preset ' + (s.current + 1) + ' · ' + stat;
    var rstat = (line2 ? stat + ' · ' : '') + 'Vol ' + s.volume;
    var statY = y + dpH - displayPad - line2H;
    ctx.setFont(FONT.small, 'bold');
    var rm = ctx.measureText(rstat);
    if (line2 && rm.width > dlw * 0.45) {
      // Short on room: the preset number goes first, the left text matters more.
      rstat = (s.buffering ? 'Tuning…' : (s.playing ? 'Playing' : 'Stopped')) + ' · Vol ' + s.volume;
      rm = ctx.measureText(rstat);
    }
    ctx.fillText(rstat, dlx + dlw - rm.width, statY);
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, line2 || stat, dlw - rm.width - GAP * 2), dlx, statY);
    ctx.setColor('#000000');
    if (s.buffering) env.timer(500);
    y += dpH + chromeGap;

    // ── Transport keys (cassette-deck style) ──
    var keyH = px(tight ? 50 : (dense ? 54 : 60));
    var keyGap = px(12);
    var skipW = Math.min(px(84), Math.floor(CW * 0.2));
    var playW = Math.min(px(170), CW - skipW * 2 - keyGap * 2);
    ctx.setFont(FONT.label, 'mono');
    var capLH = textHeight(ctx);
    var capH = px(4) + capLH;
    var totalW = skipW * 2 + playW + keyGap * 2;
    var tbx = Math.floor((W - totalW) / 2);
    var captY = y + keyH + px(4);

    drawKey(ctx, env, 'skip_prev', tbx, y, skipW, keyH, 'btn_prev', { capH: capH });
    keyCaption(ctx, 'DOWN', tbx, captY, skipW);
    tbx += skipW + keyGap;
    // Three states: play (white), connecting (grey, tap cancels), on air
    // (latched black, stop).
    drawKey(ctx, env, s.playing && !s.buffering ? 'stop' : 'play', tbx, y, playW, keyH, 'btn_play',
      { latched: s.playing && !s.buffering, busy: s.buffering ? 'TUNING…' : null, capH: capH });
    keyCaption(ctx, s.buffering ? 'CANCEL' : 'PLAY/STOP', tbx, captY, playW);
    tbx += playW + keyGap;
    drawKey(ctx, env, 'skip_next', tbx, y, skipW, keyH, 'btn_next', { capH: capH });
    keyCaption(ctx, 'UP', tbx, captY, skipW);
    y = captY + capLH + chromeGap;

    // ── Volume fader ──
    // Keys at the ends; between them a tick ruler on top, the track and knob
    // in the middle and MIN / VOLUME / MAX below, each in its own band.
    var volH = px(tight ? 44 : (dense ? 46 : 52));
    var volY = y;
    drawKey(ctx, env, 'minus', X, volY, volH, volH, 'btn_vol_down');
    drawKey(ctx, env, 'plus', X + CW - volH, volY, volH, volH, 'btn_vol_up');

    var faderGap = px(14);
    var trkX = X + volH + faderGap;
    var trkW = CW - (volH + faderGap) * 2;
    var knobW = px(14), knobH = px(24);
    var trkCY = volY + Math.floor((volH - capLH) / 2) - px(2);
    for (var vi = 0; vi <= 10; vi++) {
      var vx = trkX + Math.floor(trkW * vi / 10);
      var vth = vi % 5 === 0 ? px(9) : px(5);
      ctx.fillRect(vx - Math.floor(RULE / 2), trkCY - Math.floor(knobH / 2) + px(1), RULE, vth);
    }
    ctx.fillRect(trkX, trkCY - Math.floor(RULE / 2), trkW, RULE);
    var knobX = trkX + Math.floor(trkW * s.volume / 100);
    ctx.fillRect(knobX - Math.floor(knobW / 2), trkCY - Math.floor(knobH / 2), knobW, knobH);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(knobX - Math.floor(RULE / 2), trkCY - Math.floor(knobH / 4), RULE, Math.floor(knobH / 2)); // grip line
    ctx.setColor('#000000');

    ctx.setFont(FONT.label, 'mono');
    var labelY = volY + volH - capLH;
    ctx.fillText('MIN', trkX, labelY);
    keyCaption(ctx, 'VOLUME', trkX, labelY, trkW);
    ctx.fillText('MAX', trkX + trkW - ctx.measureText('MAX').width, labelY);

    // Tap the fader to set volume directly
    env.hitZone(trkX - Math.floor(faderGap / 2), volY, trkW + faderGap, volH, 'vol_bar');
    env.cache('_volGeom', [trkX, trkW, trkX - Math.floor(faderGap / 2), volY, trkW + faderGap, volH]);
    y += volH + chromeGap;

    // ── Preset memory list ──
    ctx.fillRect(X, y, CW, RULE);
    y += RULE + px(6);
    ctx.setFont(FONT.label, 'mono');
    ctx.fillText('PRESET MEMORY', X, y);
    var cnt = s.loading ? 'SCANNING…' : (s.stations.length + ' STATIONS');
    ctx.fillText(cnt, X + CW - ctx.measureText(cnt).width, y);
    y += capLH + px(6);
    ctx.fillRect(X, y, CW, RULE);
    y += RULE + Math.floor(vGap / 2);

    ctx.setFont(FONT.body, 'bold');
    var bodyH = textHeight(ctx);
    ctx.setFont(FONT.small);
    var metaH = textHeight(ctx);
    var showStationMeta = !tight;
    var rowPadY = px(tight ? 5 : (dense ? 6 : 8));
    var rowH = showStationMeta
      ? Math.max(px(dense ? 52 : 56), rowPadY * 2 + bodyH + px(4) + metaH)
      : Math.max(px(40), rowPadY * 2 + bodyH);
    // The pager sits on the bottom screw line, between the screws; it is
    // kept clear of drawPageIndicator's footer docking, which would re-place
    // it at the screen edge.
    var pagerH = px(48);
    var pagerY = Math.min(scB - Math.floor(pagerH / 2),
      Math.min(by + bh - bezT, H - uiFooterBottomPad(env) - 1) - pagerH);
    var pagerX = scL + screwR + px(10);
    var listH = Math.max(0, pagerY - px(4) - y);
    // Stretch rows to fill the page so a tall screen has no dead band above
    // the pager; the text stays centred in the taller row.
    var baseRowH = rowH;
    var perPage = Math.floor(listH / rowH);
    if (perPage >= 1) rowH = Math.min(Math.floor(listH / perPage), Math.round(baseRowH * 1.4));
    rowPadY += Math.floor((rowH - baseRowH) / 2);
    ctx.setFont(FONT.body, 'mono');
    var presetNumW = Math.ceil(ctx.measureText('00').width) + GAP * 2;
    var metaY = rowPadY + bodyH + px(4);

    var shown = [];
    var pl = pageList(ctx, env, {
      items: s.stations,
      y: y,
      h: listH,
      rowH: rowH,
      margin: X,
      indicator: false,
      stateKey: 'scrollY',
      managed: true,
      renderItem: function(i, x, iy, w) {
        var st = s.stations[i];
        shown.push(i);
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

        ctx.setFont(FONT.body, 'bold');
        var playIcon = isPlaying ? '>>  ' : '';
        var maxNameW = w - GAP - (nameX - x) - (playIcon ? ctx.measureText(playIcon).width : 0);
        var name = playIcon + truncateText(ctx, st.name, maxNameW);
        ctx.fillText(name, nameX, iy + rowPadY);

        ctx.setFont(FONT.small);
        var meta = '';
        if (st.cc || st.country) meta += st.cc || st.country;
        if (st.tags) meta += (meta ? ' · ' : '') + st.tags;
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
    drawPageIndicator(ctx, env, pl.page, pl.totalPages, pagerX, pagerY,
                      W - pagerX * 2, pagerH);
    prewarmStations(env, s, shown);
  },

  // The stream is the player's, not ours: leaving keeps it on air.
  destroy(env) {
    env.cancelTimers();
    if (!player.available(env)) return;
    player.prewarm(env, []);   // nothing is one tap away any more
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
  // A failure the player found on its own (a prepare that timed out) has no
  // tune callback to report it; surface it on the display.
  if (ours && !ps.playing && !ps.buffering && ps.error && !s.error) s.error = ps.error;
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
    queue: [{ name: (st && st.name) || 'Radio', path: url, stream: true, tuning: true }],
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

// Preload the stations one tap away: the current station's neighbours (the
// skip keys) first, since a host may keep only the first few, then the
// visible page. Only re-sent when that set changes, i.e. on a page turn,
// search or tune.
function prewarmStations(env, s, shown) {
  var idx = [];
  var n = s.stations.length;
  if (s.current != null && n > 1) {
    idx.push((s.current + 1) % n);
    if (n > 2) idx.push((s.current - 1 + n) % n);
  }
  for (var j = 0; j < shown.length; j++) {
    if (idx.indexOf(shown[j]) < 0 && shown[j] !== s.current) idx.push(shown[j]);
  }
  var urls = [];
  for (var i = 0; i < idx.length; i++) {
    var st = s.stations[idx[i]];
    if (st && st.url) urls.push(st.url);
  }
  var key = urls.join('\n');
  if (env.scratch('prewarmKey') === key) return;
  env.scratch('prewarmKey', key);
  player.prewarm(env, urls);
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
