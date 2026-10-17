// Playback belongs to lib/_player.js (one MediaPlayer shared with Radio,
// state in cacheShared('player')), so leaving this app keeps the music going
// and service.jobs keeps the position moving. This file only browses and
// draws.
var player = require('./_player.js');

// CC0 / public-domain albums streamed from archive.org (see catalog.js).
var CATALOG = require('./catalog.js');
var download = require('./download.js');   // offline copies of catalogue albums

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
  if (env.audio && env.documents) {
    var found = [], pending = [{path:env.documents.directory(), depth:0}];
    while (pending.length) {
      var folder = pending.pop();
      var entries = env.fs.readDirStat(folder.path) || [];
      for (var e = 0; e < entries.length; e++) {
        var entry = entries[e], path = folder.path + '/' + entry.name;
        if (entry.name[0] === '.') continue;
        if (entry.isDir && folder.depth < 8) pending.push({path:path, depth:folder.depth + 1});
        else if (!entry.isDir && /\.(mp3|m4a|aac|wav|aiff|aif|caf|flac)$/i.test(entry.name))
          found.push({name:entry.name, path:path});
      }
    }
    callback(found);
    return;
  }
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

// --- queue / view model -----------------------------------------------------
// s.tab   : 'local' | 'pd'          which list the user is looking at
// s.album : catalogue id | null     open album inside the Public domain tab
// The queue itself lives in the player (status.queueKey = 'local' |
// 'pd:<id>' names the list it came from). The list on screen and the queue
// are separate so browsing an album never interrupts what is playing; tapping
// a track hands that list to the player.

function albumById(id) {
  for (var i = 0; i < CATALOG.length; i++) if (CATALOG[i].id === id) return CATALOG[i];
  return null;
}

// A downloaded track plays from its local file; everything else streams.
function albumTracks(env, a) {
  var out = [];
  for (var i = 0; i < a.tracks.length; i++) {
    var p = download.resolvePath(env, a, i);
    var local = p !== a.tracks[i].url;
    out.push({ name: a.tracks[i].name, path: p, secs: a.tracks[i].secs, stream: !local, local: local });
  }
  return out;
}

// Items in the visible list, or null when the album picker is showing.
function viewItems(env, s) {
  if (s.tab === 'pd') {
    var a = s.album ? albumById(s.album) : null;
    return a ? albumTracks(env, a) : null;
  }
  return s.files || [];
}

function viewKey(s) {
  return s.tab === 'pd' ? 'pd:' + s.album : 'local';
}

// The player's status when it is playing for us; a Radio-owned player reads
// as "Nothing playing" here (and starting a track here silences the radio).
function musicStatus(env) {
  var st = player.status(env);
  return st.source === 'music' && st.queue.length ? st : null;
}

function nowPlaying(env) {
  var st = musicStatus(env);
  return st ? player.current(env) : null;
}

// Hand a list to the player starting at index i, remembering which list it is
// (viewKey) so the ">" marker lands on the right rows.
function startQueue(env, s, items, i) {
  player.play(env, {
    queue: items, index: i, source: 'music', queueKey: viewKey(s),
    owner: 'app.music@full()',
    cb: function(err) {
      if (err && env.log) env.log('music: play failed ' + String(err).slice(0, 120));
    }
  });
}

function stepTrack(env, s, delta) {
  if (!musicStatus(env)) return false;
  return delta > 0 ? player.next(env) : player.prev(env);
}

module.exports = {
  name: 'app.music',
  params: {},

  init(env) {
    if (!env.audio && !hasJni(env, 'audio')) return;   // no MediaPlayer off Android
    initState(env, {
      scrollY: 0,
      pdScroll: 0,
      files: null,
      scanDone: false,
      error: null,
      tab: 'local',
      album: null,
      dlNote: null
    });
    // Also rescan when a previous scan was persisted mid-flight (files set,
    // scanDone false) -- otherwise nothing ever finishes it.
    if (!env.state.files || !env.state.scanDone) startScan(env);
  },

  // Input lives here; render() is draw-only apart from the position poll, so
  // the 1s progress timer can never re-fire play/pause or a track change.
  onInput(events, env) {
    if (!env.audio && !hasJni(env, 'audio')) return false;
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
        var st = musicStatus(env);
        if (!st) {
          // Nothing queued yet (or the radio owns the player): start
          // whatever list is on screen.
          var vi = viewItems(env, s);
          if (!vi || vi.length === 0) return false;
          startQueue(env, s, vi, 0);
          return true;
        }
        // Buffering: a tap cancels the connect. Otherwise pause/resume (a
        // player lost to a restart is rebuilt at the remembered position).
        player.toggle(env);
        if (player.status(env).playing) env.timer(1000);
        return true;
      }
      if (hit === 'prev' || key === 'ArrowLeft') return stepTrack(env, s, -1);
      if (hit === 'next' || key === 'ArrowRight') return stepTrack(env, s, 1);

      if (hit === 'dl_album' && s.tab === 'pd' && s.album) {
        var da = albumById(s.album);
        if (!da) return false;
        var dst = download.albumStatus(env, da);
        if (dst.job && dst.job.state === 'running') {
          download.cancelAlbumDownload(env, da);
        } else {
          download.clearFinished(env, da);
          s.dlNote = null;
          download.startAlbumDownload(env, da, function(job, reason) {
            if (!job && reason === 'permission') s.dlNote = 'Allow storage access, then tap Download again';
            else if (!job && reason === 'nojni') s.dlNote = 'Downloads need Android';
          });
        }
        return true;
      }

      if (hit && hit.indexOf('album_') === 0) {
        var a = albumById(hit.slice(6));
        if (!a) return false;
        s.album = a.id;
        s.pdScroll = 0;
        return true;
      }

      if (hit && hit.indexOf('track_') === 0) {
        var items = viewItems(env, s) || [];
        var t = parseInt(hit.slice(6), 10);
        if (t >= 0 && t < items.length) {
          startQueue(env, s, items, t);
          return true;
        }
        return false;
      }

      return pageListInput(env, { stateKey: s.tab === 'pd' ? 'pdScroll' : 'scrollY' });
    });
  },

  render(ctx, env) {
    if (!env.audio && !hasJni(env, 'audio')) {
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

    // System interruptions can resume the native transport while our cached
    // state still says paused. Reconcile before deciding whether to poll again.
    if (env.audio) player.poll(env);
    var st = musicStatus(env);
    var cur = st ? player.current(env) : null;
    var playing = !!(st && st.playing);
    var buffering = !!(st && st.buffering);

    // Poll position while playing and on screen; service.jobs does the same
    // in the background, and poll() itself advances at the end of a track.
    if (playing) {
      if (!env.audio) player.poll(env);
      env.timer(1000);
    }
    if (buffering) env.timer(500);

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
    var position = st ? st.position : 0;
    var totalMs = (st && st.duration > 0) ? st.duration : (cur && cur.secs ? cur.secs * 1000 : 1);
    var barX = PAD;
    var barW = W - PAD * 2;
    var barH = 8;
    ctx.strokeRect(barX, y, barW, barH);
    var fill = Math.floor(barW * position / totalMs);
    if (fill > 0) ctx.fillRect(barX, y, Math.min(fill, barW), barH);
    y += barH + GAP;

    // Time (or the stream state)
    ctx.setFont(FONT.small);
    var streamErr = null;
    if (st && st.error && !playing && !buffering) {
      streamErr = cur && cur.stream ? 'Stream failed - check your connection' : 'Error: ' + st.error;
    }
    var leftTxt = buffering ? 'Buffering...' : (streamErr || formatMs(position));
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
    drawIconButton(ctx, env, playing ? 'pause' : 'play', btnX + btnW + spacing, y, btnW, btnH, 'playpause', { filled: true });
    drawIconButton(ctx, env, 'skip_next', btnX + (btnW + spacing) * 2, y, btnW, btnH, 'next');
    y += btnH + GAP * 2;

    // Separator
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    if (s.tab === 'pd') renderPublicDomain(ctx, env, s, y);
    else renderLibrary(ctx, env, s, y);
  },

  // Playback is the player's, not ours: leaving the app keeps it going.
  destroy(env) {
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
  renderTrackList(ctx, env, s, y, files, 'scrollY', 'local');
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
    var ps = musicStatus(env);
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
        var playingHere = ps && ps.queueKey === 'pd:' + a.id && ps.playing;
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
  // Download button right of the title: Download / Cancel 12/31 / Downloaded.
  var dst = download.albumStatus(env, album);
  var running = dst.job && dst.job.state === 'running';
  var dlLabel = running ? 'Cancel ' + (dst.job.detail || '')
              : dst.downloaded >= dst.total ? 'Downloaded'
              : dst.downloaded > 0 ? 'Download ' + (dst.total - dst.downloaded)
              : 'Download';
  ctx.setFont(FONT.body);
  var dlW = buttonWidth(ctx, dlLabel) + GAP * 2;
  var dlX = W - PAD - dlW;
  if (dst.downloaded >= dst.total && !running) {
    ctx.fillText(dlLabel, dlX + GAP, y + Math.floor((hdrH - FONT.body) / 2));   // done: plain text
  } else {
    drawButton(ctx, env, dlLabel, dlX, y, dlW, hdrH, 'dl_album', { filled: running });
  }
  if (running) env.timer(2000);   // repaint as service.jobs advances the count
  ctx.setFont(FONT.label);
  var tx = PAD + backW + GAP;
  ctx.fillText(truncateText(ctx, album.composer + ': ' + album.title, dlX - GAP - tx), tx, y + Math.floor((hdrH - FONT.label) / 2));
  y += hdrH + GAP;
  if (s.dlNote) {
    ctx.setFont(FONT.small);
    ctx.fillText(truncateText(ctx, s.dlNote, W - PAD * 2), PAD, y);
    y += FONT.small + GAP;
  }

  renderTrackList(ctx, env, s, y, albumTracks(env, album), 'pdScroll', 'pd:' + album.id);
}

// Paged track rows shared by both tabs. `key` names this list; when it is the
// one the player is playing from, the ">" marker lands here.
function renderTrackList(ctx, env, s, y, items, stateKey, key) {
  var W = env.w, H = env.h;
  var ps = musicStatus(env);
  var activeIdx = (ps && ps.queueKey === key) ? ps.index : -1;
  var rowH = uiTouchSize(env, Math.max(48, FONT.body + GAP * 2));
  pageList(ctx, env, {
    items: items.length, y: y, h: H - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: stateKey,
    managed: true,
    renderItem: function(i, ix, iy, iw) {
      var f = items[i];
      var wid = 'track_' + i;
      var pressed = env.input.pressed === wid;
      var active = i === activeIdx;

      if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }

      var durW = 0;
      if (f.secs) {
        ctx.setFont(FONT.small);
        var d = formatSec(f.secs);
        durW = ctx.measureText(d).width + GAP;
        ctx.fillText(d, ix + iw - GAP - durW + GAP, iy + Math.floor((rowH - FONT.small) / 2));
      }
      if (f.local) {   // filled dot = playable offline
        ctx.fillCircle(ix + iw - GAP - durW - 6, iy + Math.floor(rowH / 2), 4);
        durW += 16;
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
