var _player = 0;
var _playerReady = false;
var _duration = 0;
var _currentPath = null;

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
  listMusicFiles(env, function(files) {
    if (env.cache('_scanGen') !== gen) return;
    s.files = files;
    s.scanDone = true;
  });
}

function listMusicFiles(env, callback) {
  var dirs = ['/sdcard/Music', '/sdcard/Download', VIBE_DATA + '/music'];
  var files = [];
  var pending = dirs.length;

  for (var i = 0; i < dirs.length; i++) {
    (function(dir) {
      env.jni.newObject('java/io/File', '(Ljava/lang/String;)V', [dir], function(err, dirHandle) {
        if (err || !dirHandle) { if (--pending === 0) callback(files); return; }
        env.jni.call(dirHandle, 'listFiles', '()[Ljava/io/File;', [], function(err2, arr) {
          if (!err2 && arr) {
            env.jni.getArrayLength(arr, function(err3, len) {
              if (err3 || !len) { env.jni.release(arr); env.jni.release(dirHandle); if (--pending === 0) callback(files); return; }
              var filePending = len;
              for (var j = 0; j < len; j++) {
                (function(idx) {
                  env.jni.getArrayElement(arr, idx, function(err4, fileHandle) {
                    if (!err4 && fileHandle) {
                      env.jni.call(fileHandle, 'getName', '()Ljava/lang/String;', [], function(err5, name) {
                        if (!err5 && name && isAudioFile(name)) {
                          env.jni.call(fileHandle, 'getAbsolutePath', '()Ljava/lang/String;', [], function(err6, path) {
                            if (!err6 && path) files.push({ name: name, path: path });
                            env.jni.release(fileHandle);
                            if (--filePending === 0) { env.jni.release(arr); env.jni.release(dirHandle); if (--pending === 0) callback(files); }
                          });
                          return;
                        }
                        if (fileHandle) env.jni.release(fileHandle);
                        if (--filePending === 0) { env.jni.release(arr); env.jni.release(dirHandle); if (--pending === 0) callback(files); }
                      });
                    } else {
                      if (--filePending === 0) { env.jni.release(arr); env.jni.release(dirHandle); if (--pending === 0) callback(files); }
                    }
                  });
                })(j);
              }
              // len === 0 already handled above
            });
          } else {
            env.jni.release(dirHandle);
            if (--pending === 0) callback(files);
          }
        });
      });
    })(dirs[i]);
  }
}

function isAudioFile(name) {
  var n = name.toLowerCase();
  return n.indexOf('.mp3') >= 0 || n.indexOf('.ogg') >= 0 || n.indexOf('.wav') >= 0 ||
         n.indexOf('.m4a') >= 0 || n.indexOf('.flac') >= 0 || n.indexOf('.aac') >= 0;
}

function createPlayer(env, path, callback) {
  destroyPlayer(env);
  _currentPath = path;
  env.jni.callStatic('android/media/MediaPlayer', 'create', 'new:()V', [], function(err, handle) {
    if (err || !handle) { callback(err || 'Failed to create player'); return; }
    _player = handle;
    env.jni.call(handle, 'setDataSource', '(Ljava/lang/String;)V', [path], function(err2) {
      if (err2) { callback(err2); return; }
      env.jni.call(handle, 'prepare', '()V', [], function(err3) {
        if (err3) { callback(err3); return; }
        env.jni.call(handle, 'getDuration', '()I', [], function(err4, dur) {
          _duration = dur || 0;
          _playerReady = true;
          callback(null);
        });
      });
    });
  });
}

function destroyPlayer(env) {
  if (_player) {
    env.jni.call(_player, 'release', '()V', [], function() {});
    env.jni.release(_player);
    _player = 0;
  }
  _playerReady = false;
  _duration = 0;
  _currentPath = null;
}

function playPause(env, playing) {
  if (!_player || !_playerReady) return;
  if (playing) {
    env.jni.call(_player, 'start', '()V', [], function() {});
  } else {
    env.jni.call(_player, 'pause', '()V', [], function() {});
  }
}

function seekTo(env, ms) {
  if (!_player || !_playerReady) return;
  env.jni.call(_player, 'seekTo', '(I)V', [ms], function() {});
}

function getCurrentPosition(env, callback) {
  if (!_player || !_playerReady) { callback(0); return; }
  env.jni.call(_player, 'getCurrentPosition', '()I', [], function(err, pos) {
    callback(err ? 0 : (pos || 0));
  });
}

module.exports = {
  name: 'app.music',
  params: {},

  init(env) {
    if (!hasJni(env, 'audio')) return;   // no MediaPlayer off Android
    initState(env, {
      playing: false,
      trackIndex: 0,
      position: 0,
      scrollY: 0,
      volume: 70,
      files: null,
      scanDone: false,
      error: null
    });
    // Also rescan when a previous scan was persisted mid-flight (files set,
    // scanDone false) -- otherwise nothing ever finishes it.
    if (!env.state.files || !env.state.scanDone) startScan(env);
  },

  // Input lives here; render() is draw-only apart from the position poll, so
  // the 1s progress timer can never re-fire play/pause or a track change.
  onInput(events, env) {
    if (!hasJni(env, 'audio')) return false;
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      var files = s.files || [];
      if (handleBack(env)) return true;

      var hit = env.input.hit;
      var key = env.input.key;

      if (hit === 'rescan_btn') {
        startScan(env);
        env.timer(300);
        return true;
      }

      if (hit === 'playpause' || key === ' ') {
        if (files.length > 0) {
          if (!_playerReady || _currentPath !== files[s.trackIndex].path) {
            loadAndPlay(env, s);
          } else {
            s.playing = !s.playing;
            playPause(env, s.playing);
            if (s.playing) env.timer(1000);
          }
          return true;
        }
        return false;
      }
      if (hit === 'prev' || key === 'ArrowLeft') {
        if (files.length > 0) {
          s.trackIndex = (s.trackIndex - 1 + files.length) % files.length;
          s.position = 0;
          if (s.playing) loadAndPlay(env, s);
          return true;
        }
        return false;
      }
      if (hit === 'next' || key === 'ArrowRight') {
        if (files.length > 0) {
          s.trackIndex = (s.trackIndex + 1) % files.length;
          s.position = 0;
          if (s.playing) loadAndPlay(env, s);
          return true;
        }
        return false;
      }

      if (hit && hit.indexOf('track_') === 0) {
        var t = parseInt(hit.slice(6), 10);
        if (t >= 0 && t < files.length) {
          s.trackIndex = t;
          s.position = 0;
          loadAndPlay(env, s);
          return true;
        }
        return false;
      }

      return pageListInput(env, { stateKey: 'scrollY' });
    });
  },

  render(ctx, env) {
    if (!hasJni(env, 'audio')) {
      drawUnavailable(ctx, env, 'Music', 'This device has no audio playback.');
      return;
    }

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
    var files = s.files || [];

    // Poll position while playing
    if (s.playing && _playerReady) {
      getCurrentPosition(env, function(pos) {
        s.position = pos;
        if (pos >= _duration - 500 && _duration > 0) {
          s.trackIndex = (s.trackIndex + 1) % files.length;
          s.position = 0;
          s.playing = false;
          if (files.length > 0) loadAndPlay(env, s);
        }
      });
      env.timer(1000);
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Music');
    y += GAP;

    if (!s.scanDone) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Scanning for music...', H / 2, W);
      env.timer(500);
      return;
    }

    if (files.length === 0) {
      // Wrap and stack by measured line height: the hint is one long sentence
      // and the fixed 40px offsets used to overlap the title (and run off both
      // edges) on the wide phone, where the same string is far taller and the
      // font renders larger.
      ctx.setFont(FONT.body);
      var ey = Math.floor(H / 2) - FONT.body * 2;
      ey = centerLines(ctx, ['No music found'], ey, W, { gap: GAP * 2 });
      ctx.setFont(FONT.small);
      ey = centerLines(ctx, 'Add .mp3, .ogg, or .m4a files to your Music folder, then tap Rescan.',
                       ey, W, { maxW: W - PAD * 4 });
      if (s.error) {
        ey += GAP;
        ey = centerLines(ctx, s.error, ey, W, { maxW: W - PAD * 4 });
      }
      ey += GAP * 2;

      var btnW = Math.min(200, W - PAD * 2), btnH = 48;
      drawButton(ctx, env, 'Rescan', Math.floor((W - btnW) / 2), ey, btnW, btnH, 'rescan_btn', { filled: true });
      return;
    }

    var cur = files[s.trackIndex];
    var displayName = cur.name.replace(/\.[^.]+$/, '');
    var totalMs = _duration || 1;

    // Now playing
    ctx.setFont(FONT.small);
    ctx.fillText('NOW PLAYING', PAD, y);
    y += FONT.small + GAP;

    ctx.setFont(FONT.title);
    var nameStr = truncateText(ctx, displayName, W - PAD * 2);
    ctx.fillText(nameStr, PAD, y);
    y += FONT.title + GAP * 2;

    // Progress bar
    var barX = PAD;
    var barW = W - PAD * 2;
    var barH = 8;
    ctx.strokeRect(barX, y, barW, barH);
    var fill = Math.floor(barW * s.position / totalMs);
    if (fill > 0) ctx.fillRect(barX, y, Math.min(fill, barW), barH);
    y += barH + GAP;

    // Time
    ctx.setFont(FONT.small);
    ctx.fillText(formatMs(s.position), barX, y);
    rightText(ctx, formatMs(totalMs), y, W);
    y += FONT.small + GAP * 2;

    // Transport
    var btnH = FONT.body + PAD;
    var btnW = Math.max(80, btnH * 2);
    var spacing = PAD;
    var totalBtnW = btnW * 3 + spacing * 2;
    var btnX = Math.floor((W - totalBtnW) / 2);

    drawIconButton(ctx, env, 'skip_prev', btnX, y, btnW, btnH, 'prev');
    drawIconButton(ctx, env, s.playing ? 'pause' : 'play', btnX + btnW + spacing, y, btnW, btnH, 'playpause', { filled: true });
    drawIconButton(ctx, env, 'skip_next', btnX + (btnW + spacing) * 2, y, btnW, btnH, 'next');
    y += btnH + GAP * 2;

    // Separator
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Track list header
    ctx.setFont(FONT.label);
    ctx.fillText('LIBRARY (' + files.length + ' files)', PAD, y);
    y += FONT.label + GAP;

    // Track list
    var rowH = Math.max(48, FONT.body + GAP * 2);
    pageList(ctx, env, {
      items: files.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scrollY',
      managed: true,
      renderItem: function(i, ix, iy, iw) {
        var f = files[i];
        var wid = 'track_' + i;
        var pressed = env.input.pressed === wid;
        var active = i === s.trackIndex;

        if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

        ctx.setFont(active ? FONT.title : FONT.body);
        var label = (active ? '> ' : '  ') + f.name.replace(/\.[^.]+$/, '');
        var trunc = truncateText(ctx, label, iw - GAP * 2);
        ctx.fillText(trunc, ix + GAP, iy + Math.floor((rowH - FONT.body) / 2));

        if (pressed) ctx.setColor('#000000');
        ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
        env.hitZone(ix, iy, iw, rowH, wid);
      }
    });

    if (s.error) {
      ctx.setFont(FONT.small);
      centerText(ctx, s.error, H - PAD * 2, W);
    }
  },

  destroy(env) {
    if (!hasJni(env, 'audio')) return;
    destroyPlayer(env);
    env.cancelTimers();
  }
};

function loadAndPlay(env, s) {
  var files = s.files || [];
  if (files.length === 0) return;
  var track = files[s.trackIndex];
  s.error = null;
  createPlayer(env, track.path, function(err) {
    if (err) {
      s.error = 'Error: ' + err;
      s.playing = false;
      return;
    }
    s.playing = true;
    playPause(env, true);
    env.timer(1000);
  });
}

