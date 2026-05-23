var _recorder = 0;
var _recorderReady = false;
var _recording = false;
var _startTime = 0;
var _files = null;
var _scanning = false;
var _player = 0;
var _playing = false;
var _playingIdx = -1;

function startRecording(env, s) {
  var filename = 'rec_' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.3gp';
  var path = '/sdcard/berry-os/vibe/data/recordings/' + filename;
  s.currentFile = path;
  s.currentName = filename;

  env.jni.callStatic('java/io/File', '<init>', 'new:(Ljava/lang/String;)V', ['/sdcard/berry-os/vibe/data/recordings'], function(err, dir) {
    if (!err && dir) {
      env.jni.call(dir, 'mkdirs', '()Z', [], function() { env.jni.release(dir); });
    }
  });

  env.jni.newObject('android/media/MediaRecorder', '()V', [], function(err, rec) {
    if (err || !rec) { s.error = err || 'Failed to create recorder'; return; }
    _recorder = rec;
    env.jni.call(rec, 'setAudioSource', '(I)V', [1], function() {
      env.jni.call(rec, 'setOutputFormat', '(I)V', [1], function() {
        env.jni.call(rec, 'setAudioEncoder', '(I)V', [3], function() {
          env.jni.call(rec, 'setOutputFile', '(Ljava/lang/String;)V', [path], function() {
            env.jni.call(rec, 'prepare', '()V', [], function(err2) {
              if (err2) { s.error = 'Prepare failed: ' + err2; return; }
              env.jni.call(rec, 'start', '()V', [], function(err3) {
                if (err3) { s.error = 'Start failed: ' + err3; return; }
                _recording = true;
                _startTime = Date.now();
                _recorderReady = true;
              });
            });
          });
        });
      });
    });
  });
}

function stopRecording(env, s) {
  if (!_recorder || !_recording) return;
  _recording = false;
  _recorderReady = false;
  env.jni.call(_recorder, 'stop', '()V', [], function() {
    env.jni.call(_recorder, 'release', '()V', [], function() {
      env.jni.release(_recorder);
      _recorder = 0;
      scanRecordings(env, s);
    });
  });
}

function scanRecordings(env, s) {
  _scanning = true;
  _files = [];
  var dirPath = '/sdcard/berry-os/vibe/data/recordings';
  env.jni.callStatic('java/io/File', '<init>', 'new:(Ljava/lang/String;)V', [dirPath], function(err, dir) {
    if (err || !dir) { _scanning = false; return; }
    env.jni.call(dir, 'listFiles', '()[Ljava/io/File;', [], function(err2, arr) {
      env.jni.release(dir);
      if (err2 || !arr) { _scanning = false; return; }
      env.jni.getArrayLength(arr, function(err3, len) {
        if (err3 || !len) { _scanning = false; env.jni.release(arr); return; }
        var pending = len;
        for (var i = 0; i < len; i++) {
          (function(idx) {
            env.jni.getArrayElement(arr, idx, function(err4, fh) {
              if (fh) {
                env.jni.call(fh, 'getName', '()Ljava/lang/String;', [], function(e1, name) {
                  env.jni.call(fh, 'getAbsolutePath', '()Ljava/lang/String;', [], function(e2, path) {
                    env.jni.call(fh, 'length', '()J', [], function(e3, size) {
                      if (name) _files.push({ name: name, path: path, size: size || 0 });
                      env.jni.release(fh);
                      if (--pending === 0) { env.jni.release(arr); _scanning = false; _files.sort(function(a, b) { return b.name < a.name ? -1 : 1; }); }
                    });
                  });
                });
              } else {
                if (--pending === 0) { env.jni.release(arr); _scanning = false; }
              }
            });
          })(i);
        }
      });
    });
  });
}

function playRecording(env, path, idx) {
  stopPlayback(env);
  _playingIdx = idx;
  env.jni.callStatic('android/media/MediaPlayer', 'create', 'new:()V', [], function(err, p) {
    if (err || !p) return;
    _player = p;
    env.jni.call(p, 'setDataSource', '(Ljava/lang/String;)V', [path], function() {
      env.jni.call(p, 'prepare', '()V', [], function() {
        env.jni.call(p, 'start', '()V', [], function() { _playing = true; });
      });
    });
  });
}

function stopPlayback(env) {
  if (_player) {
    env.jni.call(_player, 'release', '()V', [], function() {});
    env.jni.release(_player);
    _player = 0;
  }
  _playing = false;
  _playingIdx = -1;
}

module.exports = {
  name: 'app.recorder',
  params: {},

  init(env) {
    initState(env, {
      error: null,
      currentFile: null,
      currentName: null,
      scrollY: 0
    });
    scanRecordings(env, env.state);
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'RECORDER');
    y += GAP * 2;

    // Recording controls
    var cx = W / 2;

    if (_recording) {
      var elapsed = Date.now() - _startTime;
      ctx.setFont(FONT.jumbo);
      centerText(ctx, formatMs(elapsed), y, W);
      y += FONT.jumbo + GAP * 2;

      // REC indicator
      ctx.fillCircle(cx - 30, y, 8);
      ctx.setFont(FONT.title);
      ctx.fillText('REC', cx - 14, y - 10);
      y += GAP * 3;

      drawButton(ctx, env, 'STOP', Math.floor(cx - 100), y, 200, 56, 'stop_btn', { filled: true });
      if (env.input.hit === 'stop_btn' || env.input.key === ' ') {
        stopRecording(env, s);
      }
      y += 56 + GAP * 2;
      env.timer(200);
    } else {
      ctx.setFont(FONT.jumbo);
      centerText(ctx, '00:00', y, W);
      y += FONT.jumbo + GAP * 2;

      ctx.setFont(FONT.body);
      centerText(ctx, 'Ready', y, W);
      y += FONT.body + GAP * 3;

      drawButton(ctx, env, 'RECORD', Math.floor(cx - 100), y, 200, 56, 'rec_btn', { filled: true });
      if (env.input.hit === 'rec_btn' || env.input.key === ' ') {
        s.error = null;
        startRecording(env, s);
        env.timer(200);
      }
      y += 56 + GAP * 2;
    }

    if (s.error) {
      ctx.setFont(FONT.small);
      centerText(ctx, s.error, y, W);
      y += FONT.small + GAP;
    }

    // Recordings list
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    ctx.setFont(FONT.label);
    var fileCount = _files ? _files.length : 0;
    ctx.fillText('RECORDINGS (' + fileCount + ')', PAD, y);
    y += FONT.label + GAP;

    if (_scanning) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'Scanning...', y + 20, W);
      env.timer(300);
      return;
    }

    if (!_files || _files.length === 0) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'No recordings yet', y + 20, W);
      return;
    }

    var rowH = 48;
    scrollList(ctx, env, {
      items: _files.length, y: y, h: H - y, rowH: rowH, stateKey: 'scrollY',
      renderItem: function(i, ix, iy, iw) {
        var f = _files[i];
        var hitId = 'play_' + i;
        var pressed = env.input.pressed === hitId;
        var isPlaying = _playing && _playingIdx === i;

        if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

        ctx.setFont(FONT.body);
        var icon = isPlaying ? 'stop' : 'play';
        drawIcon(ctx, icon, ix + GAP, iy + Math.floor((rowH - 16) / 2), 16, 16);
        ctx.fillText(truncateText(ctx, f.name, iw - 80), ix + GAP + 24, iy + Math.floor((rowH - FONT.body) / 2));

        ctx.setFont(FONT.small);
        var sizeStr = Math.floor(f.size / 1024) + 'KB';
        rightText(ctx, sizeStr, iy + Math.floor((rowH - FONT.small) / 2), ix + iw);

        if (pressed) ctx.setColor('#000000');
        ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
        env.hitZone(ix, iy, iw, rowH, hitId);

        if (env.input.hit === hitId) {
          if (isPlaying) stopPlayback(env);
          else playRecording(env, f.path, i);
        }
      }
    });
  },

  destroy(env) {
    if (_recording) stopRecording(env, env.state);
    stopPlayback(env);
    env.cancelTimers();
  }
};
