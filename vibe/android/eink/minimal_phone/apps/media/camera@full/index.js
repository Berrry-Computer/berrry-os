// app.camera — launches the system camera, displays the photo roll.
//
// Why not in-app capture? Camera2 over JSC/JNI is a multi-week endeavour and
// requires a SurfaceTexture pipeline we don't have. STILL_IMAGE_CAMERA hands
// off to the stock camera (full zoom/flash/HDR UI), which writes to
// /sdcard/DCIM/Camera; we scan that directory and render the gallery.

var CAMERA_DIR = '/sdcard/DCIM/Camera';

var _photos = [];
var _scanError = null;
var _lastScan = 0;
var _justLaunched = 0; // epoch ms; while non-zero, poll the directory for new files

function isImage(name) {
  var n = name.toLowerCase();
  return n.indexOf('.jpg') > 0 || n.indexOf('.jpeg') > 0 ||
         n.indexOf('.png') > 0 || n.indexOf('.bmp') > 0;
}

function scanPhotos(env) {
  var entries = env.fs.readDirStat(CAMERA_DIR);
  if (!entries) {
    _scanError = 'DCIM/Camera not found';
    _photos = [];
    _lastScan = Date.now();
    return;
  }
  var out = [];
  for (var i = 0; i < entries.length; i++) {
    var e = entries[i];
    if (e.isDir || !isImage(e.name)) continue;
    out.push({ name: e.name, path: CAMERA_DIR + '/' + e.name, mtime: e.mtime || 0 });
  }
  out.sort(function(a, b) { return b.mtime - a.mtime; });
  _photos = out;
  _scanError = null;
  _lastScan = Date.now();
}

function launchCamera(env) {
  var activity = env.jni.getActivity();
  env.jni.findClass('android/content/Intent', function(err, intentCls) {
    if (err) { env.log('camera: findClass Intent failed'); return; }
    env.jni.newObject(intentCls, '(Ljava/lang/String;)V',
      ['android.media.action.STILL_IMAGE_CAMERA'], function(err2, intent) {
        env.jni.release(intentCls);
        if (err2) { env.log('camera: new Intent failed'); return; }
        // FLAG_ACTIVITY_NEW_TASK = 0x10000000 — required when starting from
        // contexts that may not be an Activity stack root.
        env.jni.call(intent, 'addFlags', '(I)Landroid/content/Intent;',
          [0x10000000], function() {
            env.jni.call(activity, 'startActivity',
              '(Landroid/content/Intent;)V', [intent], function(err3) {
                env.jni.release(intent);
                if (err3) env.log('camera: startActivity failed: ' + err3);
                else _justLaunched = Date.now();
              });
          });
      });
  });
}

module.exports = {
  name: 'app.camera',
  params: {},

  init(env) {
    initState(env, {});
    scanPhotos(env);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;

    if (handleBack(env)) return;

    // Rescan opportunistically: cheap (readDirStat is one readdir + a stat per
    // file) and we want new captures to show up the moment the user returns.
    var now = Date.now();
    var sinceLaunch = _justLaunched ? (now - _justLaunched) : 1e9;
    var poll = sinceLaunch < 15000;  // poll for 15s after the system camera opens
    if (now - _lastScan > (poll ? 500 : 2000)) scanPhotos(env);
    if (poll) env.timer(500); else env.cancelTimers();

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'CAMERA');
    y += GAP;

    // Preview — most recent photo, full-width.
    var previewH = 320;
    ctx.strokeRect(PAD, y, W - PAD * 2, previewH);
    if (_photos.length > 0) {
      env.image(_photos[0].path, PAD + 1, y + 1, W - PAD * 2 - 2, previewH - 2);
    } else {
      ctx.setFont(FONT.body);
      centerText(ctx, _scanError || 'No photos yet', y + previewH / 2 - 12, W);
      ctx.setFont(FONT.small);
      centerText(ctx, 'Tap OPEN CAMERA to take one', y + previewH / 2 + 14, W);
    }
    y += previewH + GAP * 2;

    // Capture button — hands off to the stock camera.
    var btnW = 220, btnH = 56;
    var shootLabel = (poll && _photos.length === 0) ? 'Waiting for photo...' : 'OPEN CAMERA';
    drawButton(ctx, env, shootLabel, Math.floor((W - btnW) / 2), y, btnW, btnH, 'shoot', { filled: true });
    if (env.input.hit === 'shoot' || env.input.key === ' ' || env.input.key === 'Enter') {
      launchCamera(env);
    }
    y += btnH + GAP;

    drawButton(ctx, env, 'Open Gallery', Math.floor((W - btnW) / 2), y, btnW, 44, 'gallery');
    if (env.input.hit === 'gallery') env.navigate('app.gallery@full()');
    y += 44 + GAP * 2;

    // Recent strip.
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;
    ctx.setFont(FONT.label);
    ctx.fillText('RECENT (' + _photos.length + ')', PAD, y);
    y += FONT.label + GAP;

    if (_photos.length === 0) return;

    var cols = 4;
    var margin = 4;
    var cellW = Math.floor((W - PAD * 2 - margin * (cols - 1)) / cols);
    var cellH = cellW;
    var rows = Math.max(0, Math.floor((H - y - PAD) / (cellH + margin)));
    var count = Math.min(_photos.length, cols * rows);

    ctx.clip(0, y, W, H - y);
    for (var i = 0; i < count; i++) {
      var col = i % cols;
      var row = Math.floor(i / cols);
      var cx = PAD + col * (cellW + margin);
      var cy = y + row * (cellH + margin);
      ctx.strokeRect(cx, cy, cellW, cellH);
      env.image(_photos[i].path, cx + 1, cy + 1, cellW - 2, cellH - 2);
      env.hitZone(cx, cy, cellW, cellH, 'p_' + i);
    }
    ctx.unclip();

    for (var j = 0; j < count; j++) {
      if (env.input.hit === 'p_' + j) {
        env.navigate('view.gallery.image@full()', { path: _photos[j].path, name: _photos[j].name });
        break;
      }
    }
  },

  destroy(env) { env.cancelTimers(); }
};
