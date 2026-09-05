var _player = 0;
var _playerReady = false;
var _duration = 0;
var _currentPath = null;
var _playerGen = 0;     // bumps per createPlayer; stale JNI chains bail out

// CC0 / public-domain albums streamed from archive.org (see catalog.js).
var CATALOG = require('./catalog.js');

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
  var gen = ++_playerGen;
  function live() { return gen === _playerGen; }
  // Same construction as the radio app (lib/_android.js radioPlay): findClass
  // + newObject. The old callStatic 'create' with a made-up 'new:()V'
  // signature never resolved, so nothing ever played.
  env.jni.findClass('android/media/MediaPlayer', function(err, cls) {
    if (err || !cls) { if (live()) callback(err || 'MediaPlayer unavailable'); return; }
    env.jni.newObject(cls, '()V', [], function(err1, handle) {
      env.jni.release(cls);
      if (err1 || !handle) { if (live()) callback(err1 || 'Failed to create player'); return; }
      if (!live()) { releaseHandle(env, handle); return; }
      _player = handle;
      // From here on _player owns the handle: destroyPlayer releases it, so a
      // stale chain (gen moved on) just stops without touching it.
      env.jni.call(handle, 'setDataSource', '(Ljava/lang/String;)V', [path], function(err2) {
        if (!live()) return;
        if (err2) { callback(err2); return; }
        env.jni.call(handle, 'setAudioStreamType', '(I)V', [3], function() {
          // prepare() blocks until a stream has buffered; the JNI call runs off
          // the render thread, so the UI keeps drawing "Buffering..." meanwhile.
          env.jni.call(handle, 'prepare', '()V', [], function(err3) {
            if (!live()) return;
            if (err3) { callback(err3); return; }
            env.jni.call(handle, 'getDuration', '()I', [], function(err4, dur) {
              if (!live()) return;
              _duration = dur || 0;
              _playerReady = true;
              callback(null);
            });
          });
        });
      });
    });
  });
}

// Release the live player. release() is asynchronous JNI: the global ref must
// stay alive until that call has run, so it is dropped in the callback. The
// old code dropped the ref immediately, the release() then failed, and the
// orphaned player kept playing with nothing able to stop it (that was the
// "pause does nothing" bug: pause reached the new player, not the audible one).
function releaseHandle(env, mp) {
  env.jni.call(mp, 'release', '()V', [], function() { env.jni.release(mp); });
}

function destroyPlayer(env) {
  _playerGen++;
  if (_player) {
    releaseHandle(env, _player);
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

function getCurrentPosition(env, callback) {
  if (!_player || !_playerReady) { callback(0); return; }
  env.jni.call(_player, 'getCurrentPosition', '()I', [], function(err, pos) {
    callback(err ? 0 : (pos || 0));
  });
}

// --- queue / view model -----------------------------------------------------
// s.tab   : 'local' | 'pd'          which list the user is looking at
// s.album : catalogue id | null     open album inside the Public domain tab
// s.queue : 'local' | 'pd:<id>'     where the transport's tracks come from
// The list on screen and the queue are separate so browsing an album never
// interrupts what is playing; tapping a track adopts that list as the queue.

function albumById(id) {
  for (var i = 0; i < CATALOG.length; i++) if (CATALOG[i].id === id) return CATALOG[i];
  return null;
}

function albumTracks(a) {
  var out = [];
  for (var i = 0; i < a.tracks.length; i++) {
    out.push({ name: a.tracks[i].name, path: a.tracks[i].url, secs: a.tracks[i].secs, stream: true });
  }
  return out;
}

function queueItems(s) {
  if (s.queue && s.queue.indexOf('pd:') === 0) {
    var a = albumById(s.queue.slice(3));
    return a ? albumTracks(a) : [];
  }
  return s.files || [];
}

// Items in the visible list, or null when the album picker is showing.
function viewItems(s) {
  if (s.tab === 'pd') {
    var a = s.album ? albumById(s.album) : null;
    return a ? albumTracks(a) : null;
  }
  return s.files || [];
}

function viewKey(s) {
  return s.tab === 'pd' ? 'pd:' + s.album : 'local';
}

function nowPlaying(s) {
  var q = queueItems(s);
  return q.length ? q[s.trackIndex % q.length] : null;
}

function stepTrack(env, s, delta) {
  var q = queueItems(s);
  if (q.length === 0) return false;
  s.trackIndex = (s.trackIndex + delta + q.length) % q.length;
  s.position = 0;
  if (s.playing || s.buffering) loadAndPlay(env, s);
  return true;
}

module.exports = {
  name: 'app.music',
  params: {},

  init(env) {
    if (!hasJni(env, 'audio')) return;   // no MediaPlayer off Android
    initState(env, {
      playing: false,
      buffering: false,
      trackIndex: 0,
      position: 0,
      scrollY: 0,
      pdScroll: 0,
      volume: 70,
      files: null,
      scanDone: false,
      error: null,
      tab: 'local',
      album: null,
      queue: 'local'
    });
    // A restarted process has no player: nothing is playing whatever the
    // persisted flags say.
    env.state.playing = false;
    env.state.buffering = false;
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
      var hit = env.input.hit;
      var key = env.input.key;

      // Back inside an album returns to the album list, not to the launcher.
      if (s.tab === 'pd' && s.album && (key === 'Escape' || hit === 'back_btn' || hit === 'albums_btn')) {
        s.album = null;
        s.pdScroll = 0;
        return claimed();
      }
      if (handleBack(env)) return true;

      if (hit === 'tab_local' || hit === 'tab_pd') {
        s.tab = hit === 'tab_pd' ? 'pd' : 'local';
        return true;
      }

      if (hit === 'rescan_btn') {
        startScan(env);
        env.timer(300);
        return true;
      }

      if (hit === 'playpause' || key === ' ') {
        var np = nowPlaying(s);
        if (!np) {
          // Nothing queued yet: start whatever list is on screen.
          var vi = viewItems(s);
          if (!vi || vi.length === 0) return false;
          s.queue = viewKey(s);
          s.trackIndex = 0;
          s.position = 0;
          loadAndPlay(env, s);
          return true;
        }
        if (s.buffering) {
          // Tap while a stream is still connecting: cancel it.
          destroyPlayer(env);
          s.buffering = false;
          s.playing = false;
          return true;
        }
        if (!_playerReady || _currentPath !== np.path) {
          loadAndPlay(env, s);
        } else {
          s.playing = !s.playing;
          playPause(env, s.playing);
          if (s.playing) env.timer(1000);
        }
        return true;
      }
      if (hit === 'prev' || key === 'ArrowLeft') return stepTrack(env, s, -1);
      if (hit === 'next' || key === 'ArrowRight') return stepTrack(env, s, 1);

      if (hit && hit.indexOf('album_') === 0) {
        var a = albumById(hit.slice(6));
        if (!a) return false;
        s.album = a.id;
        s.pdScroll = 0;
        return true;
      }

      if (hit && hit.indexOf('track_') === 0) {
        var items = viewItems(s) || [];
        var t = parseInt(hit.slice(6), 10);
        if (t >= 0 && t < items.length) {
          s.queue = viewKey(s);
          s.trackIndex = t;
          s.position = 0;
          loadAndPlay(env, s);
          return true;
        }
        return false;
      }

      return pageListInput(env, { stateKey: s.tab === 'pd' ? 'pdScroll' : 'scrollY' });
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

    var queue = queueItems(s);
    var cur = nowPlaying(s);

    // Poll position while playing; advance at the end of a track.
    if (s.playing && _playerReady) {
      getCurrentPosition(env, function(pos) {
        s.position = pos;
        if (pos >= _duration - 500 && _duration > 0 && queue.length > 0) {
          s.trackIndex = (s.trackIndex + 1) % queue.length;
          s.position = 0;
          loadAndPlay(env, s);
        }
      });
      env.timer(1000);
    }
    if (s.buffering) env.timer(500);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Music');
    y += GAP;

    // Source tabs
    ctx.setFont(FONT.body);
    var tabH = uiTouchSize(env, 44);
    var tabW = Math.floor((W - PAD * 2 - GAP) / 2);
    drawButton(ctx, env, 'Library', PAD, y, tabW, tabH, 'tab_local', { filled: s.tab === 'local' });
    drawButton(ctx, env, 'Public domain', PAD + tabW + GAP, y, tabW, tabH, 'tab_pd', { filled: s.tab === 'pd' });
    y += tabH + GAP * 2;

    // Now playing
    ctx.setFont(FONT.small);
    ctx.fillText('NOW PLAYING', PAD, y);
    y += FONT.small + GAP;

    ctx.setFont(FONT.title);
    var nameStr = cur ? truncateText(ctx, cur.name.replace(/\.[^.]+$/, ''), W - PAD * 2)
                      : 'Nothing playing';
    ctx.fillText(nameStr, PAD, y);
    y += FONT.title + GAP * 2;

    // Progress bar
    var totalMs = _duration || (cur && cur.secs ? cur.secs * 1000 : 1);
    var barX = PAD;
    var barW = W - PAD * 2;
    var barH = 8;
    ctx.strokeRect(barX, y, barW, barH);
    var fill = Math.floor(barW * s.position / totalMs);
    if (fill > 0) ctx.fillRect(barX, y, Math.min(fill, barW), barH);
    y += barH + GAP;

    // Time (or the stream state)
    ctx.setFont(FONT.small);
    var streamErr = s.error && s.error.indexOf('Stream') === 0 ? s.error : null;
    var leftTxt = s.buffering ? 'Buffering...' : (streamErr || formatMs(s.position));
    ctx.fillText(truncateText(ctx, leftTxt, Math.floor(W * 0.7)), barX, y);
    rightText(ctx, cur ? formatMs(totalMs) : '--:--', y, W);
    y += FONT.small + GAP * 2;

    // Transport
    var btnH = uiTouchSize(env, FONT.body + PAD);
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

    if (s.tab === 'pd') renderPublicDomain(ctx, env, s, y);
    else renderLibrary(ctx, env, s, y);
  },

  destroy(env) {
    if (!hasJni(env, 'audio')) return;
    destroyPlayer(env);
    env.cancelTimers();
  }
};

function renderLibrary(ctx, env, s, y) {
  var W = env.w, H = env.h;
  var files = s.files || [];

  if (!s.scanDone) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Scanning for music...', y + Math.floor((H - y) / 2), W);
    env.timer(500);
    return;
  }

  if (files.length === 0) {
    ctx.setFont(FONT.body);
    var ey = y + GAP * 2;
    ey = centerLines(ctx, ['No music found'], ey, W, { gap: GAP * 2 });
    ctx.setFont(FONT.small);
    ey = centerLines(ctx, 'Add .mp3, .ogg, or .m4a files to your Music folder and tap Rescan, or stream free classical albums from the Public domain tab.',
                     ey, W, { maxW: W - PAD * 4 });
    if (s.error && s.error.indexOf('Stream') !== 0) {
      ey += GAP;
      ey = centerLines(ctx, s.error, ey, W, { maxW: W - PAD * 4 });
    }
    ey += GAP * 2;
    var btnW = Math.min(200, W - PAD * 2), btnH = uiTouchSize(env, 48);
    drawButton(ctx, env, 'Rescan', Math.floor((W - btnW) / 2), ey, btnW, btnH, 'rescan_btn', { filled: true });
    return;
  }

  ctx.setFont(FONT.label);
  ctx.fillText('LIBRARY (' + files.length + ' files)', PAD, y);
  y += FONT.label + GAP;
  renderTrackList(ctx, env, s, y, files, 'scrollY', s.queue === 'local');
}

function renderPublicDomain(ctx, env, s, y) {
  var W = env.w, H = env.h;
  var album = s.album ? albumById(s.album) : null;

  if (!album) {
    ctx.setFont(FONT.label);
    ctx.fillText('FREE ALBUMS (' + CATALOG.length + ') - streamed from archive.org', PAD, y);
    y += FONT.label + GAP;
    if (netUnavailable(env)) {
      ctx.setFont(FONT.body);
      centerText(ctx, NET_OFFLINE_MSG, y + GAP * 2, W);
      return;
    }
    var rowH = Math.max(uiTouchSize(env, 56), FONT.body + FONT.small + GAP * 3);
    pageList(ctx, env, {
      items: CATALOG.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'pdScroll',
      managed: true,
      renderItem: function(i, ix, iy, iw) {
        var a = CATALOG[i];
        var wid = 'album_' + a.id;
        var pressed = env.input.pressed === wid;
        if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }
        var ty = iy + Math.floor((rowH - FONT.body - FONT.small - GAP) / 2);
        ctx.setFont(FONT.body);
        var playingHere = s.queue === 'pd:' + a.id && s.playing;
        ctx.fillText(truncateText(ctx, (playingHere ? '> ' : '') + a.composer + ': ' + a.title, iw - GAP * 2), ix + GAP, ty);
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, a.tracks.length + ' tracks - ' + a.artist + ' - ' + a.license, iw - GAP * 2),
                     ix + GAP, ty + FONT.body + GAP);
        if (pressed) ctx.setColor('#000000');
        ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
        env.hitZone(ix, iy, iw, rowH, wid);
      }
    });
    return;
  }

  // Album header: back-to-albums button + title
  ctx.setFont(FONT.body);
  var hdrH = uiTouchSize(env, 40);
  var backW = Math.max(uiSize(100, env), buttonWidth(ctx, '< Albums') + GAP * 2);
  drawButton(ctx, env, '< Albums', PAD, y, backW, hdrH, 'albums_btn');
  ctx.setFont(FONT.label);
  var tx = PAD + backW + GAP;
  ctx.fillText(truncateText(ctx, album.composer + ': ' + album.title, W - tx - PAD), tx, y + Math.floor((hdrH - FONT.label) / 2));
  y += hdrH + GAP;

  renderTrackList(ctx, env, s, y, albumTracks(album), 'pdScroll', s.queue === 'pd:' + album.id);
}

// Paged track rows shared by both tabs. `isQueue` marks whether this list is
// the one the transport is playing from (so the ">" marker lands here).
function renderTrackList(ctx, env, s, y, items, stateKey, isQueue) {
  var W = env.w, H = env.h;
  var rowH = uiTouchSize(env, Math.max(48, FONT.body + GAP * 2));
  pageList(ctx, env, {
    items: items.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: stateKey,
    managed: true,
    renderItem: function(i, ix, iy, iw) {
      var f = items[i];
      var wid = 'track_' + i;
      var pressed = env.input.pressed === wid;
      var active = isQueue && i === s.trackIndex;

      if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

      var durW = 0;
      if (f.secs) {
        ctx.setFont(FONT.small);
        var d = formatSec(f.secs);
        durW = ctx.measureText(d).width + GAP;
        ctx.fillText(d, ix + iw - GAP - durW + GAP, iy + Math.floor((rowH - FONT.small) / 2));
      }
      ctx.setFont(active ? FONT.title : FONT.body);
      var label = (active ? '> ' : '  ') + f.name.replace(/\.[^.]+$/, '');
      var trunc = truncateText(ctx, label, iw - GAP * 2 - durW);
      ctx.fillText(trunc, ix + GAP, iy + Math.floor((rowH - FONT.body) / 2));

      if (pressed) ctx.setColor('#000000');
      ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
      env.hitZone(ix, iy, iw, rowH, wid);
    }
  });
}

function loadAndPlay(env, s) {
  var track = nowPlaying(s);
  if (!track) return;
  s.error = null;
  s.playing = false;
  s.buffering = true;
  env.timer(500);
  createPlayer(env, track.path, function(err) {
    s.buffering = false;
    if (err) {
      s.error = track.stream ? 'Stream failed - check your connection' : 'Error: ' + err;
      if (env.log) env.log('music: play failed ' + String(err).slice(0, 120) + ' ' + String(track.path).slice(0, 96));
      s.playing = false;
      return;
    }
    s.playing = true;
    playPause(env, true);
    env.timer(1000);
  });
}
