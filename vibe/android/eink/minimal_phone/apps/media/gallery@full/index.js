var _images = null;
var _scanning = false;
var _scanStart = 0;    // epoch ms when the current scan began
var _lastScanAt = 0;   // epoch ms of the last completed scan (for freshness check)
var _scanDirs = ['/sdcard/DCIM/Camera', '/sdcard/Pictures', '/sdcard/Download', VIBE_DATA + '/photos'];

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

function scanImages(env) {
  if (_scanning) return;
  _scanning = true;
  _scanStart = Date.now();
  _images = [];
  var pending = _scanDirs.length;

  for (var d = 0; d < _scanDirs.length; d++) {
    (function(dir) {
      env.jni.newObject('java/io/File', '(Ljava/lang/String;)V', [dir], function(err, dirHandle) {
        if (err || !dirHandle) { if (--pending === 0) { _scanning = false; sortImages(); } return; }
        env.jni.call(dirHandle, 'listFiles', '()[Ljava/io/File;', [], function(err2, arr) {
          env.jni.release(dirHandle);
          if (err2 || !arr) { if (--pending === 0) { _scanning = false; sortImages(); } return; }
          env.jni.getArrayLength(arr, function(err3, len) {
            if (err3 || !len) { env.jni.release(arr); if (--pending === 0) { _scanning = false; sortImages(); } return; }
            var filePending = len;
            for (var i = 0; i < len; i++) {
              (function(idx) {
                env.jni.getArrayElement(arr, idx, function(err4, fh) {
                  if (!fh) { if (--filePending === 0) { env.jni.release(arr); if (--pending === 0) { _scanning = false; sortImages(); } } return; }
                  env.jni.call(fh, 'getName', '()Ljava/lang/String;', [], function(e1, name) {
                    env.jni.call(fh, 'getAbsolutePath', '()Ljava/lang/String;', [], function(e2, path) {
                      env.jni.call(fh, 'lastModified', '()J', [], function(e3, modified) {
                        if (name && isImageFile(name)) {
                          _images.push({ name: name, path: path, modified: modified || 0 });
                        }
                        env.jni.release(fh);
                        if (--filePending === 0) { env.jni.release(arr); if (--pending === 0) { _scanning = false; sortImages(); } }
                      });
                    });
                  });
                });
              })(i);
            }
            if (len === 0) { env.jni.release(arr); if (--pending === 0) { _scanning = false; sortImages(); } }
          });
        });
      });
    })(_scanDirs[d]);
  }
}

function sortImages() {
  if (_images) _images.sort(function(a, b) { return b.modified - a.modified; });
  _lastScanAt = _scanStart;
}

function isImageFile(name) {
  var n = name.toLowerCase();
  return n.indexOf('.jpg') >= 0 || n.indexOf('.jpeg') >= 0 || n.indexOf('.png') >= 0 || n.indexOf('.bmp') >= 0;
}

module.exports = {
  name: 'app.gallery',
  params: {},

  init(env) {
    initState(env, { page: 0 });
    scanImages(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    // Re-scan when a photo dir changed since our last scan (e.g. a new
    // capture from the Camera app). Singletons aren't re-init'd on Back, so
    // render is the only place to notice. Cheap: render only fires on input/nav
    // for the gallery, and this is a handful of stat() calls.
    if (!_scanning && _images && dirsChangedSince(env, _lastScanAt)) scanImages(env);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'GALLERY');
    y += GAP;

    if (_scanning) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Scanning for images...', H / 2, W);
      env.timer(500);
      return;
    }

    if (!_images || _images.length === 0) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No images found', H / 2 - 20, W);
      ctx.setFont(FONT.small);
      centerText(ctx, 'Place .jpg/.png files in', H / 2 + 10, W);
      centerText(ctx, '/sdcard/Pictures/ or /sdcard/DCIM/', H / 2 + 30, W);

      drawButton(ctx, env, 'Rescan', Math.floor(W / 2 - 60), H / 2 + 60, 120, 48, 'rescan');
      if (env.input.hit === 'rescan') scanImages(env);
      return;
    }

    var cols = 3;
    var margin = 4;
    var cellW = Math.floor((W - PAD * 2 - margin * (cols - 1)) / cols);
    var cellH = cellW;
    var gridY = y;
    var gridH = H - gridY - GAP - 48;  // reserve bottom pager strip
    var rowsVisible = Math.floor(gridH / (cellH + margin));

    ctx.setFont(FONT.small);
    ctx.fillText(_images.length + ' images', PAD, y);
    var rsW = 90, rsH = FONT.small + 14;
    drawButton(ctx, env, 'Rescan', W - PAD - rsW, y - 8, rsW, rsH, 'rescan');
    if (env.input.hit === 'rescan') { scanImages(env); return; }
    y += FONT.small + GAP;
    gridY = y;

    var perPage = rowsVisible * cols;
    var totalPages = Math.ceil(_images.length / perPage);
    if (s.page >= totalPages) s.page = totalPages - 1;
    if (s.page < 0) s.page = 0;

    var sw = env.input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left') s.page = Math.min(s.page + 1, totalPages - 1);
      if (sw.dir === 'right') s.page = Math.max(s.page - 1, 0);
    }
    if (env.input.key === 'ArrowRight') s.page = Math.min(s.page + 1, totalPages - 1);
    if (env.input.key === 'ArrowLeft') s.page = Math.max(s.page - 1, 0);
    if (env.input.hit === '_page_next') s.page = Math.min(s.page + 1, totalPages - 1);
    if (env.input.hit === '_page_prev') s.page = Math.max(s.page - 1, 0);

    var start = s.page * perPage;
    var end = Math.min(start + perPage, _images.length);

    ctx.setLineWidth(RULE);
    for (var i = start; i < end; i++) {
      var pi = i - start;
      var col = pi % cols;
      var row = Math.floor(pi / cols);
      var cx = PAD + col * (cellW + margin);
      var cy = gridY + row * (cellH + margin);

      var hitId = 'img_' + i;
      var pressed = env.input.pressed === hitId;

      ctx.strokeRect(cx, cy, cellW, cellH);
      if (pressed) ctx.strokeRect(cx + 1, cy + 1, cellW - 2, cellH - 2);

      env.image(_images[i].path, cx + 1, cy + 1, cellW - 2, cellH - 2);

      env.hitZone(cx, cy, cellW, cellH, hitId);
    }

    for (var i = start; i < end; i++) {
      if (env.input.hit === 'img_' + i) {
        env.navigate('view.gallery.image@full()', { path: _images[i].path, name: _images[i].name });
        break;
      }
    }

    drawPageIndicator(ctx, env, s.page, totalPages, PAD, H - GAP - 48, W - PAD * 2, 48);
  },

  destroy(env) { env.cancelTimers(); }
};
