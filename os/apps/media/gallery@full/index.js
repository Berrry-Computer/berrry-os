var chrome = require('./_chrome.js');

var _images = null;
var _byId = {};        // photo id -> index in _images (thumbnail taps carry ids)
var _scanning = false;
var _scanStart = 0;    // epoch ms when the current scan began
var _lastScanAt = 0;   // epoch ms of the last completed scan (for freshness check)
var _scanDirs = [VIBE_DATA + '/photos'];

// The scan list used to be Android-only, so the Kindle found nothing at all.
// Kindle userstore is /mnt/us; screenshots land in its root.
function scanDirsFor(env) {
  // iOS keeps photos in one sandboxed directory; an Android host's camera
  // writes DCIM/Camera, already first in the list below.
  if (env.camera && env.camera.directory && env.capabilities) return [env.camera.directory()];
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
      var path = dir + '/' + e.name;
      _images.push({ id: chrome.idFor(path), name: e.name, path: path, modified: e.mtime || 0 });
    }
  }

  _images.sort(function(a, b) { return b.modified - a.modified; });
  _byId = {};
  for (var k = 0; k < _images.length; k++) _byId[_images[k].id] = k;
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
// dimensions are unavailable. Runs inside a thumbnail's texture (0,0 = cell).
function drawThumb(ctx, env, path, x, y, w, h) {
  var info = env.imageInfo(path);
  ctx.clip(x, y, w, h);
  if (info && info.width > 0 && info.height > 0) {
    var cover = Math.max(w / info.width, h / info.height);
    var dw = Math.round(info.width * cover), dh = Math.round(info.height * cover);
    env.image(path, x + Math.floor((w - dw) / 2), y + Math.floor((h - dh) / 2), dw, dh, (!layersAnimate(env) ? { dither: 'bayer', levels: 8 } : undefined));
  } else {
    env.image(path, x, y, w, h, (!layersAnimate(env) ? { dither: 'bayer', levels: 8 } : undefined));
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

// ---- grid model --------------------------------------------------------------
//
// One pass, shared by layout() (which turns it into nodes) and render()
// (which paints the base: empty state, pager). No ctx needed: the day label
// is FONT.label tall (measureText reports the font size as the line height).

var _grid = null;      // the model layout() built this frame, for render()

function gridModel(env) {
  var W = env.w, H = env.h, s = env.state;

  // Re-scan when a photo dir changed since our last scan (e.g. a new
  // capture from the Camera app, or a delete in the viewer). Singletons
  // aren't re-init'd on Back, so a frame is the only place to notice. Cheap:
  // frames only fire on input/nav, and this is a handful of stat() calls.
  if (!_scanning && _images && dirsChangedSince(env, _lastScanAt)) scanImages(env);

  // Camera / Rescan live in the navbar's action slot. Ask the capability
  // rather than the platform: offering the action on a device with no camera
  // just bounces off the unsupported fallback screen.
  var caps = env.capabilities || {};
  var actions = [{ label: 'Rescan', id: 'rescan' }];
  if (caps.camera !== false) actions.push({ label: 'Camera', id: 'gocam' });
  var G = { W: W, H: H, caps: caps, actions: actions, top: chrome.headerTop(env),
            pages: null, page: 0 };
  if (_scanning || !_images || _images.length === 0) return G;

  // No count line -- the vertical space goes to the grid. Thumbnails stay
  // square; pagination handles however many rows fit on a page.
  var cols = 3, margin = Math.max(4, Math.round(GAP / 2));
  G.cellW = G.cellH = Math.floor((W - PAD * 2 - margin * (cols - 1)) / cols);
  G.margin = margin;
  G.gridY = G.top;
  G.pagerH = uiCompactPagerHeight(env);
  G.gridH = H - G.gridY - GAP - G.pagerH;       // reserve bottom pager strip
  G.headerH = FONT.label + GAP * 2;             // round-4 day label + one GAP each side
  G.rowH = G.cellH + margin;
  G.pages = buildPages({ cols: cols, gridH: G.gridH, headerH: G.headerH, rowH: G.rowH, now: Date.now() });
  if (s.page >= G.pages.length) s.page = G.pages.length - 1;
  if (s.page < 0) s.page = 0;
  G.page = s.page;
  // Pages are built from geometry, so onInput can only clamp against what
  // the frame publishes here (with the band a page swipe slides).
  env.cache('_pageList:page', { totalPages: G.pages.length, y: G.gridY, h: G.gridH });
  return G;
}

// ---- grid tree (declarative tier) --------------------------------------------
//
// Every thumbnail is a canvas node keyed by its PHOTO ID, never its index:
// a rescan that inserts a new photo at the top shifts every index, but the
// keys stay put, so the engine moves the existing textures to their new cells
// instead of repainting them. deps = what the texture shows (path, mtime,
// size): a thumbnail decodes its JPEG once, not once per frame.

function dayDraw(env, label) {
  return function(c, e, it) {
    c.clear('#FFFFFF');
    sectionLabel(c, env, label, Math.floor(GAP / 2), { x: 0, w: it.w });
  };
}

function thumbDraw(env, path) {
  return function(c, e, it) { drawThumb(c, env, path, 0, 0, it.w, it.h); };
}

function gridTree(env, G) {
  var U = env.ui || ui;
  var kids = chrome.header(env, 'Gallery', G.actions);
  if (G.pages) {
    var ents = G.pages[G.page] || [], yy = G.gridY, pressedAt = null;
    for (var e = 0; e < ents.length; e++) {
      var ent = ents[e];
      if (ent.type === 'h') {
        kids.push(U.canvas({
          key: 'day:' + ent.label, x: PAD, y: yy, w: G.W - PAD * 2, h: G.headerH,
          deps: [ent.label, G.W, G.headerH], draw: dayDraw(env, ent.label)
        }).transition(U.FADE));
        yy += G.headerH;
        continue;
      }
      for (var c = 0; c < ent.idx.length; c++) {
        var im = _images[ent.idx[c]], cx = PAD + c * (G.cellW + G.margin);
        kids.push(U.canvas({
          key: 'photo:' + im.id, x: cx, y: yy, w: G.cellW, h: G.cellH,
          deps: [im.path, im.modified, G.cellW, G.cellH], draw: thumbDraw(env, im.path)
        }).on({ tap: 'img:' + im.id }).transition(U.FADE));
        if (pressing(env, cx, yy, G.cellW, G.cellH)) pressedAt = { x: cx, y: yy };
      }
      yy += G.rowH;
    }
    // Press feedback: ONE ring card that sits on whichever cell the finger
    // is on. Its texture is drawn once per cell size; a press moves it, it
    // never repaints a thumbnail.
    if (pressedAt) {
      var lw = uiLine(env, 3);
      kids.push(U.canvas({
        key: 'press', x: pressedAt.x, y: pressedAt.y, w: G.cellW, h: G.cellH, z: 5,
        deps: [G.cellW, G.cellH, lw],
        draw: function(c, e, it) {
          c.setColor('#000000');
          c.setLineWidth(lw);
          c.strokeRect(1, 1, it.w - 2, it.h - 2);
          c.setLineWidth(1);
        }
      }).transition({ duration: 0 }).enter({ opacity: 1, scale: 1 })
        .exit({ opacity: 0, scale: 1 }));
    }
  }
  return U.zstack({ key: 'g', x: 0, y: 0, w: G.W, h: G.H }, kids);
}

// ---- grid base (imperative tier) ---------------------------------------------
// What is not a node: the scanning / empty states (drawEmptyState) and the
// pager dots (drawPageIndicator owns the _page_prev/_page_next zones that
// pageListInput reads).

function gridRender(ctx, env, G, painted) {
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  if (!painted) chrome.paintTree(ctx, env, gridTree(env, G));
  var y = G.top, caps = G.caps;

  if (_scanning) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Scanning for images...', G.H / 2, G.W);
    env.timer(500);
    return;
  }
  if (!G.pages) {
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
  drawPageIndicator(ctx, env, G.page, G.pages.length, PAD, G.H - GAP - G.pagerH,
                    G.W - PAD * 2, G.pagerH);
}

// layout() ran this frame (and its tree went to the reconciler)? An engine
// without layout() support calls render() alone: render then builds the
// model and paints the tree itself.
var _laidOut = false;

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

  // Input is handled here; layout() and render() only describe and draw.
  // Thumbnail taps carry the photo id; _byId maps it back to the roll.
  onInput(events, env) {
    if (isViewer(env)) {
      return eachInputEvent(env, events, function(env, ev) { return viewer.onInput(env, ev, rollScan); });
    }
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var hit = (env.input || {}).hit;

      if (hit === 'gocam') { env.navigate('app.camera@full()'); return true; }
      if (hit === 'rescan') { scanImages(env); return true; }

      if (hit && hit.indexOf('img:') === 0 && _images) {
        var gi = _byId[hit.slice(4)];
        if (!(gi >= 0 && gi < _images.length)) return false;
        // Publish the full roll so the viewer can swipe through it; pass the
        // tapped position as the start index.
        env.cacheShared('galleryRoll', _images.map(function(im) {
          return { path: im.path, name: im.name };
        }));
        env.navigate('app.gallery@full()', { index: gi });
        return true;
      }

      // VSYNC: the grid page follows the finger (the thumbnail cards ride
      // the incoming page); INK (null here): the one-refresh swipe / release
      // paging.
      var meta = env.cache('_pageList:page');
      if (meta && meta.y != null) {
        var live = pageSwipeInput(env, { stateKey: 'page', total: meta.totalPages,
                                         y: meta.y, h: meta.h });
        if (live) return { handled: live.handled, repaint: live.repaint };
      }
      return pageListInput(env, { stateKey: 'page' });
    });
  },

  // Declarative tier: the chrome and the thumbnails as a keyed node tree.
  layout(env) {
    if (isViewer(env)) {
      _laidOut = true;
      return viewer.layout(env, rollScan);
    }
    _grid = gridModel(env);
    _laidOut = true;
    return chrome.useTree(env) ? gridTree(env, _grid) : null;
  },

  render(ctx, env) {
    var laid = _laidOut;
    _laidOut = false;
    if (isViewer(env)) { viewer.render(ctx, env, rollScan, laid); return; }
    var G = laid && _grid ? _grid : gridModel(env);
    gridRender(ctx, env, G, laid && chrome.useTree(env));
  },

  destroy(env) {
    env.cancelTimers();
    uiDropScope(env);
    if (isViewer(env)) viewer.destroy(env);
  }
};
