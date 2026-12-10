// Playback belongs to lib/_player.js (one MediaPlayer shared with Radio,
// state in cacheShared('player')), so leaving this app keeps the music going
// and service.jobs keeps the position moving. This file only browses and
// draws.
var player = require('./_player.js');
// params {fixture: "demo"}: a stand-in player with no audio, so the carousel
// and the scrub bar render and respond on a host without a player.
var fixture = require('./fixture.js');
function isFixture(env) { return !!(env.params && (env.params.fixture === 'demo' || env.params.fixture === 'radio')); }
function P(env) { return isFixture(env) ? fixture : player; }

// CC0 / public-domain albums streamed from archive.org (see catalog.js).
var CATALOG = require('./catalog.js');
var discover = require('./discover.js');
var dial = require('./dial.js');       // the Dial tab: Music as a radio
var intents = require('./_intents.js');
var download = require('./download.js');   // offline copies of catalogue albums

// A scan whose JNI callbacks never all return (seen on the Minimal Phone: the
// screen sat on "Scanning for music..." forever) gives up after this long and
// shows the empty state with Rescan instead of spinning.
var SCAN_TIMEOUT_MS = 8000;

// Start (or restart) the library scan. The start time and a generation
// counter live in env.cache so they survive hot reload but not a process
// restart (a restart re-scans anyway). A result from a superseded scan is
// dropped; a late result from the current scan still lands after a timeout.
function startScan(env) {
  var s = env.state;
  var gen = (env.cache('_scanGen') || 0) + 1;
  env.cache('_scanGen', gen);
  env.cache('_scanStart', Date.now());
  s.scanDone = false;
  s.error = null;
  P(env).scanLibrary(env, function(files) {
    if (env.cache('_scanGen') !== gen) return;
    s.files = files;
    s.scanDone = true;
  });
}

// --- queue / view model -----------------------------------------------------
// s.tab   : 'dial' | 'pd' | 'local' | 'discover' | 'queue'   what is on screen
//           (the queue opens from the now-playing panel; s.queueFrom is
//           the tab Back returns to)
// s.album : catalogue id | null     open album inside the Public domain tab
// The queue itself lives in the player (status.queueKey = 'local' |
// 'pd:<id>' names the list it came from). The list on screen and the queue
// are separate so browsing an album never interrupts what is playing; tapping
// a track hands that list to the player.

function albums(env) { return CATALOG.concat(env.state.archiveAlbums || []); }
function albumById(id, env) {
  var list = albums(env);
  for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return null;
}

// A downloaded track plays from its local file; everything else streams.
function albumTracks(env, a) {
  var out = [];
  for (var i = 0; i < a.tracks.length; i++) {
    var p = download.resolvePath(env, a, i);
    var local = p !== a.tracks[i].url;
    out.push({ name: a.tracks[i].name, path: p, secs: a.tracks[i].secs, stream: !local, local: local });
  }
  return out;
}

// Items in the visible list, or null when the album picker is showing.
function viewItems(env, s) {
  if (s.tab === 'queue') {
    var st = musicStatus(env);
    return st ? st.queue : [];
  }
  if (s.tab === 'pd') {
    var a = s.album ? albumById(s.album, env) : null;
    return a ? albumTracks(env, a) : null;
  }
  return s.files || [];
}

function viewKey(s) {
  return s.tab === 'pd' ? 'pd:' + s.album : 'local';
}

// The player's status when it is playing for us; a Radio-owned player reads
// as "Nothing playing" here (and starting a track here silences the radio).
function musicStatus(env) {
  var st = P(env).status(env);
  return st.source === 'music' && st.queue.length ? st : null;
}

function nowPlaying(env) {
  var st = musicStatus(env);
  return st ? P(env).current(env) : null;
}

// Hand a list to the player starting at index i, remembering which list it is
// (viewKey) so the ">" marker lands on the right rows.
function startQueue(env, s, items, i) {
  P(env).play(env, {
    queue: items, index: i, source: 'music',
    queueKey: s.tab === 'queue' && musicStatus(env) ? musicStatus(env).queueKey : viewKey(s),
    owner: 'app.music@full()',
    cb: function(err) {
      if (err && env.log) env.log('music: play failed ' + String(err).slice(0, 120));
    }
  });
}

function stepTrack(env, s, delta) {
  if (!musicStatus(env)) return false;
  return delta > 0 ? P(env).next(env) : P(env).prev(env);
}

// --- Scrub bar ----------------------------------------------------------------
// The progress bar seeks: a tap jumps there, a drag scrubs. On an LCD (layer
// cadence "vsync") the knob is a small retained card (env.layers.card) and a
// drag only moves that card under the finger -- no JS render, the damage is
// the knob's old and new rects -- and the seek lands on release. On e-ink the
// knob is drawn into the frame and a drag seeks once, on release.
var _scrub = null;     // {gid, x} while a finger scrubs
var _knobCmd = null;   // the knob position last commanded with to()

function knobLayered(env) {
  var L = env.layers;
  return !!(L && typeof L.card === 'function' && typeof L.to === 'function' &&
            !isEmbedded(env) && layersAnimate(env));
}

function scrubInput(env) {
  var g = env.cache('_scrubGeo');
  if (!g) { _scrub = null; return null; }
  var input = env.input || {}, drag = input.drag || {}, touch = input.touch || {};
  var sw = input.swipe || {};
  var gid = touch.gestureId || 0;
  var clampX = function(x) { return Math.max(g.x, Math.min(g.x + g.w, x)); };
  var seekTo = function(x) {
    P(env).seek(env, Math.round((clampX(x) - g.x) / g.w * g.total));
    return { handled: true, repaint: true };
  };
  var moveKnob = function(x) {
    if (!g.layered) return;
    env.layers.to('mu:knob', { cx: clampX(x), cy: g.cy, duration: 0 });
    _knobCmd = null;   // a finger position, not where the track is
  };
  if (_scrub && (!gid || _scrub.gid === gid)) {
    if (drag.active && !drag.ended && !sw.active && touch.type !== 'cancel') {
      _scrub.x = drag.x;
      moveKnob(drag.x);
      return { handled: true, repaint: false };
    }
    // Release: seek where the finger left the bar (a cancel puts it back).
    var x = drag.x != null ? drag.x : (touch.x != null ? touch.x : _scrub.x);
    _scrub = null;
    spendGesture(env);
    if (touch.type === 'cancel') return { handled: true, repaint: true };
    return seekTo(x);
  }
  _scrub = null;
  // Where the finger went down: the swipe's start for a fling (its drag
  // fields are zeroed), else the drag's, else the touch's.
  var src = sw.active ? sw : (drag.active || drag.ended) ? drag : null;
  var x0 = src && src.startX != null ? src.startX : touch.downX;
  var y0 = src && src.startY != null ? src.startY : touch.downY;
  var onBar = x0 != null && y0 != null && y0 >= g.y0 && y0 < g.y1 &&
              x0 >= g.x - g.d && x0 <= g.x + g.w + g.d;
  if (!onBar || gestureSpent(env)) return input.hit === 'scrub' && touch.x != null ? seekTo(touch.x) : null;
  if (drag.active && !drag.ended && !sw.active) {
    _scrub = { gid: gid, x: drag.x };
    moveKnob(drag.x);
    return { handled: true, repaint: false };
  }
  if (sw.active || drag.ended) {   // a stroke too quick to report a drag
    spendGesture(env);
    return seekTo(sw.active ? sw.x : drag.x);
  }
  if (input.hit === 'scrub') return seekTo(touch.x != null ? touch.x : x0);
  return null;
}

// Bar + knob geometry: where the fill ends, where the knob sits, the touch
// band. The knob is drawn into the bar card on e-ink, and is a retained card
// of its own (knobCard) on an LCD.
function scrubGeom(env, x, y, w, barH, position, totalMs, canSeek) {
  var frac = totalMs > 0 ? Math.max(0, Math.min(1, position / totalMs)) : 0;
  var d = Math.max(barH * 2 + 4, uiPx(env, 20));
  d += d & 1;
  var ky = y + Math.floor(barH / 2), zoneH = uiTouchSize(env, 44);
  return { x: x, y: y, w: w, barH: barH, totalMs: totalMs, canSeek: canSeek,
           fill: Math.floor(w * frac), kx: x + Math.round(w * frac), ky: ky, d: d,
           zoneH: zoneH, zy: ky - Math.floor(zoneH / 2), layered: knobLayered(env) };
}

// Bar + knob. Registers the 'scrub' zone and publishes the geometry onInput
// reads; with nothing to seek it is the plain progress bar.
function drawScrubBar(ctx, env, g) {
  var x = g.x, y = g.y, w = g.w, barH = g.barH;
  ctx.setLineWidth(uiLine(env, 2));
  ctx.strokeRect(x, y, w, barH);
  ctx.setLineWidth(1);
  var fill = g.fill;
  if (fill > 0) ctx.fillRect(x, y, Math.min(fill, w), barH);
  if (!g.canSeek) { env.cache('_scrubGeo', null); return; }
  var d = g.d, kx = g.kx, ky = g.ky, zoneH = g.zoneH, zy = g.zy;
  env.cache('_scrubGeo', { x: x, w: w, cy: ky, d: d, y0: zy, y1: zy + zoneH,
                           total: g.totalMs, layered: g.layered });
  env.hitZone(x - Math.floor(d / 2), zy, w + d, zoneH, 'scrub');
  if (!g.layered) {
    ctx.fillCircle(kx, ky, Math.floor(d / 2));
    ctx.setColor(THEME.bg);
    ctx.fillCircle(kx, ky, Math.max(2, Math.floor(d / 2) - uiLine(env, 3)));
    ctx.setColor(THEME.ink);
  }
}

// The LCD knob: a retained card declared every frame (render liveness) and
// moved with to(); a drag moves it from onInput with no render.
function knobCard(env, g) {
  if (!g.canSeek || !g.layered) return;
  var d = g.d, kx = g.kx, ky = g.ky;
  env.layers.card('mu:knob', { w: d, h: d, radius: Math.floor(d / 2), z: 5,
                               fill: '#FFFFFF', border: '#000000', cx: kx, cy: ky });
  var at = kx + ':' + ky;
  if (!_scrub && _knobCmd !== at) {
    env.layers.to('mu:knob', { cx: kx, cy: ky, duration: 0 });
    _knobCmd = at;
  }
}

// --- Album carousel --------------------------------------------------------------
// The Public domain tab shows one album per page: a ui.pager ('albums'), one
// kept canvas per page. On an LCD the band follows the finger and the
// neighbours are painted ahead, so a drag or fling slides cached pixels and
// settles; on e-ink a swipe, a slow drag or the pager turns it in one refresh.
function carouselInput(env, s) {
  var r = uiPagerInput(env, 'albums');
  if (!r || !(r.handled || r.repaint)) return null;
  return { handled: r.handled, repaint: r.repaint };
}

// Generated cover: a black square with the title set large in white and a
// stripe pattern per album, so neighbours read as different at a glance.
function drawCover(ctx, env, a, i, x, y, size, pressed) {
  var fg = pressed ? '#000000' : '#FFFFFF', bg = pressed ? '#FFFFFF' : '#000000';
  ctx.setColor(bg);
  ctx.fillRect(x, y, size, size);
  ctx.setColor(THEME.ink);
  ctx.setLineWidth(uiLine(env, 3));
  ctx.strokeRect(x, y, size, size);
  ctx.setLineWidth(1);
  var inset = Math.round(size * 0.08);
  ctx.setColor(fg);
  var stripes = 2 + (i % 3), sh = Math.max(2, Math.round(size * 0.018));
  var sy0 = y + size - inset - stripes * sh * 3;
  for (var k = 0; k < stripes; k++)
    ctx.fillRect(x + inset, sy0 + k * sh * 3, Math.round((size - inset * 2) * (1 - k * 0.12)), sh);
  ctx.setFont(FONT.small);
  ctx.fillText(truncateText(ctx, a.composer, size - inset * 2), x + inset, y + inset);
  var big = Math.max(FONT.small, Math.min(FONT.heading, Math.round(size * 0.12)));
  ctx.setFont(big, 'bold');
  var lines = wrapText(ctx, a.title, size - inset * 2);
  var lh = ctx.measureText('Mg').height + 2;
  var textY = y + inset + FONT.small + GAP;
  var maxLines = Math.max(0, Math.floor((sy0 - GAP - textY) / lh));
  for (var l = 0; l < Math.min(lines.length, maxLines); l++)
    ctx.fillText(l === maxLines - 1 ? truncateText(ctx, lines.slice(l).join(' '), size - inset * 2) : lines[l], x + inset, textY + l * lh);
  ctx.setColor(THEME.ink);
}

function drawAlbumPage(ctx, env, a, i, y, h, ps, pressed) {
  var W = env.w, innerW = W - PAD * 2;
  var actionH = uiTouchSize(env, 48);
  var size = Math.max(uiPx(env, 90), Math.min(uiPx(env, 208), h - actionH - FONT.title - FONT.small * 2 - GAP * 8));
  var cx = Math.floor((W - size) / 2), wid = 'album_' + a.id;
  drawCover(ctx, env, a, i, cx, y, size, pressed === wid);
  var ly = layoutY(y + size + GAP);
  ctx.setColor(THEME.ink);
  ctx.setFont(FONT.title, 'bold');
  var playingHere = ps && ps.queueKey === 'pd:' + a.id && ps.playing;
  ly.text(ctx, truncateText(ctx, (playingHere ? '> ' : '') + a.title, innerW), {center: W, gap: GAP});
  ctx.setFont(FONT.small);
  ly.text(ctx, truncateText(ctx, a.composer + ' / ' + a.artist, innerW), {center: W, gap: GAP});
  var dst = download.albumStatus(env, a);
  var meta = a.tracks.length + ' tracks · ' + a.license + (dst.downloaded >= dst.total ? ' · Offline' : dst.downloaded ? ' · ' + dst.downloaded + ' saved' : '');
  ly.text(ctx, truncateText(ctx, meta, innerW), {center: W, gap: GAP});
  env.hitZone(PAD, y, innerW, ly.y - y - GAP, wid);
  var cols = layoutX(PAD, innerW).cols(2, GAP);
  drawButton(ctx, env, 'Play album', cols[0].x, ly.y, cols[0].w, actionH, 'listen_' + a.id, {filled: true});
  drawButton(ctx, env, 'View tracks', cols[1].x, ly.y, cols[1].w, actionH, wid);
}

function carouselTree(env, s, y) {
  var W = env.w, H = env.h;
  var catalog = albums(env), n = catalog.length;
  var pagerH = uiPagerHeight(env);
  var band = { x: 0, y: y, w: W, h: Math.max(1, H - y - GAP - pagerH) };
  var ps = musicStatus(env);
  var pressed = (env.input && env.input.pressed) || null;  // lint-render-input: allow
  return ui.pager(env, {
    key: 'albums', stateKey: 'albPage', count: n, x: 0, y: band.y, w: W, h: band.h,
    indicator: { x: PAD, y: band.y + band.h + GAP, w: W - PAD * 2, h: pagerH }
  }, function(i) {
    var a = catalog[i], dst = download.albumStatus(env, a);
    var playingHere = !!(ps && ps.queueKey === 'pd:' + a.id && ps.playing);
    return ui.canvas({
      key: 'album', x: 0, y: band.y, w: W, h: band.h, origin: 'widget', zones: true,
      deps: [a.id, W, H, band.y, band.h, playingHere, dst.downloaded, pressed],
      draw: function(ctx) {
        ctx.setColor(THEME.bg);
        ctx.fillRect(0, band.y, W, band.h);
        drawAlbumPage(ctx, env, a, i, band.y + GAP, band.h - GAP, ps, pressed);
      }
    });
  });
}

module.exports = {
  name: 'app.music',
  params: {},

  init(env) {
    if (!P(env).available(env)) return;   // no MediaPlayer off Android
    initState(env, {
      scrollY: 0,
      pdScroll: 0,
      files: null,
      scanDone: false,
      error: null,
      tab: 'dial',
      station: null,
      onAir: null,
      queueScroll: 0,
      archiveAlbums: [],
      archiveMode: 'pd',
      archiveQuery: '',
      discoverScroll: 0,
      album: null,
      dlNote: null
    });
    // Also rescan when a previous scan was persisted mid-flight (files set,
    // scanDone false) -- otherwise nothing ever finishes it.
    if (!env.state.files || !env.state.scanDone) startScan(env);
  },

  // Input lives here; render() is draw-only apart from the position poll, so
  // the 1s progress timer can never re-fire play/pause or a track change.
  onInput(events, env) {
    if (!P(env).available(env)) return false;
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      var hit = env.input.hit;
      var key = env.input.key;

      if (s.help && (key === 'Escape' || hit === 'back_btn' || hit === 'help_done')) {
        s.help = false;
        return claimed();
      }
      if (hit === 'music_help') { if (s.tab === 'discover') discover.cancel(env); s.help = true; return true; }
      if (s.help) return false;

      // Back inside an album returns to the album list, not to the launcher.
      if (s.tab === 'pd' && s.album && (key === 'Escape' || hit === 'back_btn' || hit === 'albums_btn')) {
        if (s.albumFromDiscover) { s.tab = 'discover'; s.albumFromDiscover = false; }
        s.album = null;
        s.pdScroll = 0;
        return claimed();
      }
      if (s.tab === 'queue' && (key === 'Escape' || hit === 'back_btn' || hit === 'queue_close')) {
        s.tab = s.queueFrom || 'dial';
        return claimed();
      }
      if (s.tab === 'discover' && (key === 'Escape' || hit === 'back_btn')) {
        if (s.focus === 'archive_query') { s.focus = null; if (env.hideKeyboard) env.hideKeyboard(); return claimed(); }
        discover.cancel(env); s.tab = 'pd'; return claimed();
      }
      if (handleBack(env)) return true;

      if (hit === 'tab_dial' || hit === 'tab_local' || hit === 'tab_pd' || hit === 'tab_discover') {
        if (s.tab === 'discover') discover.cancel(env);
        s.tab = hit === 'tab_pd' ? 'pd' : hit === 'tab_dial' ? 'dial' : hit === 'tab_discover' ? 'discover' : 'local';
        return true;
      }
      // The now-playing panel opens what is queued.
      if (hit === 'np_queue' && s.tab !== 'queue') {
        s.queueFrom = s.tab; s.tab = 'queue'; s.queueScroll = 0;
        return true;
      }
      if (s.tab === 'dial') {
        var dr = dial.onInput(env, P(env));
        if (dr != null) return dr;
        return false;
      }
      if (s.tab === 'discover') return discover.onInput(env, function(album) {
        var saved = s.archiveAlbums || [], found = false;
        for (var i = 0; i < saved.length; i++) if (saved[i].id === album.id) { saved[i] = album; found = true; break; }
        if (!found) saved.push(album);
        s.archiveAlbums = saved;
        for (var j = 0; j < saved.length; j++) if (saved[j].id === album.id) s.albPage = CATALOG.length + j;
        s.album = album.id; s.tab = 'pd'; s.pdScroll = 0;
        s.albumFromDiscover = true; s.dlNote = null;
        if (env.hideKeyboard) env.hideKeyboard();
      });
      var scrub = scrubInput(env);
      if (scrub) return scrub;
      if (hit === 'album_source' && s.album) {
        var sourceAlbum = albumById(s.album, env);
        if (sourceAlbum) intents.openLink(env, 'https://' + sourceAlbum.source.split(',')[0].trim());
        return true;
      }

      if (hit === 'rescan_btn') {
        startScan(env);
        env.timer(300);
        return true;
      }

      if (hit === 'playpause' || key === ' ') {
        var st = musicStatus(env);
        if (!st) {
          // Nothing queued yet (or the radio owns the player): start
          // whatever list is on screen.
          if (s.tab === 'pd' && !s.album) {
            // The carousel is an album selection too. Open its visible
            // album so Play has tracks and a matching queue key.
            var catalog = albums(env);
            var album = catalog[Math.max(0, Math.min(catalog.length - 1, s.albPage || 0))];
            if (!album) return false;
            s.album = album.id;
            s.pdScroll = 0;
          }
          var vi = viewItems(env, s);
          if (!vi || vi.length === 0) return false;
          startQueue(env, s, vi, 0);
          return true;
        }
        // Buffering: a tap cancels the connect. Otherwise pause/resume (a
        // player lost to a restart is rebuilt at the remembered position).
        P(env).toggle(env);
        if (P(env).status(env).playing) env.timer(1000);
        return true;
      }
      if (hit === 'prev' || key === 'ArrowLeft') return stepTrack(env, s, -1);
      if (hit === 'next' || key === 'ArrowRight') return stepTrack(env, s, 1);

      if (hit === 'dl_album' && s.tab === 'pd' && s.album) {
        var da = albumById(s.album, env);
        if (!da || da.downloadable === false) return false;
        var dst = download.albumStatus(env, da);
        if (dst.job && dst.job.state === 'running') {
          download.cancelAlbumDownload(env, da);
        } else {
          download.clearFinished(env, da);
          s.dlNote = null;
          download.startAlbumDownload(env, da, function(job, reason) {
            if (!job && reason === 'permission') s.dlNote = 'Allow storage access, then tap Download again';
            else if (!job && reason === 'nojni') s.dlNote = 'Downloads need Android';
          });
        }
        return true;
      }

      if (hit && hit.indexOf('listen_') === 0) {
        var selected = albumById(hit.slice(7), env);
        if (!selected) return false;
        s.albumFromDiscover = false;
        s.album = selected.id;
        s.pdScroll = 0;
        startQueue(env, s, albumTracks(env, selected), 0);
        return true;
      }

      if (hit && hit.indexOf('album_') === 0) {
        var a = albumById(hit.slice(6), env);
        if (!a) return false;
        s.albumFromDiscover = false;
        s.dlNote = null;
        s.album = a.id;
        s.pdScroll = 0;
        return true;
      }

      if (hit && hit.indexOf('track_') === 0) {
        var items = viewItems(env, s) || [];
        var t = parseInt(hit.slice(6), 10);
        if (t >= 0 && t < items.length) {
          startQueue(env, s, items, t);
          return true;
        }
        return false;
      }

      if (s.tab === 'pd' && !s.album) {
        var car = carouselInput(env, s);
        if (car) return car;
      }
      return pageListInput(env, { stateKey: s.tab === 'pd' ? 'pdScroll' : s.tab === 'queue' ? 'queueScroll' : 'scrollY' });
    });
  },

  // Retained tree (uiTreeMode): header, tabs + now playing, the scrub bar
  // (repainted once a second while playing), transport, then the library
  // list, the album carousel (ui.pager) or an album's tracks (ui.pageList).
  // Without a layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? musicTree(env) : null; },

  render(ctx, env) {
    if (!P(env).available(env)) {
      drawUnavailable(ctx, env, 'Music', 'This device has no audio playback.');
      return;
    }
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, musicTree(env));
  },

  // Playback is the player's, not ours: leaving the app keeps it going.
  destroy(env) {
    discover.cancel(env);
    env.cancelTimers();
  }
};

function musicTree(env) {
  if (!P(env).available(env)) return null;
  var W = env.w;
  var H = env.h;
  var s = env.state;

  // Scan watchdog: a scan with no start stamp (hot reload / restart mid-scan)
  // is restarted; one older than SCAN_TIMEOUT_MS is declared finished so the
  // empty state and its Rescan button show instead of an endless spinner.
  if (!s.scanDone) {
    var scanStart = env.cache('_scanStart');
    if (!scanStart) {
      startScan(env);
    } else if (Date.now() - scanStart > SCAN_TIMEOUT_MS) {
      env.cache('_scanStart', null);
      s.scanDone = true;
      if (!s.files) s.files = [];
      if (s.files.length === 0) s.error = 'Scan timed out';
    }
  }

  // System interruptions can resume the native transport while our cached
  // state still says paused. Reconcile before deciding whether to poll again.
  if (P(env).nativeTransport(env)) P(env).poll(env);
  var st = musicStatus(env);
  var cur = st ? P(env).current(env) : null;
  var playing = !!(st && st.playing);
  var buffering = !!(st && st.buffering);

  // Poll position while playing and on screen; service.jobs does the same
  // in the background, and poll() itself advances at the end of a track.
  if (playing) {
    if (!P(env).nativeTransport(env)) P(env).poll(env);
    env.timer(1000);
  }
  if (buffering) env.timer(500);

  var pressed = env.input.pressed || null;  // lint-render-input: allow
  var kids = [ui.header(env, 'Music', {action: {label: 'Help', id: 'music_help'}})];
  var y = uiHeaderHeight(env);
  if (s.help) {
    kids.push(contentCard(env, 'help', y, [W, H, y, pressed], function(ctx) {
      var ly = layoutY(y + GAP);
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.title, 'bold');
      ly.text(ctx, 'How to listen', {x: PAD, gap: GAP * 2});
      var blocks = [
        'Dial: a radio. Tap a call sign, swipe the dial or press TUNE. Live Wire and The Vault play concerts recorded on today\'s date, years ago. Keep show puts one on your Albums shelf.',
        'Albums: swipe through the shelf. Play album starts at track 1; View tracks opens the song list.',
        'Library: your MP3, OGG and M4A files. Add them to the Music folder, then Rescan.',
        'Search: Internet Archive, public domain or live concerts. Opened results stay in Albums.',
        'Tap the black now-playing panel for what is up next. Browsing never stops the music.',
        'Licenses come from Archive metadata; Source opens the original. Public-domain albums can be downloaded for offline.'
      ];
      ctx.setFont(FONT.body);
      for (var i = 0; i < blocks.length; i++) {
        var lines = wrapText(ctx, blocks[i], W - PAD * 2);
        for (var j = 0; j < lines.length; j++) ly.text(ctx, lines[j], {x: PAD, gap: 2});
        ly.gap(GAP);
      }
      drawButton(ctx, env, 'Got it', PAD, ly.y, W - PAD * 2, uiTouchSize(env, 48), 'help_done', {filled: true});
    }));
    return ui.zstack({key: 'music'}, kids);
  }

  var tabH = uiTouchSize(env, 48);
  var topY = y;
  var displayY = topY + tabH + GAP;
  var displayH = FONT.small + FONT.title + GAP * 4;
  var curName = cur ? cur.name : null;
  var station = dial.onAirLabel(env, st);
  var statusLabel = buffering ? 'Tuning in' : playing ? (station ? 'On air ' + station : 'Now playing') : cur ? 'Paused' : 'Ready to listen';
  var bare = s.tab === 'discover' || s.tab === 'dial';   // tabs only, no now-playing panel
  kids.push(ui.canvas({
    key: 'top', x: 0, y: topY, w: W, h: bare ? tabH : displayY + displayH - topY, origin: 'widget', zones: true,
    transition: _UI_CUT, deps: [W, topY, tabH, s.tab, s.queueFrom, curName, statusLabel, st && st.index, st && st.queue.length, pressed],
    draw: function(ctx) {
      ctx.setColor(THEME.ink);
      var tabs = ['dial', 'pd', 'local', 'discover'], from = s.tab === 'queue' ? s.queueFrom : s.tab;
      drawSegmented(ctx, env, ['Dial', 'Albums', 'Library', 'Search'], PAD, topY, W - PAD * 2, tabH,
                    Math.max(0, tabs.indexOf(from)), ['tab_dial', 'tab_pd', 'tab_local', 'tab_discover']);
      if (bare) return;
      ctx.setColor(THEME.ink);
      ctx.fillRect(PAD, displayY, W - PAD * 2, displayH);
      ctx.setColor(THEME.bg);
      var x = PAD + GAP * 2, tw = W - x * 2;
      ctx.setFont(FONT.small, 'mono');
      ctx.fillText(statusLabel + (cur ? '  ' + (st.index + 1) + '/' + st.queue.length : ''), x, displayY + GAP);
      // Tapping the panel opens the queue (and closes it again).
      var hint = s.tab === 'queue' ? 'CLOSE ×' : cur ? 'UP NEXT ›' : '';
      if (hint) ctx.fillText(hint, W - x - ctx.measureText(hint).width, displayY + GAP);
      ctx.setFont(FONT.title, 'bold');
      ctx.fillText(truncateText(ctx, cur ? cur.name.replace(/\.(mp3|m4a|ogg|wav|flac|aac)$/i, '') : 'Quiet in here. Try the Dial.', tw), x, displayY + FONT.small + GAP * 2);
      ctx.setColor(THEME.ink);
      if (hint) env.hitZone(PAD, displayY, W - PAD * 2, displayH, s.tab === 'queue' ? 'queue_close' : 'np_queue');
    }
  }).enter({ opacity: 1, scale: 1 }));
  if (s.tab === 'discover') {
    env.cache('_scrubGeo', null);
    kids.push(discover.tree(env, topY + tabH + GAP));
    return ui.zstack({key:'music'}, kids);
  }
  if (s.tab === 'dial') {
    env.cache('_scrubGeo', null);
    kids.push(dial.tree(env, P(env), topY + tabH + GAP));
    return ui.zstack({key:'music'}, kids);
  }
  y = displayY + displayH + GAP * 2;

  if (cur) {
    // Progress bar: a scrub bar once something is queued.
    var position = st ? st.position : 0;
    var totalMs = (st && st.duration > 0) ? st.duration : (cur && cur.secs ? cur.secs * 1000 : 1);
    var barX = PAD;
    var barW = W - PAD * 2;
    var barH = uiPx(env, 8);
    if (_scrub) env.cancelTimers();   // the knob is the finger's until release
    var sg = scrubGeom(env, barX, y, barW, barH, position, totalMs, !!(cur && totalMs > 1));
    knobCard(env, sg);

    // Time (or the stream state)
    var streamErr = null;
    if (st && st.error && !playing && !buffering) {
      streamErr = cur && cur.stream ? 'Stream failed - check your connection' : 'Error: ' + st.error;
    }
    var leftTxt = buffering ? 'Buffering...' : (streamErr || formatMs(position));
    var rightTxt = cur ? formatMs(totalMs) : '--:--';
    var timeY = y + barH + GAP;
    var scrubY = Math.min(y - GAP, sg.zy, sg.ky - Math.floor(sg.d / 2) - 1);
    var scrubH = Math.max(timeY + FONT.small + GAP, sg.zy + sg.zoneH) - scrubY;
    kids.push(ui.canvas({
      key: 'scrub', x: 0, y: scrubY, w: W, h: scrubH, origin: 'widget', zones: true, transition: _UI_CUT,
      deps: [W, y, barH, sg.fill, sg.canSeek, sg.layered, sg.layered ? 0 : sg.kx, sg.d, sg.zoneH, sg.totalMs, leftTxt, rightTxt],
      draw: function(ctx) {
        ctx.setColor(THEME.ink);
        drawScrubBar(ctx, env, sg);
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, leftTxt, Math.floor(W * 0.7)), barX, timeY);
        rightText(ctx, rightTxt, timeY, W);
      }
    }).enter({ opacity: 1, scale: 1 }));
    y = timeY + FONT.small + GAP * 2;

    // Transport
    var btnH = uiTouchSize(env, FONT.body + PAD);
    var btnW = Math.max(80, btnH * 2);
    var spacing = PAD;
    var totalBtnW = btnW * 3 + spacing * 2;
    var btnX = Math.floor((W - totalBtnW) / 2);
    var trY = y;
    kids.push(ui.canvas({
      key: 'transport', x: 0, y: trY, w: W, h: btnH + GAP * 2 + RULE, origin: 'widget', zones: true,
      transition: _UI_CUT, deps: [W, trY, btnW, btnH, playing, pressed],
      draw: function(ctx) {
        ctx.setColor(THEME.ink);
        drawIconButton(ctx, env, 'skip_prev', btnX, trY, btnW, btnH, 'prev');
        drawIconButton(ctx, env, playing ? 'pause' : 'play', btnX + btnW + spacing, trY, btnW, btnH, 'playpause', { filled: true });
        drawIconButton(ctx, env, 'skip_next', btnX + (btnW + spacing) * 2, trY, btnW, btnH, 'next');
        // Separator
        ctx.fillRect(PAD, trY + btnH + GAP * 2, W - PAD * 2, RULE);
      }
    }).enter({ opacity: 1, scale: 1 }));
    y += btnH + GAP * 2 + RULE + GAP;

  } else {
    env.cache('_scrubGeo', null);
  }

  if (s.tab === 'queue') {
    var queueY = y;
    kids.push(contentCard(env, 'queueLabel', y, [W, H, y, st && st.queue.length], function(ctx) {
      ctx.setColor(THEME.ink);
      sectionLabel(ctx, env, 'Up next', queueY, {right: st ? st.queue.length + ' tracks' : ''});
      if (!st) {
        ctx.setFont(FONT.body);
        centerLines(ctx, 'Nothing queued. Tune the Dial or play an album.', queueY + FONT.label + GAP * 3, W, {maxW: W - PAD * 4});
      }
    }));
    if (st) kids.push(trackListTree(env, s, y + FONT.label + GAP, st.queue, 'queueScroll', st.queueKey));
  }
  else if (s.tab === 'pd') publicDomainTree(env, s, y, kids);
  else libraryTree(env, s, y, kids);
  return ui.zstack({ key: 'music' }, kids);
}

// A block of the content area drawn by the old immediate code, in a card.
function contentCard(env, key, y, deps, draw) {
  return ui.canvas({
    key: key, x: 0, y: y, w: env.w, h: Math.max(1, env.h - y), origin: 'widget', zones: true,
    transition: _UI_CUT, deps: deps, draw: draw
  }).enter({ opacity: 1, scale: 1 });
}

function libraryTree(env, s, y, kids) {
  var W = env.w, H = env.h;
  var files = s.files || [];
  var pressed = env.input.pressed || null;  // lint-render-input: allow

  if (!s.scanDone) {
    env.timer(500);
    kids.push(contentCard(env, 'scanning', y, [W, H, y], function(ctx) {
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body);
      centerText(ctx, 'Scanning for music...', y + Math.floor((H - y) / 2), W);
    }));
    return;
  }

  if (files.length === 0) {
    kids.push(contentCard(env, 'empty', y, [W, H, y, s.error || null, pressed], function(ctx) {
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body);
      var ey = y + GAP * 2;
      ey = centerLines(ctx, ['No music found'], ey, W, { gap: GAP * 2 });
      ctx.setFont(FONT.small);
      ey = centerLines(ctx, 'Add .mp3, .ogg, or .m4a files to your Music folder and tap Rescan, or stream free classical albums from the Albums tab.',
                       ey, W, { maxW: W - PAD * 4 });
      if (s.error && s.error.indexOf('Stream') !== 0) {
        ey += GAP;
        ey = centerLines(ctx, s.error, ey, W, { maxW: W - PAD * 4 });
      }
      ey += GAP * 2;
      var btnW = Math.min(200, W - PAD * 2), btnH = uiTouchSize(env, 48);
      drawButton(ctx, env, 'Rescan', Math.floor((W - btnW) / 2), ey, btnW, btnH, 'rescan_btn', { filled: true, size: FONT.body });
    }));
    return;
  }

  var labelY = y;
  y += FONT.label + GAP;
  kids.push(ui.canvas({
    key: 'libLabel', x: 0, y: labelY, w: W, h: y - labelY, origin: 'widget', transition: _UI_CUT,
    deps: [W, labelY, files.length],
    draw: function(ctx) {
      sectionLabel(ctx, env, 'Library', labelY, { right: files.length + (files.length === 1 ? ' file' : ' files') });
    }
  }).enter({ opacity: 1, scale: 1 }));
  kids.push(trackListTree(env, s, y, files, 'scrollY', 'local'));
}

function publicDomainTree(env, s, y, kids) {
  var W = env.w, H = env.h;
  var album = s.album ? albumById(s.album, env) : null;
  var pressed = env.input.pressed || null;  // lint-render-input: allow

  if (!album) {
    var labelY = y;
    y += FONT.label + FONT.small + GAP * 2;
    kids.push(ui.canvas({
      key: 'pdLabel', x: 0, y: labelY, w: W, h: y - labelY, origin: 'widget', zones: true,
      transition: _UI_CUT, deps: [W, H, labelY],
      draw: function(ctx) {
        ctx.setColor(THEME.ink);
        var hintY = sectionLabel(ctx, env, 'Album shelf', labelY, { right: 'Internet Archive' });
        ctx.setFont(FONT.small);
        ctx.fillText('Swipe to browse · Tap here for help', PAD, hintY);
        env.hitZone(PAD, labelY, W - PAD * 2, FONT.label + FONT.small + GAP * 2, 'music_help');
      }
    }).enter({ opacity: 1, scale: 1 }));
    kids.push(carouselTree(env, s, y));
    return;
  }

  // Album header: back-to-albums button + title, and the download button
  // right of the title: Download / Cancel 12/31 / Downloaded.
  var dst = download.albumStatus(env, album);
  var running = dst.job && dst.job.state === 'running';
  var dlLabel = album.downloadable === false ? 'Stream only' : running ? 'Cancel ' + (dst.job.detail || '')
              : dst.downloaded >= dst.total ? 'Downloaded'
              : dst.downloaded > 0 ? 'Download ' + (dst.total - dst.downloaded)
              : 'Download';
  if (running) env.timer(2000);   // repaint as service.jobs advances the count
  var hdrH = uiTouchSize(env, 48);
  var hdrY = y;
  y += FONT.title + FONT.small + GAP * 4 + hdrH;
  if (s.dlNote) y += FONT.small + GAP;
  kids.push(ui.canvas({
    key: 'albumHdr', x: 0, y: hdrY, w: W, h: y - hdrY, origin: 'widget', zones: true, transition: _UI_CUT,
    deps: [W, hdrY, hdrH, album.id, dlLabel, album.license, !!running, s.albumFromDiscover, s.dlNote || null, pressed],
    draw: function(ctx) {
      var ly = layoutY(hdrY);
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.title, 'bold');
      ly.text(ctx, truncateText(ctx, album.title, W - PAD * 2), {x:PAD, gap:GAP});
      ctx.setFont(FONT.small);
      ly.text(ctx, truncateText(ctx, album.composer + ' · ' + album.license, W - PAD * 2), {x:PAD, gap:GAP});
      var cols = layoutX(PAD, W - PAD * 2).cols(3, GAP);
      drawButton(ctx, env, s.albumFromDiscover ? '< Results' : '< Albums', cols[0].x, ly.y, cols[0].w, hdrH, 'albums_btn');
      drawButton(ctx, env, 'Source', cols[1].x, ly.y, cols[1].w, hdrH, 'album_source');
      if (album.downloadable === false || (dst.downloaded >= dst.total && !running)) {
        ctx.setColor(THEME.ink); ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, dlLabel, cols[2].w), cols[2].x, midTextY(ctx, ly.y, hdrH));
      } else {
        drawButton(ctx, env, dlLabel, cols[2].x, ly.y, cols[2].w, hdrH, 'dl_album', {filled:running, size:FONT.small});
      }
      ly.advance(hdrH + GAP);
      if (s.dlNote) {
        ctx.setColor(THEME.ink); ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, s.dlNote, W - PAD * 2), PAD, ly.y);
      }
    }
  }).enter({ opacity: 1, scale: 1 }));

  kids.push(trackListTree(env, s, y, albumTracks(env, album), 'pdScroll', 'pd:' + album.id));
}

// Paged track rows shared by both tabs. `key` names this list; when it is the
// one the player is playing from, the ">" marker lands here.
function trackListTree(env, s, y, items, stateKey, key) {
  var W = env.w, H = env.h;
  var ps = musicStatus(env);
  var activeIdx = (ps && ps.queueKey === key) ? ps.index : -1;
  var rowH = uiTouchSize(env, Math.max(48, FONT.body + GAP * 2));
  return ui.pageList(env, {
    items: items.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: stateKey,
    // A page repaints when the rows (names, lengths, offline dots) or the
    // playing row change.
    version: [key, activeIdx, items.map(function(f) { return f.name + '|' + (f.secs || 0) + (f.local ? '*' : ''); })],
    renderItem: function(i, ix, iy, iw, ctx) {
      var f = items[i];
      var wid = 'track_' + i;
      var pressed = env.input.pressed === wid;  // lint-render-input: allow
      var active = i === activeIdx;

      if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor(THEME.bg); }

      var durW = 0;
      if (f.secs) {
        ctx.setFont(FONT.small);
        var d = formatSec(f.secs);
        durW = ctx.measureText(d).width + GAP;
        ctx.fillText(d, ix + iw - GAP - durW + GAP, iy + Math.floor((rowH - FONT.small) / 2));
      }
      if (f.local) {   // filled dot = playable offline
        ctx.fillCircle(ix + iw - GAP - durW - 6, iy + Math.floor(rowH / 2), 4);
        durW += 16;
      }
      ctx.setFont(FONT.body, active ? 'bold' : undefined);
      var label = (active ? '> ' : '  ') + f.name.replace(/\.(mp3|m4a|ogg|wav|flac|aac)$/i, '');
      var trunc = truncateText(ctx, label, iw - GAP * 2 - durW);
      ctx.fillText(trunc, ix + GAP, iy + Math.floor((rowH - FONT.body) / 2));

      if (pressed) ctx.setColor(THEME.ink);
      ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
      env.hitZone(ix, iy, iw, rowH, wid);
    }
  });
}
