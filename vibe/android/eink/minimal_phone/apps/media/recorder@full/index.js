var _recorder = 0;
var _recorderReady = false;
var _recording = false;
var _startTime = 0;
var _files = null;
var _scanning = false;
var _player = 0;
var _playing = false;
var _playingIdx = -1;
var _permRequested = false;

function nativeMic(env) { return !!(env.microphone && env.microphone.start); }
function available(env) { return nativeMic(env) || hasJni(env, 'audioCapture'); }

var RECORDINGS_DIR = VIBE_DATA + '/recordings';

// Inline RECORD_AUDIO grant. The require() cache for lib/_android.js is
// not invalidated on hot reload, so depending on Android.hasAudioPermission
// would only work after a full app restart. Inline keeps the recorder
// self-contained and reloads cleanly.
function checkAudioPermission(env, cb) {
  var activity = env.jni.getActivity();
  env.jni.call(activity, 'checkSelfPermission',
    '(Ljava/lang/String;)I', ['android.permission.RECORD_AUDIO'],
    function(err, result) { cb(!err && result === 0); });
}

function requestAudioPermission(env, cb) {
  var activity = env.jni.getActivity();
  env.jni.newArray('java/lang/String', 1, function(err, perms) {
    if (err) { cb && cb('array creation failed'); return; }
    env.jni.setElement(perms, 0, 'android.permission.RECORD_AUDIO', function() {
      env.jni.call(activity, 'requestPermissions', '([Ljava/lang/String;I)V',
        [perms, 3], function(err) {
          env.jni.release(perms);
          cb && cb(err);
        });
    });
  });
}

function playRecordingInner(env, p, path) {
  _player = p;
  env.jni.call(p, 'setDataSource', '(Ljava/lang/String;)V', [path], function(e1) {
    if (e1) { stopPlayback(env); return; }
    env.jni.call(p, 'prepare', '()V', [], function(e2) {
      if (e2) { stopPlayback(env); return; }
      env.jni.call(p, 'start', '()V', [], function(e3) {
        if (e3) { stopPlayback(env); return; }
        _playing = true;
      });
    });
  });
}

function tryStart(env, s) {
  if (nativeMic(env)) { stopPlayback(env); env.microphone.start("record"); return; }
  checkAudioPermission(env, function(ok) {
    if (!ok) {
      s.error = _permRequested
        ? 'Microphone permission denied — enable RECORD_AUDIO in Settings'
        : 'Requesting microphone permission…';
      if (!_permRequested) {
        _permRequested = true;
        requestAudioPermission(env, function() {});
      }
      return;
    }
    _permRequested = false;
    beginRecording(env, s);
  });
}

function beginRecording(env, s) {
  var filename = 'rec_' + new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '.3gp';
  var path = RECORDINGS_DIR + '/' + filename;
  s.currentFile = path;
  s.currentName = filename;

  // mkdir -p
  env.jni.findClass('java/io/File', function(fe, fileCls) {
    if (fe || fileCls < 0) return;
    env.jni.newObject(fileCls, '(Ljava/lang/String;)V', [RECORDINGS_DIR], function(err, dir) {
      env.jni.release(fileCls);
      if (!err && dir) {
        env.jni.call(dir, 'mkdirs', '()Z', [], function() { env.jni.release(dir); });
      }
    });
  });

  // newObject takes a class HANDLE, not a string — must findClass first.
  env.jni.findClass('android/media/MediaRecorder', function(ce, mrCls) {
    if (ce || mrCls < 0) { s.error = 'MediaRecorder class not found'; return; }
    env.jni.newObject(mrCls, '()V', [], function(err, rec) {
      env.jni.release(mrCls);
      if (err || !rec) { s.error = 'Microphone unavailable: ' + (err || 'null handle'); return; }
      _recorder = rec;
      env.jni.call(rec, 'setAudioSource', '(I)V', [1], function(eSrc) {
        if (eSrc) { s.error = 'setAudioSource: ' + eSrc; return; }
        env.jni.call(rec, 'setOutputFormat', '(I)V', [1], function(eFmt) {
          if (eFmt) { s.error = 'setOutputFormat: ' + eFmt; return; }
          env.jni.call(rec, 'setAudioEncoder', '(I)V', [3], function(eEnc) {
            if (eEnc) { s.error = 'setAudioEncoder: ' + eEnc; return; }
            env.jni.call(rec, 'setOutputFile', '(Ljava/lang/String;)V', [path], function(eFile) {
              if (eFile) { s.error = 'setOutputFile: ' + eFile; return; }
              env.jni.call(rec, 'prepare', '()V', [], function(err2) {
                if (err2) { s.error = 'prepare: ' + err2; return; }
                env.jni.call(rec, 'start', '()V', [], function(err3) {
                  if (err3) { s.error = 'start: ' + err3; return; }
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
  });
}

function stopRecording(env, s) {
  if (nativeMic(env)) { env.microphone.stop(); _recording = false; scanRecordings(env, s); return; }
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
  if (nativeMic(env)) { _files = env.microphone.files(); _scanning = false; return; }
  _scanning = true;
  _files = [];
  env.jni.findClass('java/io/File', function(ce, fileCls) {
    if (ce || fileCls < 0) { _scanning = false; return; }
    env.jni.newObject(fileCls, '(Ljava/lang/String;)V', [RECORDINGS_DIR], function(err, dir) {
      env.jni.release(fileCls);
      if (err || !dir) { _scanning = false; return; }
      env.jni.call(dir, 'listFiles', '()[Ljava/io/File;', [], function(err2, arr) {
        env.jni.release(dir);
        if (err2 || !arr) { _scanning = false; return; }
        var len = env.jni.getArrayLength(arr);
        if (!len || len <= 0) { _scanning = false; env.jni.release(arr); return; }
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
  if (nativeMic(env)) { env.audio.play(path); _playingIdx = idx; _playing = true; return; }
  stopPlayback(env);
  _playingIdx = idx;
  env.jni.findClass('android/media/MediaPlayer', function(ce, mpCls) {
    if (ce || mpCls < 0) return;
    env.jni.newObject(mpCls, '()V', [], function(err, p) {
      env.jni.release(mpCls);
      if (err || !p) return;
      playRecordingInner(env, p, path);
    });
  });
}

function stopPlayback(env) {
  if (nativeMic(env)) { if (_playing) env.audio.stop(); _playing = false; _playingIdx = -1; return; }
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
    if (!available(env)) return;   // no MediaRecorder / mic off Android
    initState(env, {
      error: null,
      currentFile: null,
      currentName: null,
      scrollY: 0
    });
    _recording = false; _playing = false; _playingIdx = -1;
    scanRecordings(env, env.state);
  },

  // Input lives here; render() is draw-only, so a 200ms timer tick can never
  // re-fire start/stop/play. Zone ids come from the previous frame.
  onInput(events, env) {
    if (!available(env)) return false;
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      if (handleBack(env)) return true;

      var hit = env.input.hit;
      var key = env.input.key;

      if (_recording) {
        if (hit === 'stop_btn' || key === ' ') { stopRecording(env, s); return true; }
      } else if (hit === 'rec_btn' || key === ' ') {
        s.error = null;
        tryStart(env, s);
        env.timer(200);
        return true;
      }

      if (hit && hit.indexOf('play_') === 0) {
        var i = parseInt(hit.slice(5), 10);
        var f = _files && _files[i];
        if (f) {
          if (_playing && _playingIdx === i) stopPlayback(env);
          else playRecording(env, f.path, i);
          return true;
        }
      }

      return pageListInput(env, { stateKey: 'scrollY' });
    });
  },

  render(ctx, env) {
    if (!available(env)) {
      drawUnavailable(ctx, env, 'Recorder', 'This device has no microphone input.');
      return;
    }

    if (nativeMic(env)) {
      var status = env.microphone.status() || {};
      var wasRecording = _recording;
      _recording = status.state === 'recording';
      _startTime = Date.now() - (status.elapsed || 0);
      env.state.error = status.error || (status.state === 'requesting' ? 'Waiting for microphone permission...' : null);
      if (wasRecording && !_recording) scanRecordings(env, env.state);
      if (_playing) { var playback = env.audio.status() || {}; _playing = !!playback.playing; }
      if (_recording || _playing || status.state === 'requesting') env.timer(200);
    }
    var W = env.w, H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Recorder');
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

      var bigBtnW = Math.max(200, FONT.body * 8);
      var bigBtnH = Math.max(56, FONT.body + PAD);
      drawButton(ctx, env, 'STOP', Math.floor(cx - bigBtnW / 2), y, bigBtnW, bigBtnH, 'stop_btn', { filled: true });
      y += bigBtnH + GAP * 2;
      env.timer(200);
    } else {
      ctx.setFont(FONT.jumbo);
      centerText(ctx, '00:00', y, W);
      y += FONT.jumbo + GAP * 2;

      ctx.setFont(FONT.body);
      centerText(ctx, 'Ready', y, W);
      y += FONT.body + GAP * 3;

      var bigBtnW = Math.max(200, FONT.body * 8);
      var bigBtnH = Math.max(56, FONT.body + PAD);
      drawButton(ctx, env, 'RECORD', Math.floor(cx - bigBtnW / 2), y, bigBtnW, bigBtnH, 'rec_btn', { filled: true });
      y += bigBtnH + GAP * 2;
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
    var listLabel = _scanning ? 'RECORDINGS' : 'RECORDINGS (' + fileCount + ')';
    ctx.fillText(listLabel, PAD, y);
    y += FONT.label + GAP;

    if (_scanning) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'Scanning…', y + 20, W);
      env.timer(300);
      return;
    }

    if (!_files || _files.length === 0) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'No recordings yet', y + 20, W);
      return;
    }

    var rowH = Math.max(48, FONT.body + GAP * 2);
    var iconSz = FONT.body;
    pageList(ctx, env, {
      items: _files.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scrollY',
      managed: true,
      renderItem: function(i, ix, iy, iw) {
        var f = _files[i];
        var hitId = 'play_' + i;
        var pressed = env.input.pressed === hitId;
        var isPlaying = _playing && _playingIdx === i;

        if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

        ctx.setFont(FONT.body);
        var icon = isPlaying ? 'stop' : 'play';
        drawIcon(ctx, icon, ix + GAP, iy + Math.floor((rowH - iconSz) / 2), iconSz, iconSz);
        ctx.fillText(truncateText(ctx, f.name, iw - iconSz * 5), ix + GAP + iconSz + GAP, iy + Math.floor((rowH - FONT.body) / 2));

        ctx.setFont(FONT.small);
        var sizeStr = Math.floor(f.size / 1024) + 'KB';
        rightText(ctx, sizeStr, iy + Math.floor((rowH - FONT.small) / 2), ix + iw);

        if (pressed) ctx.setColor('#000000');
        ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
        env.hitZone(ix, iy, iw, rowH, hitId);
      }
    });
  },

  destroy(env) {
    if (!available(env)) return;
    if (nativeMic(env)) env.microphone.stop();
    else if (_recording) stopRecording(env, env.state);
    stopPlayback(env);
    env.cancelTimers();
  }
};
