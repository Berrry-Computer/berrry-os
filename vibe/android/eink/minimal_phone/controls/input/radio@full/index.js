var android = require('./_android.js');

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
    // Handle not valid across restarts
    env.state._playerHandle = -1;
    if (env.state.playing) env.state.playing = false;
    env.state.buffering = false;

    // Refetch if empty, or if a previously cached list still contains
    // http:// streams (unplayable — Android blocks cleartext).
    var stale = env.state.stations.length === 0;
    for (var i = 0; i < env.state.stations.length && !stale; i++) {
      if ((env.state.stations[i].url || '').indexOf('https:') !== 0) stale = true;
    }
    if (stale) fetchStations(env, '');
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (handleBack(env)) return;
    var y = drawHeader(ctx, env, 'RADIO');

    // --- Input handling ---
    if (!s.editing) {
      var k = env.input.key;
      if (k === 's') { s.editing = true; }
      else if (k === 'p') { togglePlay(env, s); }
      else if (k === 'n') { skipStation(env, s, 1); }
      else if (k === 'b') { skipStation(env, s, -1); }
      // Arrows are reserved for list scrolling (scrollList wires them up)
      else if (k === '-') { adjustVolume(env, s, -10); }
      else if (k === '=' || k === '+') { adjustVolume(env, s, 10); }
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
    var fieldH = 48;
    var goW = 72;
    var clearW = (s.query.length > 0 && !s.editing) ? 48 : 0;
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
      var px = panelX + PAD;
      var pw = panelW - PAD * 2;
      var btnH = 48;
      var volH = 48;
      // PAD + title + meta + transport + gap + volume + PAD
      var panelH = PAD + 28 + 24 + btnH + GAP + volH + PAD;

      ctx.setLineWidth(RULE);
      ctx.strokeRect(panelX, panelY, panelW, panelH);
      ctx.setLineWidth(1);

      var py = panelY + PAD;

      ctx.setFont(FONT.title);
      ctx.fillText(truncateText(ctx, st.name, pw), px, py);
      py += 28;

      ctx.setFont(FONT.small);
      var meta = '';
      if (st.cc || st.country) meta += st.cc || st.country;
      if (st.tags) meta += (meta ? ' - ' : '') + st.tags;
      if (st.codec) meta += (meta ? ' | ' : '') + st.codec;
      if (meta) ctx.fillText(truncateText(ctx, meta, pw), px, py);
      py += 24;

      var skipW = 72;
      var playW = 140;
      var totalW = skipW * 2 + playW + GAP * 2;
      var tbx = panelX + Math.floor((panelW - totalW) / 2);

      drawIconButton(ctx, env, 'skip_prev', tbx, py, skipW, btnH, 'btn_prev');
      tbx += skipW + GAP;
      var playLabel = s.buffering ? '...' : (s.playing ? 'STOP' : 'PLAY');
      drawButton(ctx, env, playLabel, tbx, py, playW, btnH, 'btn_play', { filled: s.playing });
      tbx += playW + GAP;
      if (s.buffering) env.timer(500);
      drawIconButton(ctx, env, 'skip_next', tbx, py, skipW, btnH, 'btn_next');
      py += btnH + GAP;

      var volBtnW = 56;
      var volLabelW = 44;
      var volBarX = panelX + PAD + volBtnW + GAP;
      var volBarW = panelW - PAD * 2 - volBtnW * 2 - GAP * 2 - volLabelW - GAP;

      drawIconButton(ctx, env, 'minus', panelX + PAD, py, volBtnW, volH, 'btn_vol_down');

      var blocks = 10;
      var blockGap = 3;
      var blockW = Math.floor((volBarW - blockGap * (blocks - 1)) / blocks);
      var filledBlocks = Math.round(s.volume / 10);
      var barH = 20;
      var barY = py + Math.floor((volH - barH) / 2);

      for (var bi = 0; bi < blocks; bi++) {
        var bbx = volBarX + bi * (blockW + blockGap);
        if (bi < filledBlocks) {
          ctx.fillRect(bbx, barY, blockW, barH);
        } else {
          ctx.strokeRect(bbx, barY, blockW, barH);
        }
      }

      ctx.setFont(FONT.small);
      var volStr = s.volume + '%';
      var vm = ctx.measureText(volStr);
      ctx.fillText(volStr, volBarX + volBarW + GAP, py + Math.floor((volH - vm.height) / 2));

      drawIconButton(ctx, env, 'plus', panelX + panelW - PAD - volBtnW, py, volBtnW, volH, 'btn_vol_up');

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
      ctx.fillText(truncateText(ctx, 'Error: ' + s.error, W - PAD * 2), PAD, y);
      y += 18;
    } else if (s.buffering) {
      ctx.fillText('Connecting...', PAD, y);
      y += 18;
    } else {
      ctx.fillText(s.stations.length + ' stations', PAD, y);
      y += 18;
    }
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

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

        if (isCurrent) {
          ctx.fillRect(x, iy, w, rowH - 2);
          ctx.setColor('#FFFFFF');
        }

        ctx.setFont(FONT.body);
        var playIcon = isPlaying ? '>>  ' : '';
        var maxNameW = w - GAP * 2 - (playIcon ? ctx.measureText(playIcon).width : 0);
        var name = playIcon + truncateText(ctx, st.name, maxNameW);
        ctx.fillText(name, x + GAP, iy + 8);

        ctx.setFont(FONT.small);
        var meta = '';
        if (st.cc || st.country) meta += st.cc || st.country;
        if (st.tags) meta += (meta ? ' - ' : '') + st.tags;
        if (meta) {
          ctx.fillText(truncateText(ctx, meta, w - GAP * 2), x + GAP, iy + 30);
        }

        if (isCurrent) ctx.setColor('#000000');

        if (!isCurrent) {
          ctx.fillRect(x + GAP, iy + rowH - RULE, w - GAP * 2, RULE);
        }

        env.hitZone(x, iy, w, rowH, id);

        if (env.input.hit === id) {
          if (isCurrent && s.playing) {
            android.radioStop(env, s);
          } else {
            s.current = i;
            playStation(env, s, st.url);
          }
        }
      }
    });
  },

  destroy(env) {
    env.cancelTimers();
    android.radioStop(env, env.state);
  }
};

function playStation(env, s, url) {
  s.error = null;
  android.radioPlay(env, s, url, function(err) {
    if (err) {
      // Strip java exception prefix for a readable one-liner
      s.error = err.replace(/^.*Exception:?\s*/, '').slice(0, 80) || 'stream failed';
    }
  });
}

function togglePlay(env, s) {
  if (s.playing) {
    android.radioStop(env, s);
  } else if (s.current != null && s.stations[s.current]) {
    playStation(env, s, s.stations[s.current].url);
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
  playStation(env, s, s.stations[next].url);
}

function adjustVolume(env, s, delta) {
  s.volume = Math.max(0, Math.min(100, s.volume + delta));
  android.radioSetVolume(env, s, s.volume / 100);
}

function fetchStations(env, query) {
  var s = env.state;
  s.loading = true;
  s.error = null;

  var base = 'https://de1.api.radio-browser.info/json/stations/search';
  // is_https: cleartext http is blocked by Android (targetSdk 28, no
  // usesCleartextTraffic) — only https streams can actually play.
  var params = '?limit=50&order=clickcount&reverse=true&hidebroken=true&is_https=true';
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
            cc: d.countrycode || '',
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
