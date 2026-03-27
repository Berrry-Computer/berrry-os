module.exports = {
  name: 'Radio',

  init(env) {
    initState(env, {
      stations: [],
      loading: false,
      playing: false,
      current: null,
      scrollY: 0,
      query: '',
      editing: false,
      error: null,
      volume: 80,
      _playerHandle: -1,
    });
    if (env.state.stations.length === 0) {
      fetchStations(env, '');
    }
    // Handle is not valid across restarts — reset it
    env.state._playerHandle = -1;
    if (env.state.playing) {
      // Was playing before restart — player is gone, mark stopped
      env.state.playing = false;
    }
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (handleBack(env)) return;
    var y = drawHeader(ctx, env, 'Radio');

    // --- Input handling ---
    if (!s.editing) {
      var k = env.input.key;
      if (k === 's') { s.editing = true; }
      else if (k === 'p') { togglePlay(env, s); }
      else if (k === 'n') { skipStation(env, s, 1); }
      else if (k === 'b') { skipStation(env, s, -1); }
      else if (k === '-' || k === 'ArrowDown') { adjustVolume(env, s, -10); }
      else if (k === '=' || k === '+' || k === 'ArrowUp') { adjustVolume(env, s, 10); }
    } else {
      var k = env.input.key;
      var t = env.input.text;
      if (k === 'Backspace') { s.query = s.query.slice(0, -1); }
      else if (k === 'Enter') { s.editing = false; s.scrollY = 0; fetchStations(env, s.query); }
      else if (k === 'Escape') { s.editing = false; }
      else if (t && t.length === 1) { s.query += t; }
    }

    // --- Hit zone actions ---
    if (env.input.hit === 'search_field') { s.editing = true; env.timer(500); }
    if (env.input.hit === 'search_btn') { s.editing = false; s.scrollY = 0; fetchStations(env, s.query); }
    if (env.input.hit === 'btn_play') { togglePlay(env, s); }
    if (env.input.hit === 'btn_prev') { skipStation(env, s, -1); }
    if (env.input.hit === 'btn_next') { skipStation(env, s, 1); }
    if (env.input.hit === 'btn_vol_down') { adjustVolume(env, s, -10); }
    if (env.input.hit === 'btn_vol_up') { adjustVolume(env, s, 10); }
    if (env.input.hit === 'clear_search') { s.query = ''; }

    // --- Search bar ---
    var fieldH = 36;
    var goW = 72;
    var clearW = (s.query.length > 0 && !s.editing) ? 36 : 0;
    var fieldW = W - PAD * 2 - goW - GAP - (clearW ? clearW + GAP : 0);

    drawTextField(ctx, env, s.query, PAD, y, fieldW, fieldH, 'search_field', {
      focused: s.editing,
      placeholder: 'Search stations...'
    });

    var bx = PAD + fieldW + GAP;
    if (clearW) {
      drawIconButton(ctx, env, 'close', bx, y, clearW, fieldH, 'clear_search');
      bx += clearW + GAP;
    }
    drawButton(ctx, env, 'Go', bx, y, goW, fieldH, 'search_btn');
    y += fieldH + PAD;

    // --- Now Playing panel ---
    if (s.current != null && s.stations[s.current]) {
      var st = s.stations[s.current];
      var panelX = PAD;
      var panelW = W - PAD * 2;
      var panelY = y;
      var panelH = 164;
      var px = panelX + PAD;
      var pw = panelW - PAD * 2;

      // 3px border
      ctx.fillRect(panelX, panelY, panelW, 3);
      ctx.fillRect(panelX, panelY + panelH - 3, panelW, 3);
      ctx.fillRect(panelX, panelY, 3, panelH);
      ctx.fillRect(panelX + panelW - 3, panelY, 3, panelH);

      var py = panelY + PAD;

      // Station name — large
      ctx.setFont(FONT.title);
      var nameStr = truncateText(ctx, st.name, pw);
      ctx.fillText(nameStr, px, py);
      py += 28;

      // Meta line
      ctx.setFont(FONT.small);
      var meta = '';
      if (st.country) meta += st.country;
      if (st.tags) meta += (meta ? ' - ' : '') + st.tags;
      if (st.codec) meta += (meta ? ' | ' : '') + st.codec;
      if (meta) ctx.fillText(truncateText(ctx, meta, pw), px, py);
      py += 24;

      // Transport controls — big buttons
      var btnH = 44;
      var skipW = 72;
      var playW = 140;
      var totalW = skipW * 2 + playW + GAP * 2;
      var tbx = panelX + Math.floor((panelW - totalW) / 2);

      drawIconButton(ctx, env, 'skip_prev', tbx, py, skipW, btnH, 'btn_prev');
      tbx += skipW + GAP;
      drawButton(ctx, env, s.playing ? 'STOP' : 'PLAY', tbx, py, playW, btnH, 'btn_play', { filled: s.playing });
      tbx += playW + GAP;
      drawIconButton(ctx, env, 'skip_next', tbx, py, skipW, btnH, 'btn_next');
      py += btnH + GAP + 4;

      // Volume — segmented blocks
      var volBtnS = 44;
      var volLabelW = 44;
      var volBarX = panelX + PAD + volBtnS + GAP;
      var volBarW = panelW - PAD * 2 - volBtnS * 2 - GAP * 2 - volLabelW - GAP;
      var volH = 24;

      drawIconButton(ctx, env, 'minus', panelX + PAD, py, volBtnS, volH, 'btn_vol_down');

      // 10 segmented blocks
      var blocks = 10;
      var blockGap = 3;
      var blockW = Math.floor((volBarW - blockGap * (blocks - 1)) / blocks);
      var filledBlocks = Math.round(s.volume / 10);

      for (var bi = 0; bi < blocks; bi++) {
        var bbx = volBarX + bi * (blockW + blockGap);
        if (bi < filledBlocks) {
          ctx.fillRect(bbx, py + 2, blockW, volH - 4);
        } else {
          ctx.strokeRect(bbx, py + 2, blockW, volH - 4);
        }
      }

      // Volume label
      ctx.setFont(FONT.small);
      var volStr = s.volume + '%';
      var vm = ctx.measureText(volStr);
      ctx.fillText(volStr, volBarX + volBarW + GAP, py + Math.floor((volH - vm.height) / 2));

      drawIconButton(ctx, env, 'plus', panelX + panelW - PAD - volBtnS, py, volBtnS, volH, 'btn_vol_up');

      y += panelH + GAP;
    }

    // --- Status / loading ---
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    if (s.loading) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Loading stations...', y, W);
      y += 22;
    } else if (s.error) {
      ctx.fillText('Error: ' + s.error, PAD, y);
      y += 18;
    } else {
      ctx.fillText(s.stations.length + ' stations', PAD, y);
      y += 18;
    }
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP;

    // --- Station list ---
    var rowH = 56;
    var listH = H - y - PAD;

    scrollList(ctx, env, {
      items: s.stations,
      y: y,
      h: listH,
      rowH: rowH,
      stateKey: 'scrollY',
      renderItem: function(i, x, iy, w) {
        var st = s.stations[i];
        var id = 'st_' + i;
        var isCurrent = s.current === i;
        var isPlaying = isCurrent && s.playing;

        // Highlight current station
        if (isCurrent) {
          ctx.fillRect(x, iy, w, rowH - 2);
          ctx.setColor('#FFFFFF');
        }

        // Station name
        ctx.setFont(FONT.body);
        var playIcon = isPlaying ? '>>  ' : '';
        var maxNameW = w - GAP * 2 - (playIcon ? ctx.measureText(playIcon).width : 0);
        var name = playIcon + truncateText(ctx, st.name, maxNameW);
        ctx.fillText(name, x + GAP, iy + 8);

        // Tags / country
        ctx.setFont(FONT.small);
        var meta = '';
        if (st.country) meta += st.country;
        if (st.tags) meta += (meta ? ' - ' : '') + st.tags;
        if (meta) {
          ctx.fillText(truncateText(ctx, meta, w - GAP * 2), x + GAP, iy + 30);
        }

        if (isCurrent) ctx.setColor('#000000');

        // Separator
        if (!isCurrent) {
          ctx.fillRect(x + GAP, iy + rowH - 2, w - GAP * 2, 1);
        }

        env.hitZone(x, iy, w, rowH, id);

        if (env.input.hit === id) {
          if (isCurrent && s.playing) {
            radioStop(env);
          } else {
            s.current = i;
            radioPlay(env, st.url);
          }
        }
      }
    });
  },

  destroy(env) {
    env.cancelTimers();
    radioStop(env);
  }
};

// --- Radio via JNI bridge (replaces C radio.c) ---

function radioPlay(env, url) {
  var s = env.state;

  // Stop existing player first
  if (s._playerHandle > 0) {
    radioStop(env);
  }

  s.playing = true;
  env.log('Radio: playing ' + url);

  // new MediaPlayer()
  env.jni.findClass('android/media/MediaPlayer', function(err, mpClass) {
    if (err) { env.log('Radio err: ' + err); s.playing = false; return; }

    env.jni.newObject(mpClass, '()V', [], function(err, mp) {
      env.jni.release(mpClass);
      if (err) { env.log('Radio err: ' + err); s.playing = false; return; }

      // setDataSource(url)
      env.jni.call(mp, 'setDataSource', '(Ljava/lang/String;)V', [url], function(err) {
        if (err) {
          env.log('Radio setDataSource err: ' + err);
          env.jni.call(mp, 'release', '()V', [], function() { env.jni.release(mp); });
          s.playing = false;
          return;
        }

        // setAudioStreamType(STREAM_MUSIC = 3)
        env.jni.call(mp, 'setAudioStreamType', '(I)V', [3], function(err) {
          // prepare() — blocking on worker thread, that's fine since JNI bridge is async
          env.jni.call(mp, 'prepare', '()V', [], function(err) {
            if (err) {
              env.log('Radio prepare err: ' + err);
              env.jni.call(mp, 'release', '()V', [], function() { env.jni.release(mp); });
              s.playing = false;
              return;
            }

            // start()
            env.jni.call(mp, 'start', '()V', [], function(err) {
              if (err) {
                env.log('Radio start err: ' + err);
                env.jni.call(mp, 'release', '()V', [], function() { env.jni.release(mp); });
                s.playing = false;
                return;
              }

              s._playerHandle = mp;
              s.playing = true;

              // Apply volume
              var vol = s.volume / 100;
              env.jni.call(mp, 'setVolume', '(FF)V', [vol, vol], function() {});
            });
          });
        });
      });
    });
  });
}

function radioStop(env) {
  var s = env.state;
  s.playing = false;

  if (s._playerHandle > 0) {
    var mp = s._playerHandle;
    s._playerHandle = -1;

    env.jni.call(mp, 'stop', '()V', [], function(err) {
      env.jni.call(mp, 'release', '()V', [], function(err) {
        env.jni.release(mp);
      });
    });
  }
}

function radioSetVolume(env, vol) {
  var s = env.state;
  if (s._playerHandle > 0) {
    env.jni.call(s._playerHandle, 'setVolume', '(FF)V', [vol, vol], function() {});
  }
}

function togglePlay(env, s) {
  if (s.playing) {
    radioStop(env);
  } else if (s.current != null && s.stations[s.current]) {
    radioPlay(env, s.stations[s.current].url);
  }
}

function skipStation(env, s, dir) {
  if (s.stations.length === 0) return;
  var next;
  if (s.current == null) {
    next = dir > 0 ? 0 : s.stations.length - 1;
  } else {
    next = s.current + dir;
    if (next < 0) next = s.stations.length - 1;
    if (next >= s.stations.length) next = 0;
  }
  s.current = next;
  radioPlay(env, s.stations[next].url);
}

function adjustVolume(env, s, delta) {
  s.volume = Math.max(0, Math.min(100, s.volume + delta));
  radioSetVolume(env, s.volume / 100);
}

function fetchStations(env, query) {
  var s = env.state;
  s.loading = true;
  s.error = null;

  var base = 'https://de1.api.radio-browser.info/json/stations/search';
  var params = '?limit=50&order=clickcount&reverse=true&hidebroken=true';
  if (query && query.length > 0) {
    params += '&name=' + encodeURIComponent(query);
  } else {
    params += '&countrycode=US';
  }

  env.http(base + params, function(resp) {
    s.loading = false;
    if (resp.error) {
      s.error = resp.error;
      return;
    }
    try {
      var data = resp.json || JSON.parse(resp.body);
      s.stations = [];
      for (var i = 0; i < data.length; i++) {
        var d = data[i];
        if (d.url_resolved || d.url) {
          s.stations.push({
            name: d.name || 'Unknown',
            url: d.url_resolved || d.url,
            tags: (d.tags || '').split(',').slice(0, 3).join(', '),
            country: d.country || '',
            codec: d.codec || ''
          });
        }
      }
    } catch(e) {
      s.error = 'Parse error';
    }
  });
}
