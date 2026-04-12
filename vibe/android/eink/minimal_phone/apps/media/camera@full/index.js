var _capturing = false;
var _lastCapture = null;
var _captureError = null;

function capturePhoto(env, callback) {
  if (_capturing) return;
  _capturing = true;
  _captureError = null;

  var timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  var filename = 'IMG_' + timestamp + '.jpg';
  var dir = '/sdcard/DCIM/Camera';
  var path = dir + '/' + filename;

  // Ensure directory exists
  env.jni.callStatic('java/io/File', '<init>', 'new:(Ljava/lang/String;)V', [dir], function(err, dirHandle) {
    if (!err && dirHandle) {
      env.jni.call(dirHandle, 'mkdirs', '()Z', [], function() { env.jni.release(dirHandle); });
    }
  });

  // Use Intent to launch camera (simplest approach — works without Camera2 API complexity)
  env.jni.callStatic('android/net/Uri', 'parse', '(Ljava/lang/String;)Landroid/net/Uri;',
    ['file://' + path], function(err, uri) {
      if (err || !uri) {
        _capturing = false;
        _captureError = 'Failed to create URI';
        callback(null);
        return;
      }

      env.jni.newObject('android/content/Intent', '(Ljava/lang/String;)V',
        ['android.media.action.IMAGE_CAPTURE'], function(err2, intent) {
          if (err2 || !intent) {
            _capturing = false;
            _captureError = 'Failed to create intent';
            env.jni.release(uri);
            callback(null);
            return;
          }

          env.jni.call(intent, 'putExtra',
            '(Ljava/lang/String;Landroid/os/Parcelable;)Landroid/content/Intent;',
            ['output', uri], function(err3) {
              var activity = env.jni.getActivity();
              env.jni.call(activity, 'startActivity',
                '(Landroid/content/Intent;)V', [intent], function(err4) {
                  env.jni.release(uri);
                  env.jni.release(intent);
                  _capturing = false;
                  if (err4) {
                    _captureError = 'Camera launch failed';
                    callback(null);
                  } else {
                    _lastCapture = path;
                    callback(path);
                  }
                });
            });
        });
    });
}

module.exports = {
  name: 'app.camera',
  params: {},

  init(env) {
    initState(env, {
      photos: [],
      scrollY: 0
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'CAMERA');
    y += GAP * 2;

    // Preview area — show last capture if available
    var previewH = 300;
    ctx.strokeRect(PAD, y, W - PAD * 2, previewH);

    if (_lastCapture && env.fileExists(_lastCapture)) {
      env.image(_lastCapture, PAD + 1, y + 1, W - PAD * 2 - 2, previewH - 2);
    } else {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No preview', y + previewH / 2 - 10, W);
      ctx.setFont(FONT.small);
      centerText(ctx, '(opens system camera to capture)', y + previewH / 2 + 15, W);
    }
    y += previewH + GAP * 2;

    // Capture button
    var btnW = 200;
    drawButton(ctx, env, _capturing ? 'Opening camera...' : 'TAKE PHOTO', Math.floor((W - btnW) / 2), y, btnW, 56, 'capture', { filled: true });
    if (env.input.hit === 'capture' || env.input.key === ' ') {
      capturePhoto(env, function(path) {
        if (path) {
          s.photos.unshift({ path: path, date: Date.now() });
          if (s.photos.length > 50) s.photos = s.photos.slice(0, 50);
        }
      });
    }
    y += 56 + GAP;

    if (_captureError) {
      ctx.setFont(FONT.small);
      centerText(ctx, _captureError, y, W);
      y += FONT.small + GAP;
    }

    // Gallery button
    drawButton(ctx, env, 'Open Gallery', Math.floor((W - btnW) / 2), y, btnW, 48, 'gallery');
    if (env.input.hit === 'gallery') {
      env.navigate('app.gallery@full()');
    }
    y += 48 + GAP * 2;

    // Recent captures
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;
    ctx.setFont(FONT.label);
    ctx.fillText('RECENT (' + s.photos.length + ')', PAD, y);
    y += FONT.label + GAP;

    if (s.photos.length === 0) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'No photos taken yet', y + 20, W);
      return;
    }

    // Grid of recent captures
    var cols = 3;
    var margin = 4;
    var cellW = Math.floor((W - PAD * 2 - margin * (cols - 1)) / cols);
    var cellH = cellW;

    ctx.clip(0, y, W, H - y);
    for (var i = 0; i < Math.min(s.photos.length, cols * 3) ; i++) {
      var col = i % cols;
      var row = Math.floor(i / cols);
      var cx = PAD + col * (cellW + margin);
      var cy = y + row * (cellH + margin);

      ctx.strokeRect(cx, cy, cellW, cellH);
      if (env.fileExists(s.photos[i].path)) {
        env.image(s.photos[i].path, cx + 1, cy + 1, cellW - 2, cellH - 2);
      }
    }
    ctx.unclip();

    if (_capturing) env.timer(500);
  },

  destroy(env) { env.cancelTimers(); }
};
