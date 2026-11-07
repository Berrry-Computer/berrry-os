var _images = null;
var _scanning = false;
var _scanStart = 0;    // epoch ms when the current scan began
var _lastScanAt = 0;   // epoch ms of the last completed scan (for freshness check)
var _scanDirs = [VIBE_DATA + '/photos'];

// The scan list used to be Android-only, so the Kindle found nothing at all.
// Kindle userstore is /mnt/us; screenshots land in its root.
function scanDirsFor(env) {
  if (env.camera && env.camera.directory) return [env.camera.directory()];
  if (isKindle(env)) {
    return ['/mnt/us/pictures', '/mnt/us/photos', '/mnt/us/screenshots', '/mnt/us',
            VIBE_DATA + '/photos'];
  }
  return ['/sdcard/DCIM/Camera', '/sdcard/Pictures', '/sdcard/Download', VIBE_DATA + '/photos'];
}

// Cheap mtime probe: a new photo (from the Camera app) bumps the containing
// directory's mtime, so we can re-scan only when something actually changed.
// Gallery is a singleton — env.back() doesn't destroy it (nav policy in lib/_runtime.js),
// so init()/scanImages() runs once per process. Without this, photos captured
// after the first open never show up until a process restart.
function dirsChangedSince(env, t) {
  for (var i = 0; i < _scanDirs.length; i++) {
    var st = env.fs.stat(_scanDirs[i]);
    if (st && st.mtime && st.mtime > t) return true;
  }
  return false;
}

// Synchronous one-pass scan via env.fs.readDirStat. The old version walked a
// deep async JNI File.listFiles callback chain; if any link failed to fire its
// callback on-device, _scanning stuck at true and the gallery hung forever on
// "Scanning for images...". readDirStat returns [{name,size,mtime,isDir}] in a
// single readdir+stat pass — instant, and impossible to leave half-finished.
function scanImages(env) {
  _scanning = true;
  _scanStart = Date.now();
  _images = [];
  _scanDirs = scanDirsFor(env);

  for (var d = 0; d < _scanDirs.length; d++) {
    var dir = _scanDirs[d];
    var entries = env.fs.readDirStat(dir);
    if (!entries) continue;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      if (e.isDir || !isImageFile(e.name)) continue;
      _images.push({ name: e.name, path: dir + '/' + e.name, modified: e.mtime || 0 });
    }
  }

  _images.sort(function(a, b) { return b.modified - a.modified; });
  _lastScanAt = _scanStart;
  _scanning = false;
}

function isImageFile(name) {
  var n = name.toLowerCase();
  return n.indexOf('.jpg') >= 0 || n.indexOf('.jpeg') >= 0 || n.indexOf('.png') >= 0 || n.indexOf('.bmp') >= 0;
}

// ---- date grouping ----------------------------------------------------------

var MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

function startOfDay(t) { var d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }

function dateLabel(ms, now) {
  if (!ms) return 'Unknown';
  var sod = startOfDay(now), day = 86400000;
  if (ms >= sod) return 'Today';
  if (ms >= sod - day) return 'Yesterday';
  var d = new Date(ms);
  var lbl = MON[d.getMonth()] + ' ' + d.getDate();
  if (d.getFullYear() !== new Date(now).getFullYear()) lbl += ', ' + d.getFullYear();
  return lbl;
}

// Lay images (newest-first) into pages of header + thumbnail-rows. A date
// header repeats at the top of any page where its group continues, so a run
// of photos split across a page boundary stays labelled. Returns an array of
// pages; each page is an array of entries: {type:'h',label} | {type:'r',idx:[]}.
function buildPages(geom) {
  // Group consecutive images sharing a date label (list is already sorted).
  var groups = [], curLabel = null, cur = null;
  for (var i = 0; i < _images.length; i++) {
    var lbl = dateLabel(_images[i].modified, geom.now);
    if (lbl !== curLabel) { curLabel = lbl; cur = { label: lbl, idx: [] }; groups.push(cur); }
    cur.idx.push(i);
  }

  // Flatten to a stream of header / row entries.
  var entries = [];
  for (var g = 0; g < groups.length; g++) {
    entries.push({ type: 'h', label: groups[g].label });
    var idx = groups[g].idx;
    for (var r = 0; r < idx.length; r += geom.cols) {
      entries.push({ type: 'r', label: groups[g].label, idx: idx.slice(r, r + geom.cols) });
    }
  }

  // Paginate. Break before an entry that won't fit; a header needs room for
  // at least one row after it (no orphan headers). On a forced break before a
  // row, re-emit its header so the continued group stays titled.
  var pages = [], page = [], used = 0;
  for (var e = 0; e < entries.length; e++) {
    var ent = entries[e];
    var h = ent.type === 'h' ? geom.headerH : geom.rowH;
    var need = ent.type === 'h' ? geom.headerH + geom.rowH : geom.rowH;
    if (used + need > geom.gridH && page.length > 0) {
      pages.push(page); page = []; used = 0;
      if (ent.type === 'r') { page.push({ type: 'h', label: ent.label }); used += geom.headerH; }
    }
    page.push(ent); used += h;
  }
  if (page.length) pages.push(page);
  return pages.length ? pages : [[]];
}

// Draw a photo cropped to fill the cell (center-crop / "cover"), not letterboxed.
// env.image aspect-FITS into its rect, so to COVER we scale the image up to the
// larger of the two ratios and clip to the cell. Falls back to a plain fit if
// dimensions are unavailable.
function drawThumb(ctx, env, path, x, y, w, h) {
  var info = env.imageInfo(path);
  ctx.clip(x, y, w, h);
  if (info && info.width > 0 && info.height > 0) {
    var cover = Math.max(w / info.width, h / info.height);
    var dw = Math.round(info.width * cover), dh = Math.round(info.height * cover);
    env.image(path, x + Math.floor((w - dw) / 2), y + Math.floor((h - dh) / 2), dw, dh, { dither: 'bayer', levels: 8 });
  } else {
    env.image(path, x, y, w, h, { dither: 'bayer', levels: 8 });
  }
  ctx.unclip();
}

// The photo viewer is this app's own parameterized instance
// (app.gallery@full() with {index}); its code lives in _viewer.js.
var viewer = require('./_viewer.js');

function isViewer(env) {
  var p = env.params || {};
  return typeof p.index === 'number' || !!p.path;
}

function rollScan(env) {
  if (!_images) scanImages(env);
  return _images || [];
}

// Where the grid's pages slide (render publishes it with the page count).
function gridLayerKey(p) { return 'gg:' + p; }

module.exports = {
  name: 'app.gallery',
  params: {},

  init(env) {
    if (isViewer(env)) {
      // The tapped index is authoritative on every open: the instance is keyed
      // by its params, so a persisted index would reopen the last swiped-to
      // photo instead of the tapped one.
      var p = env.params || {};
      env.state.index = typeof p.index === 'number' ? p.index : 0;
      viewer.init(env);
      return;
    }
    initState(env, { page: 0 });
    scanImages(env);
  },

  // Input is handled here; render() is draw-only. Thumbnail ids carry their
  // index into the module-level _images list, which this handler can read
  // directly, so no render->onInput handoff is needed for taps.
  onInput(events, env) {
    if (isViewer(env)) {
      return eachInputEvent(env, events, function(env, ev) { return viewer.onInput(env, ev, rollScan); });
    }
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var hit = (env.input || {}).hit;

      if (hit === 'gocam') { env.navigate('app.camera@full()'); return true; }
      if (hit === 'rescan') { scanImages(env); return true; }

      if (hit && hit.indexOf('img_') === 0 && _images) {
        var gi = parseInt(hit.slice(4), 10);
        if (!(gi >= 0 && gi < _images.length)) return false;
        // Publish the full roll so the viewer can swipe through it; pass the
        // tapped position as the start index.
        env.cacheShared('galleryRoll', _images.map(function(im) {
          return { path: im.path, name: im.name };
        }));
        env.navigate('app.gallery@full()', { index: gi });
        return true;
      }

      // VSYNC: the grid page follows the finger, sliding in its prefetched
      // neighbor; INK (null here): the one-refresh swipe / release paging.
      var meta = env.cache('_pageList:page');
      if (meta && meta.y != null) {
        var live = pageSwipeInput(env, { stateKey: 'page', total: meta.totalPages,
                                         y: meta.y, h: meta.h, layerKey: gridLayerKey });
        if (live) return { handled: live.handled, repaint: live.repaint };
      }
      return pageListInput(env, { stateKey: 'page' });
    });
  },

  render(ctx, env) {
    if (isViewer(env)) { viewer.render(ctx, env, rollScan); return; }
    var W = env.w, H = env.h;
    var s = env.state;

    // Re-scan when a photo dir changed since our last scan (e.g. a new
    // capture from the Camera app, or a delete in the viewer). Singletons
    // aren't re-init'd on Back, so render is the only place to notice. Cheap:
    // render only fires on input/nav, and this is a handful of stat() calls.
    if (!_scanning && _images && dirsChangedSince(env, _lastScanAt)) scanImages(env);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Camera / Rescan live in the navbar's action slot now. Ask the capability
    // rather than the platform: offering the action on a device with no camera
    // just bounces off the unsupported fallback screen.
    var caps = env.capabilities || {};
    var actions = [{ label: 'Rescan', id: 'rescan' }];
    if (caps.camera !== false) actions.push({ label: 'Camera', id: 'gocam' });
    var y = drawHeader(ctx, env, 'Gallery', { actions: actions });

    if (_scanning) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Scanning for images...', H / 2, W);
      env.timer(500);
      return;
    }

    if (!_images || _images.length === 0) {
      var where = caps.ios ? 'Files > Berrry > data/photos'
        : isKindle(env) ? '/mnt/us/pictures' : '/sdcard/DCIM or /sdcard/Pictures';
      drawEmptyState(ctx, env, y, {
        title: 'No photos yet',
        body: 'Gallery shows photos taken with the Camera app and any .jpg or .png files copied to the device, grouped by day.',
        action: caps.camera !== false ? { label: 'Take a photo', id: 'gocam' } : null,
        hint: 'Photo folders: ' + where
      });
      return;
    }

    // ---- grid geometry ----
    // No count line — the vertical space goes to the grid. Thumbnails stay
    // square; pagination handles however many rows fit on a page.
    var cols = 3, margin = Math.max(4, Math.round(GAP / 2));
    var cellW = Math.floor((W - PAD * 2 - margin * (cols - 1)) / cols);
    var gridY = y;
    var pagerH = uiCompactPagerHeight(env);
    var gridH = H - gridY - GAP - pagerH;       // reserve bottom pager strip
    // Day headers are round-4 section labels (bold caps, then one GAP).
    ctx.setFont(FONT.label, 'bold');
    var headerH = ctx.measureText('MG').height + GAP * 2;
    var cellH = cellW;
    var rowH = cellH + margin;

    var pages = buildPages({ cols: cols, gridH: gridH, headerH: headerH, rowH: rowH, now: Date.now() });
    var totalPages = pages.length;
    if (s.page >= totalPages) s.page = totalPages - 1;
    if (s.page < 0) s.page = 0;
    // Pages are built from measured geometry, so onInput can only clamp against
    // what render publishes here (with the band a page swipe slides).
    env.cache('_pageList:page', { totalPages: totalPages, y: gridY, h: gridH });

    // ---- render pages ----
    // Each page is an env.layer: its thumbnails (one image decode each) are
    // drawn again only when what it shows changes, else its pixels and hit
    // zones are replayed. On VSYNC the neighbors are drawn ahead, off screen,
    // so a swipe slides cached pixels.
    var band = { x: 0, y: gridY, w: W, h: gridH };
    var pageVersion = function(p) {
      var ents = pages[p] || [], v = [W, gridH, cellW, headerH];
      for (var e = 0; e < ents.length; e++) {
        if (ents[e].type === 'h') v.push(ents[e].label);
        else for (var c = 0; c < ents[e].idx.length; c++) v.push(_images[ents[e].idx[c]].path);
      }
      return v;
    };
    // Calls fn(gi, x, y) for each thumbnail cell on page p.
    var eachCell = function(p, fn) {
      var ents = pages[p] || [], yy = gridY;
      for (var e = 0; e < ents.length; e++) {
        var ent = ents[e];
        if (ent.type === 'h') { fn(-1, ent.label, yy); yy += headerH; continue; }
        for (var c = 0; c < ent.idx.length; c++) fn(ent.idx[c], PAD + c * (cellW + margin), yy);
        yy += rowH;
      }
    };
    var drawPage = function(p) {
      return function() {
        ctx.setColor('#FFFFFF');
        ctx.fillRect(0, gridY, W, gridH);
        ctx.setColor('#000000');
        eachCell(p, function(gi, cx, cy) {
          if (gi < 0) { sectionLabel(ctx, env, cx, cy + GAP / 2); return; }
          // Photo cropped to fill the cell; no resting border (the gap
          // separates them).
          drawThumb(ctx, env, _images[gi].path, cx, cy, cellW, cellH);
          env.hitZone(cx, cy, cellW, cellH, 'img_' + gi);
        });
      };
    };
    if (env.layer) {
      env.layer(gridLayerKey(s.page), band, pageVersion(s.page), drawPage(s.page));
      if (layersAnimate(env)) {
        for (var nb = s.page - 1; nb <= s.page + 1; nb += 2) {
          if (nb >= 0 && nb < totalPages)
            env.layer(gridLayerKey(nb), band, pageVersion(nb), drawPage(nb), { prefetch: true });
        }
      }
    } else {
      drawPage(s.page)();
    }

    // Press shows a thin inset frame for feedback, over the kept page.
    var pressed = env.input.pressed;
    if (pressed && pressed.indexOf('img_') === 0) {
      eachCell(s.page, function(gi, cx, cy) {
        if (gi < 0 || pressed !== 'img_' + gi) return;
        ctx.setColor('#000000');
        ctx.setLineWidth(uiLine(env, 3));
        ctx.strokeRect(cx + 1, cy + 1, cellW - 2, cellH - 2);
        ctx.setLineWidth(1);
      });
    }

    drawPageIndicator(ctx, env, s.page, totalPages, PAD, H - GAP - pagerH, W - PAD * 2, pagerH);
  },

  destroy(env) {
    env.cancelTimers();
    if (isViewer(env)) viewer.destroy(env);
  }
};
