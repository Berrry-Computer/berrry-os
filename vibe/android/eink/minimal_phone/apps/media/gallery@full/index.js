var _images = null;
var _scanning = false;
var _scanDirs = ['/sdcard/DCIM/Camera', '/sdcard/Pictures', '/sdcard/Download', '/sdcard/vibe/data/photos'];

function scanImages(env) {
  if (_scanning) return;
  _scanning = true;
  _images = [];
  var pending = _scanDirs.length;

  for (var d = 0; d < _scanDirs.length; d++) {
    (function(dir) {
      env.jni.callStatic('java/io/File', '<init>', 'new:(Ljava/lang/String;)V', [dir], function(err, dirHandle) {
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
}

function isImageFile(name) {
  var n = name.toLowerCase();
  return n.indexOf('.jpg') >= 0 || n.indexOf('.jpeg') >= 0 || n.indexOf('.png') >= 0 || n.indexOf('.bmp') >= 0;
}

module.exports = {
  name: 'app.gallery',
  params: {},

  init(env) {
    initState(env, {
      mode: 'grid',
      viewIndex: -1,
      page: 0,
      scrollY: 0
    });
    scanImages(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (s.mode === 'view') {
      renderFullView(ctx, env, s, W, H);
      return;
    }

    if (handleBack(env)) return;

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

    // Grid layout
    var cols = 3;
    var margin = 4;
    var cellW = Math.floor((W - PAD * 2 - margin * (cols - 1)) / cols);
    var cellH = cellW;
    var gridY = y;
    var gridH = H - gridY - PAD;
    var rowsVisible = Math.floor(gridH / (cellH + margin));

    // Count label
    ctx.setFont(FONT.small);
    ctx.fillText(_images.length + ' images', PAD, y);
    y += FONT.small + GAP;
    gridY = y;

    // Page navigation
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

    var start = s.page * perPage;
    var end = Math.min(start + perPage, _images.length);

    for (var i = start; i < end; i++) {
      var pi = i - start;
      var col = pi % cols;
      var row = Math.floor(pi / cols);
      var cx = PAD + col * (cellW + margin);
      var cy = gridY + row * (cellH + margin);

      var hitId = 'img_' + i;
      var pressed = env.input.pressed === hitId;

      // Draw thumbnail placeholder rect
      ctx.strokeRect(cx, cy, cellW, cellH);
      if (pressed) ctx.strokeRect(cx + 1, cy + 1, cellW - 2, cellH - 2);

      // Render image thumbnail
      env.image(_images[i].path, cx + 1, cy + 1, cellW - 2, cellH - 2);

      env.hitZone(cx, cy, cellW, cellH, hitId);
      if (env.input.hit === hitId) {
        s.mode = 'view';
        s.viewIndex = i;
      }
    }

    // Page indicator
    if (totalPages > 1) {
      var indY = H - 30;
      ctx.setFont(FONT.small);
      centerText(ctx, (s.page + 1) + ' / ' + totalPages, indY, W);
    }
  },

  destroy(env) { env.cancelTimers(); }
};

function renderFullView(ctx, env, s, W, H) {
  if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
    s.mode = 'grid';
    return;
  }

  // Navigate between images
  if (env.input.key === 'ArrowRight' || env.input.hit === 'next') {
    s.viewIndex = Math.min(s.viewIndex + 1, (_images ? _images.length - 1 : 0));
  }
  if (env.input.key === 'ArrowLeft' || env.input.hit === 'prev') {
    s.viewIndex = Math.max(s.viewIndex - 1, 0);
  }

  if (!_images || s.viewIndex < 0 || s.viewIndex >= _images.length) {
    s.mode = 'grid'; return;
  }

  var img = _images[s.viewIndex];
  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');

  // Back button
  ctx.setFont(FONT.back);
  var bp = pressing(env, 0, 0, 120, 48);
  if (bp) { ctx.fillRect(0, 0, 120, 48); ctx.setColor('#FFFFFF'); }
  drawIcon(ctx, 'back', PAD, PAD - 2, 16, 20);
  ctx.fillText('Back', PAD + 18, PAD);
  if (bp) ctx.setColor('#000000');
  env.hitZone(0, 0, 120, 48, 'back_btn');

  // Counter
  ctx.setFont(FONT.small);
  rightText(ctx, (s.viewIndex + 1) + '/' + _images.length, PAD, W);

  // Image - full width
  var imgY = 52;
  var imgH = H - 52 - 60;
  env.image(img.path, 0, imgY, W, imgH);

  // Filename at bottom
  var infoY = H - 50;
  ctx.setFont(FONT.small);
  centerText(ctx, truncateText(ctx, img.name, W - PAD * 2), infoY, W);

  // Imageinfo
  var info = env.imageInfo(img.path);
  if (info) {
    centerText(ctx, info.width + ' x ' + info.height, infoY + FONT.small + 4, W);
  }

  // Prev/next hit zones
  env.hitZone(0, imgY, W / 2, imgH, 'prev');
  env.hitZone(W / 2, imgY, W / 2, imgH, 'next');
}
