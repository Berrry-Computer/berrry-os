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
// Gallery is a singleton — env.back() doesn't destroy it (see jsc_bridge.c),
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

module.exports = {
  name: 'app.gallery',
  params: {},

  init(env) {
    initState(env, { page: 0 });
    scanImages(env);
  },

  // Input is handled here; render() is draw-only. Thumbnail ids carry their
  // index into the module-level _images list, which this handler can read
  // directly, so no render->onInput handoff is needed for taps.
  onInput(events, env) {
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
        env.navigate('view.gallery.image@full()', { index: gi });
        return true;
      }

      return pageListInput(env, { stateKey: 'page' });
    });
  },

  render(ctx, env) {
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
    y += GAP;

    if (_scanning) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Scanning for images...', H / 2, W);
      env.timer(500);
      return;
    }

    if (!_images || _images.length === 0) {
      var where = isKindle(env) ? '/mnt/us/pictures' : '/sdcard/DCIM or /sdcard/Pictures';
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
    ctx.setFont(FONT.body);
    var headerH = ctx.measureText('Mg').height + GAP * 2;
    var cellH = cellW;
    var rowH = cellH + margin;

    var pages = buildPages({ cols: cols, gridH: gridH, headerH: headerH, rowH: rowH, now: Date.now() });
    var totalPages = pages.length;
    if (s.page >= totalPages) s.page = totalPages - 1;
    if (s.page < 0) s.page = 0;
    // Pages are built from measured geometry, so onInput can only clamp against
    // what render publishes here.
    env.cache('_pageList:page', { totalPages: totalPages });

    // ---- render current page ----
    var entries = pages[s.page] || [];
    var yy = gridY;
    for (var e = 0; e < entries.length; e++) {
      var ent = entries[e];
      if (ent.type === 'h') {
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        ctx.fillText(ent.label, PAD, yy);
        var lblM = ctx.measureText(ent.label);
        ctx.fillRect(PAD + lblM.width + GAP, yy + Math.floor(lblM.height / 2),
                     W - PAD * 2 - lblM.width - GAP, uiControlStroke(env));
        yy += headerH;
        continue;
      }
      for (var c = 0; c < ent.idx.length; c++) {
        var gi = ent.idx[c];
        var cx = PAD + c * (cellW + margin);
        var hitId = 'img_' + gi;
        // Photo cropped to fill the cell; no resting border (the gap separates
        // them). Press shows a thin inset frame for feedback.
        drawThumb(ctx, env, _images[gi].path, cx, yy, cellW, cellH);
        if (env.input.pressed === hitId) {
          ctx.setColor('#000000');
          ctx.setLineWidth(RULE);
          ctx.strokeRect(cx + 1, yy + 1, cellW - 2, cellH - 2);
        }
        env.hitZone(cx, yy, cellW, cellH, hitId);
      }
      yy += rowH;
    }

    drawPageIndicator(ctx, env, s.page, totalPages, PAD, H - GAP - pagerH, W - PAD * 2, pagerH);
  },

  destroy(env) { env.cancelTimers(); }
};
