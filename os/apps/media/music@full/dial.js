// The Dial tab: a receiver faceplate over stations.js. A dial window with
// the stations' call signs and a needle, the station on the air, what is
// playing (and, for a concert, where and how many years ago tonight), a
// line of DJ chatter, cassette keys, then what is coming up.
//
// Tap a call sign, swipe the dial or use the TUNE keys to change station;
// tuning hisses static until the first record plays. On an LCD the needle is
// a layer card that slides to the new station; on e-ink it jumps.
var stations = require('./stations.js');

var _tune = { token: 0, busy: false, err: null, started: 0, id: null };
var _needleCmd = null;
var TUNE_TIMEOUT_MS = 25000;

function stationOf(env) {
  return stations.byId(env, env.state.station) || stations.list(env)[0];
}
function onAirStatus(env, P, id) {
  var st = P.status(env);
  return st.source === 'music' && st.queue.length && st.queueKey === 'radio:' + id ? st : null;
}

function tuneTo(env, P, st) {
  var s = env.state, token = ++_tune.token;
  s.station = st.id;
  s.onAir = null;
  s.kept = false;
  _tune.busy = true; _tune.err = null; _tune.started = Date.now(); _tune.id = st.id;
  if (P.stop) P.stop(env);
  if (P.tuningStatic) P.tuningStatic(env, true);
  stations.tune(env, st, function(err, r) {
    if (token !== _tune.token) return;
    _tune.busy = false;
    if (err) {
      if (P.tuningStatic) P.tuningStatic(env, false);
      _tune.err = String(err);
      return;
    }
    env.state.onAir = r.show;
    P.play(env, {
      queue: r.queue, index: r.index, source: 'music', queueKey: 'radio:' + st.id,
      owner: 'app.music@full()', label: st.call + ' ' + st.freq.toFixed(1),
      cb: function(e) { if (e && env.log) env.log('music: radio play failed ' + String(e).slice(0, 120)); }
    });
  });
  env.timer(300);
}

function cancelTune(env, P) {
  if (!_tune.busy) return false;
  _tune.token++; _tune.busy = false;
  if (P.tuningStatic) P.tuningStatic(env, false);
  return true;
}

// An archive station that reached the end of its show tunes the next one,
// so the Dial keeps playing like a radio instead of looping one concert.
function watch(env, P, st) {
  var key = st.queueKey || '';
  if (key.indexOf('radio:') !== 0) { env.cache('_radioIdx', null); return; }
  var last = env.cache('_radioIdx');
  env.cache('_radioIdx', st.index);
  var station = stations.byId(env, key.slice(6));
  if (station && station.kind === 'archive' && !_tune.busy && last === st.queue.length - 1 &&
      st.index === 0 && st.queue.length > 1) tuneTo(env, P, station);
}

// --- geometry -------------------------------------------------------------
function geom(env, y) {
  var W = env.w, H = env.h;
  var g = { x: PAD, w: W - PAD * 2, y: y };
  g.t = uiLine(env, 3); g.r = uiPx(env, 14); g.ip = uiPx(env, 14);
  g.ix = g.x + g.ip; g.iw = g.w - g.ip * 2;
  var cy = y + g.ip;
  g.topY = cy; cy += FONT.label + GAP;
  g.dialY = cy; g.dialH = uiPx(env, 80); cy += g.dialH + GAP + uiPx(env, 4);
  g.bigF = Math.round(FONT.title * 1.7);
  g.stY = cy; g.stH = Math.max(g.bigF, FONT.title + FONT.small + GAP); cy += g.stH + GAP;
  g.ruleY = cy; cy += RULE + GAP;
  g.nowY = cy; g.nowH = FONT.label + GAP + FONT.title + GAP + (FONT.small + GAP) * 3; cy += g.nowH;
  g.liveY = cy; g.liveH = FONT.small + GAP * 2 + uiPx(env, 6); cy += g.liveH;
  g.keyH = uiTouchSize(env, 56);
  g.keyY = cy; cy += g.keyH + GAP + FONT.label;
  g.h = cy + g.ip - y;
  g.upY = y + g.h + GAP;
  g.upH = Math.max(0, H - g.upY - GAP);
  return g;
}

function freqX(g, f) {
  var inset = uiPxSafe(g, 26);
  return Math.round(g.ix + inset + (f - stations.FREQ_MIN) / (stations.FREQ_MAX - stations.FREQ_MIN) * (g.iw - inset * 2));
}
function uiPxSafe(g, n) { return Math.round(n * g.ip / 14); }

function needleLayered(env) {
  var L = env.layers;
  return !!(L && typeof L.card === 'function' && typeof L.to === 'function' && !isEmbedded(env) && layersAnimate(env));
}

// --- input ----------------------------------------------------------------
function onInput(env, P, startQueue) {
  var s = env.state, input = env.input, hit = input.hit, key = input.key;
  var station = stationOf(env);
  if (hit === 'dial_prev' || key === 'ArrowLeft') { tuneTo(env, P, stations.step(env, station.id, -1)); return true; }
  if (hit === 'dial_next' || key === 'ArrowRight') { tuneTo(env, P, stations.step(env, station.id, 1)); return true; }
  if (hit && hit.indexOf('dial_st_') === 0) {
    var to = stations.byId(env, hit.slice(8));
    if (to) tuneTo(env, P, to);
    return true;
  }
  var sw = input.swipe || {}, g = env.cache('_dialGeo');
  if (sw.active && (sw.dir === 'left' || sw.dir === 'right') && g && sw.startY >= g[0] && sw.startY < g[1]) {
    tuneTo(env, P, stations.step(env, station.id, sw.dir === 'left' ? 1 : -1));
    return true;
  }
  if (hit === 'dial_play' || key === ' ') {
    if (cancelTune(env, P)) return true;
    if (onAirStatus(env, P, station.id)) { P.toggle(env); env.timer(1000); return true; }
    tuneTo(env, P, station);
    return true;
  }
  if (hit === 'dial_skip' || key === 'ArrowDown') {
    var st = onAirStatus(env, P, station.id);
    if (!st) return false;
    if (st.index >= st.queue.length - 1 && station.kind === 'archive') tuneTo(env, P, station);
    else P.next(env);
    return true;
  }
  if (hit === 'dial_keep' && s.onAir && s.onAir.album) {
    var album = s.onAir.album, saved = s.archiveAlbums || [], found = false;
    for (var i = 0; i < saved.length; i++) if (saved[i].id === album.id) found = true;
    if (!found) saved.push(album);
    s.archiveAlbums = saved;
    s.kept = true;
    return true;
  }
  if (hit && hit.indexOf('dial_up_') === 0) {
    var cur = onAirStatus(env, P, station.id);
    var n = parseInt(hit.slice(8), 10);
    if (cur && n >= 0 && n < cur.queue.length) { P.play(env, { index: n }); return true; }
    return false;
  }
  return null;
}

// --- drawing ---------------------------------------------------------------
function lamp(ctx, env, x, y, on, label) {
  var r = Math.floor(FONT.label / 2);
  ctx.setFont(FONT.label, 'mono');
  var tw = ctx.measureText(label).width;
  var lx = x - tw - r * 2 - GAP;
  if (on) ctx.fillCircle(lx + r, y + r, r);
  else { ctx.setLineWidth(uiLine(env, 2)); ctx.drawCircle(lx + r, y + r, r - 1); ctx.setLineWidth(1); }
  ctx.fillText(label, x - tw, y);
}

function drawDial(ctx, env, g, station, layered) {
  var x = g.ix, y = g.dialY, w = g.iw, h = g.dialH;
  ctx.setLineWidth(RULE);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineWidth(1);
  var list = stations.list(env), chipH = FONT.label + uiPx(env, 8), chipY = y + uiPx(env, 6);
  // Scale: a tick every MHz, a long one with its number every 4.
  var tickBase = y + h - uiPx(env, 6);
  ctx.setFont(FONT.label, 'mono');
  for (var f = 88; f <= 108; f++) {
    var tx = freqX(g, f), long = f % 4 === 0;
    var th = long ? uiPx(env, 14) : uiPx(env, 7);
    ctx.fillRect(tx - 1, tickBase - th, 2, th);
    if (long && Math.abs(tx - freqX(g, station.freq)) > uiPx(env, 14)) {
      var lbl = String(f), lw = ctx.measureText(lbl).width;
      ctx.fillText(lbl, tx - Math.floor(lw / 2), tickBase - th - FONT.label - uiPx(env, 2));
    }
  }
  ctx.fillRect(freqX(g, 87.5), tickBase, freqX(g, 108) - freqX(g, 87.5), RULE);
  // Call signs; the whole window is tappable, split halfway between stations.
  var xs = list.map(function(st) { return freqX(g, st.freq); });
  for (var i = 0; i < list.length; i++) {
    var st = list[i], cx = xs[i], on = st.id === station.id;
    var cw = ctx.measureText(st.call).width + uiPx(env, 10);
    var bx = Math.max(x + 2, Math.min(x + w - cw - 2, cx - Math.floor(cw / 2)));
    if (on) { ctx.fillRect(bx, chipY, cw, chipH); ctx.setColor(THEME.bg); }
    ctx.fillText(st.call, bx + uiPx(env, 5), chipY + uiPx(env, 4));
    ctx.setColor(THEME.ink);
    var z0 = i === 0 ? x : Math.floor((xs[i - 1] + cx) / 2);
    var z1 = i === list.length - 1 ? x + w : Math.floor((cx + xs[i + 1]) / 2);
    env.hitZone(z0, y, z1 - z0, h, 'dial_st_' + st.id);
  }
  // The needle: under the call-sign row, through the scale.
  var nx = freqX(g, station.freq), ny = chipY + chipH + uiPx(env, 3), nw = uiPx(env, 4);
  var tri = uiPx(env, 6);
  ctx.fillPolygon([nx - tri, ny + tri, nx + tri, ny + tri, nx, ny]);
  if (!layered) ctx.fillRect(nx - Math.floor(nw / 2), ny + tri, nw, y + h - ny - tri - 2);
  env.cache('_dialGeo', [y - GAP, y + h + GAP]);
  return { cx: nx, cy: ny + tri + Math.floor((y + h - ny - tri - 2) / 2), w: nw, h: y + h - ny - tri - 2 };
}

function needleCard(env, n) {
  env.layers.card('mu:needle', { w: n.w, h: n.h, fill: '#000000', z: 5, cx: n.cx, cy: n.cy });
  var at = n.cx + ':' + n.cy;
  if (_needleCmd !== at) {
    env.layers.to('mu:needle', { cx: n.cx, cy: n.cy, duration: _needleCmd ? 420 : 0, ease: 'ease' });
    _needleCmd = at;
  }
}

function key(ctx, env, icon, x, y, w, h, id, latched) {
  var bevel = uiPx(env, 5);
  var down = pressing(env, x, y, w, h + FONT.label + GAP) || pressedId(env, id);
  var show = latched ? !down : down;
  if (show) { ctx.fillRect(x, y, w, h); ctx.setColor(THEME.bg); }
  else { ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); }
  ctx.setLineWidth(uiLine(env, 1));
  ctx.strokeRect(x + bevel, y + bevel, w - bevel * 2, h - bevel * 2);
  ctx.setLineWidth(1);
  var s = Math.floor(h * 0.5);
  drawIcon(ctx, icon, x + Math.floor((w - s) / 2), y + Math.floor((h - s) / 2), s, s);
  ctx.setColor(THEME.ink);
  env.hitZone(x, y, w, h + FONT.label + GAP, id);
}

function cleanName(n) { return String(n || '').replace(/\.(mp3|m4a|ogg|wav|flac|aac)$/i, ''); }

function yearsAgo(env, date) {
  var y = parseInt(date, 10);
  var now = new Date(env.system && env.system.time || Date.now()).getFullYear();
  return y > 1800 ? now - y : 0;
}

function tree(env, P, y) {
  var s = env.state, W = env.w;
  var station = stationOf(env);
  var g = geom(env, y);
  var st = onAirStatus(env, P, station.id);
  if (st) watch(env, P, st);
  if (_tune.busy) {
    if (Date.now() - _tune.started > TUNE_TIMEOUT_MS) {
      _tune.token++; _tune.busy = false; _tune.err = 'Lost the signal. Tap TUNE to try again.';
      if (P.tuningStatic) P.tuningStatic(env, false);
    } else env.timer(300);
  }
  var cur = st ? st.queue[st.index] : null;
  var playing = !!(st && st.playing), buffering = !!(st && st.buffering);
  var busy = _tune.busy && _tune.id === station.id;
  var err = !busy && _tune.id === station.id ? _tune.err : null;
  var show = st ? s.onAir : null;
  var line = busy ? (station.kind === 'archive' && station.scope !== 'pd'
                       ? 'Looking for a show played on ' + MONTH_ABBR[new Date().getMonth()] + ' ' + new Date().getDate() + '…'
                       : 'Finding the next record…')
           : err ? err
           : st ? stations.patter(env, station, st, show)
           : '';
  var pressed = env.input.pressed || null;  // lint-render-input: allow
  var layered = needleLayered(env);
  var kids = [];

  kids.push(ui.canvas({
    key: 'dialFace', x: 0, y: y, w: W, h: g.h, origin: 'widget', zones: true, transition: _UI_CUT,
    deps: [W, y, g.h, station.id, stations.list(env).length, cur && cur.name, st && st.index, playing, buffering,
           busy, err, line, !!(show && show.album), s.kept, layered, pressed],
    draw: function(ctx) {
      ctx.setColor(THEME.ink);
      if (g.r > 0) {
        ctx.fillRoundRect(g.x, y, g.w, g.h, g.r);
        ctx.setColor(THEME.bg);
        ctx.fillRoundRect(g.x + g.t, y + g.t, g.w - g.t * 2, g.h - g.t * 2, Math.max(0, g.r - g.t));
        ctx.setColor(THEME.ink);
      }
      // Brand strip and the ON AIR lamp.
      ctx.setFont(FONT.label, 'mono');
      ctx.fillText('BERRRY FM · STEREO', g.ix, g.topY);
      lamp(ctx, env, g.ix + g.iw, g.topY, playing || buffering || busy,
           busy || buffering ? 'TUNING' : playing ? 'ON AIR' : st ? 'PAUSED' : 'OFF AIR');

      drawDial(ctx, env, g, station, layered);

      // The station: big frequency, name, tagline.
      ctx.setFont(g.bigF, 'mono');
      var fq = station.freq.toFixed(1);
      ctx.fillText(fq, g.ix, g.stY);
      var fw = ctx.measureText(fq).width + GAP * 2;
      ctx.setFont(FONT.title, 'bold');
      ctx.fillText(truncateText(ctx, station.name, g.iw - fw), g.ix + fw, g.stY);
      ctx.setFont(FONT.small);
      ctx.fillText(truncateText(ctx, station.call + ' · ' + station.tag, g.iw - fw), g.ix + fw, g.stY + FONT.title + GAP);
      ctx.fillRect(g.ix, g.ruleY, g.iw, RULE);

      // What is on.
      var ny = g.nowY;
      ctx.setFont(FONT.label, 'mono');
      ctx.fillText(busy ? 'TUNING IN' : cur ? 'NOW PLAYING' : 'ON THIS FREQUENCY', g.ix, ny);
      if (show && show.album) {
        var kl = s.kept ? 'ON SHELF ✓' : '+ KEEP SHOW';
        var kw = ctx.measureText(kl).width + uiPx(env, 12), kh = FONT.label + uiPx(env, 8);
        var kx = g.ix + g.iw - kw, ky = ny - uiPx(env, 4);
        if (s.kept) ctx.fillText(kl, kx + uiPx(env, 6), ny);
        else {
          var kd = pressed === 'dial_keep';
          if (kd) { ctx.fillRect(kx, ky, kw, kh); ctx.setColor(THEME.bg); }
          else { ctx.setLineWidth(RULE); ctx.strokeRect(kx, ky, kw, kh); ctx.setLineWidth(1); }
          ctx.fillText(kl, kx + uiPx(env, 6), ny);
          ctx.setColor(THEME.ink);
          env.hitZone(kx - GAP, ky - GAP, kw + GAP * 2, kh + GAP * 2, 'dial_keep');
        }
      }
      ny += FONT.label + GAP;
      ctx.setFont(FONT.title, 'bold');
      var title = busy ? '~ ~ ~  static  ~ ~ ~' : cur ? cleanName(cur.name) : station.name;
      ctx.fillText(truncateText(ctx, title, g.iw), g.ix, ny);
      ny += FONT.title + GAP;
      ctx.setFont(FONT.small);
      var by = '';
      if (cur && show) by = [show.creator, show.venue, show.coverage].filter(Boolean).join(' · ');
      else if (cur) by = [cur.by, cur.album].filter(Boolean).join(' · ');
      if (by) { ctx.fillText(truncateText(ctx, by, g.iw), g.ix, ny); ny += FONT.small + GAP; }
      // A concert's date; tonight's anniversary inverted, it is the point.
      var ago = show && show.date ? yearsAgo(env, show.date) : 0;
      var dx = g.ix;
      if (show && show.date) {
        if (show.onThisDay && ago > 0) {
          var tag = ' ' + ago + ' YEARS AGO TONIGHT ';
          ctx.setFont(FONT.label, 'mono');
          var tw2 = ctx.measureText(tag).width;
          ctx.fillRect(dx, ny - 2, tw2, FONT.label + 4);
          ctx.setColor(THEME.bg); ctx.fillText(tag, dx, ny); ctx.setColor(THEME.ink);
          dx += tw2 + GAP;
        }
        ctx.setFont(FONT.small);
        ctx.fillText(show.date, dx, ny);
        ny += FONT.small + GAP;
      }
      if (!st && !busy && !err) {
        ctx.fillText(truncateText(ctx, '“' + station.patter[0] + '”', g.iw), g.ix, ny);
        ny += FONT.small + GAP;
        line = 'Press PLAY to tune in.';
      }
      ctx.setFont(FONT.small);
      ctx.fillText(truncateText(ctx, (busy || err || !st ? '' : '“') + line + (busy || err || !st ? '' : '”'), g.iw), g.ix, ny);

      // Cassette keys: TUNE <, PLAY, SKIP, TUNE >.
      var cols = layoutX(g.ix, g.iw).cols(4, GAP);
      var caps = ['TUNE', playing ? 'PAUSE' : 'PLAY', 'SKIP', 'TUNE'];
      var icons = ['chevron_left', playing || buffering || busy ? 'pause' : 'play', 'skip_next', 'chevron_right'];
      var ids = ['dial_prev', 'dial_play', 'dial_skip', 'dial_next'];
      for (var k = 0; k < 4; k++) {
        key(ctx, env, icons[k], cols[k].x, g.keyY, cols[k].w, g.keyH, ids[k], k === 1 && (playing || busy));
        ctx.setFont(FONT.label, 'mono');
        var cw = ctx.measureText(caps[k]).width;
        ctx.fillText(caps[k], cols[k].x + Math.floor((cols[k].w - cw) / 2), g.keyY + g.keyH + uiPx(env, 4));
      }
    }
  }).enter({ opacity: 1, scale: 1 }));
  if (layered) {
    var nx = freqX(g, station.freq), chipY = g.dialY + uiPx(env, 6), ny0 = chipY + FONT.label + uiPx(env, 8) + uiPx(env, 3) + uiPx(env, 6);
    var nh = g.dialY + g.dialH - ny0 - 2;
    needleCard(env, { cx: nx, cy: ny0 + Math.floor(nh / 2), w: uiPx(env, 4), h: nh });
  } else _needleCmd = null;

  // The signal strip: meter, progress, time. Its own card so the once-a-second
  // repaint does not redraw the faceplate.
  var pos = st ? st.position : 0, total = st && st.duration > 0 ? st.duration : (cur && cur.secs ? cur.secs * 1000 : 0);
  var sec = Math.floor(pos / 1000);
  var anim = layersAnimate(env);
  kids.push(ui.canvas({
    key: 'dialLive', x: 0, y: g.liveY, w: W, h: g.liveH, origin: 'widget', transition: _UI_CUT,
    deps: [W, g.liveY, sec, total, playing, buffering, busy, anim],
    draw: function(ctx) {
      ctx.setColor(THEME.ink);
      var ly = g.liveY + GAP;
      // Signal: five bars; full while on the air, a flicker per second on an
      // LCD, one bar while tuning.
      var bw = uiPx(env, 5), bg = uiPx(env, 3), bh = FONT.small;
      var lit = busy || buffering ? 1 : playing ? (anim ? 3 + ((sec * 7) % 3) : 5) : 0;
      for (var b = 0; b < 5; b++) {
        var hh = Math.round(bh * (b + 1) / 5), bx = g.ix + b * (bw + bg);
        if (b < lit) ctx.fillRect(bx, ly + bh - hh, bw, hh);
        else { ctx.setLineWidth(uiLine(env, 1)); ctx.strokeRect(bx, ly + bh - hh, bw, hh); ctx.setLineWidth(1); }
      }
      var px0 = g.ix + 5 * (bw + bg) + GAP;
      ctx.setFont(FONT.small, 'mono');
      var tt = st ? formatMs(pos) + (total ? ' / ' + formatMs(total) : '') : '--:--';
      var tw = ctx.measureText(tt).width;
      ctx.fillText(tt, g.ix + g.iw - tw, ly);
      var pw = g.ix + g.iw - tw - GAP - px0, py = ly + Math.floor(bh / 2) - 2;
      ctx.setLineWidth(uiLine(env, 1));
      ctx.strokeRect(px0, py, pw, uiPx(env, 5));
      ctx.setLineWidth(1);
      if (total > 0) ctx.fillRect(px0, py, Math.round(pw * Math.min(1, pos / total)), uiPx(env, 5));
    }
  }));

  // Coming up: the next records on this station; tap one to jump there.
  if (g.upH > FONT.label + uiPx(env, 40)) {
    var upY = g.upY, rowH = uiTouchSize(env, 40);
    var nRows = Math.floor((g.upH - FONT.label - GAP) / rowH);
    var upcoming = [], dirList = st ? [] : stations.list(env).filter(function(x) { return x.id !== station.id; }).slice(0, nRows);
    if (st) for (var j = st.index + 1; j < st.queue.length && upcoming.length < nRows; j++) upcoming.push(j);
    kids.push(ui.canvas({
      key: 'dialUp', x: 0, y: upY, w: W, h: g.upH, origin: 'widget', zones: true, transition: _UI_CUT,
      deps: [W, upY, g.upH, upcoming.join(','), st && st.queueKey, station.id, dirList.length, pressed],
      draw: function(ctx) {
        ctx.setColor(THEME.ink);
        if (!st) {
          // Off the air: the rest of the dial, one tap to tune.
          var dy = sectionLabel(ctx, env, 'Also on the dial', upY);
          for (var d = 0; d < dirList.length; d++) {
            var o = dirList[d], oy = dy + d * rowH, oid = 'dial_st_' + o.id;
            if (pressed === oid) { ctx.fillRect(PAD, oy, W - PAD * 2, rowH); ctx.setColor(THEME.bg); }
            ctx.setFont(FONT.small, 'mono');
            var fl = o.freq.toFixed(1), fw2 = ctx.measureText('000.0').width + GAP * 2;
            ctx.fillText(fl, PAD + GAP, midTextY(ctx, oy, rowH));
            ctx.setFont(FONT.body, 'bold');
            var nm = o.name, nw2 = ctx.measureText(nm).width + GAP * 2;
            ctx.fillText(nm, PAD + GAP + fw2, midTextY(ctx, oy, rowH));
            ctx.setFont(FONT.small);
            ctx.fillText(truncateText(ctx, o.tag, W - PAD * 2 - fw2 - nw2 - GAP * 2), PAD + GAP + fw2 + nw2, midTextY(ctx, oy, rowH));
            ctx.setColor(THEME.ink);
            if (d < dirList.length - 1) ctx.fillRect(PAD, oy + rowH - RULE, W - PAD * 2, RULE);
            env.hitZone(PAD, oy, W - PAD * 2, rowH, oid);
          }
          return;
        }
        var ry = sectionLabel(ctx, env, 'Coming up', upY, { right: (st.queue.length - st.index - 1) + ' more' });
        if (!upcoming.length) {
          ctx.setFont(FONT.small);
          ctx.fillText(stations.byId(env, station.id).kind === 'archive' ? 'Last song of the show. Another show follows.' : 'That was the last record.', PAD, ry + GAP);
          return;
        }
        for (var r = 0; r < upcoming.length; r++) {
          var it = st.queue[upcoming[r]], yy = ry + r * rowH, id = 'dial_up_' + upcoming[r];
          var dn = pressed === id;
          if (dn) { ctx.fillRect(PAD, yy, W - PAD * 2, rowH); ctx.setColor(THEME.bg); }
          ctx.setFont(FONT.small, 'mono');
          ctx.fillText(pad2(r + 1), PAD + GAP, midTextY(ctx, yy, rowH));
          var lw = ctx.measureText('00').width + GAP * 2;
          var dur = it.secs ? formatSec(it.secs) : '';
          var dw = dur ? ctx.measureText(dur).width + GAP : 0;
          if (dur) ctx.fillText(dur, W - PAD - dw, midTextY(ctx, yy, rowH));
          ctx.setFont(FONT.body);
          ctx.fillText(truncateText(ctx, cleanName(it.name), W - PAD * 2 - lw - dw - GAP), PAD + GAP + lw, midTextY(ctx, yy, rowH));
          ctx.setColor(THEME.ink);
          if (r < upcoming.length - 1) ctx.fillRect(PAD, yy + rowH - RULE, W - PAD * 2, RULE);
          env.hitZone(PAD, yy, W - PAD * 2, rowH, id);
        }
      }
    }));
  }
  if (playing) env.timer(1000);
  if (buffering) env.timer(500);
  return ui.zstack({ key: 'dial' }, kids);
}

// Label for the now-playing panel on the other tabs.
function onAirLabel(env, st) {
  var k = st && st.queueKey || '';
  if (k.indexOf('radio:') !== 0) return null;
  var station = stations.byId(env, k.slice(6));
  return station ? station.call + ' ' + station.freq.toFixed(1) : null;
}

module.exports = { tree: tree, onInput: onInput, onAirLabel: onAirLabel, cancelTune: cancelTune };
