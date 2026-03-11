export default {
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
    });
    if (env.state.stations.length === 0) {
      fetchStations(env, '');
    }
    // Sync volume to C side
    env.radio.setVolume(env.state.volume / 100);
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (handleBack(env)) return;
    var y = drawHeader(ctx, env, 'Radio');

    // --- Input handling (non-editing mode) ---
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

    // --- Search bar ---
    var fieldH = 32;
    drawTextField(ctx, env, s.query, PAD, y, W - PAD * 2 - 80 - GAP, fieldH, 'search_field', {
      focused: s.editing,
      placeholder: 'Search stations...'
    });
    drawButton(ctx, env, 'Go', W - PAD - 80, y, 80, fieldH, 'search_btn');
    y += fieldH + GAP;

    // --- Now Playing panel ---
    var panelH = 0;
    if (s.current != null && s.stations[s.current]) {
      var st = s.stations[s.current];
      var panelY = y;
      panelH = 120;

      ctx.strokeRect(PAD, panelY, W - PAD * 2, panelH);
      var px = PAD + GAP;
      var pw = W - PAD * 2 - GAP * 2;
      var py = panelY + GAP;

      // Station name
      ctx.setFont(FONT.title);
      var icon = s.playing ? '>> ' : '|| ';
      var nameStr = icon + truncateText(ctx, st.name, pw - ctx.measureText(icon).width);
      ctx.fillText(nameStr, px, py);
      py += 24;

      // Meta line
      ctx.setFont(FONT.small);
      var meta = '';
      if (st.country) meta += st.country;
      if (st.tags) meta += (meta ? ' - ' : '') + st.tags;
      if (st.codec) meta += (meta ? ' | ' : '') + st.codec;
      if (meta) ctx.fillText(truncateText(ctx, meta, pw), px, py);
      py += 20;

      // Transport controls:  [<<]  [ PLAY/STOP ]  [>>]
      var btnW = 60;
      var bigBtnW = 120;
      var totalW = btnW * 2 + bigBtnW + GAP * 2;
      var bx = PAD + Math.floor((W - PAD * 2 - totalW) / 2);

      drawButton(ctx, env, '<<', bx, py, btnW, 28, 'btn_prev');
      bx += btnW + GAP;
      drawButton(ctx, env, s.playing ? '[ STOP ]' : '[ PLAY ]', bx, py, bigBtnW, 28, 'btn_play', { filled: s.playing });
      bx += bigBtnW + GAP;
      drawButton(ctx, env, '>>', bx, py, btnW, 28, 'btn_next');
      py += 32;

      // Volume bar:  [-]  ████████░░░░  80%  [+]
      var volBtnW = 36;
      var volLabelW = 40;
      var volBarX = PAD + volBtnW + GAP;
      var volBarW = W - PAD * 2 - volBtnW * 2 - GAP * 2 - volLabelW - GAP;
      var volY = py;

      drawButton(ctx, env, '-', PAD, volY, volBtnW, 22, 'btn_vol_down');

      // Volume bar background
      ctx.strokeRect(volBarX, volY + 4, volBarW, 14);
      // Filled portion
      var fillW = Math.floor(volBarW * s.volume / 100);
      if (fillW > 0) ctx.fillRect(volBarX + 1, volY + 5, fillW - 2, 12);

      // Volume label
      ctx.setFont(FONT.small);
      var volStr = s.volume + '%';
      ctx.fillText(volStr, volBarX + volBarW + GAP, volY + 2);

      drawButton(ctx, env, '+', W - PAD - volBtnW, volY, volBtnW, 22, 'btn_vol_up');

      y += panelH + GAP;
    }

    // --- Status line ---
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    if (s.loading) {
      ctx.fillText('Loading...', PAD, y);
    } else if (s.error) {
      ctx.fillText('Error: ' + s.error, PAD, y);
    } else {
      ctx.fillText(s.stations.length + ' stations', PAD, y);
    }
    // Keyboard hints
    var hints = 'p:play  n/b:skip  +/-:vol  s:search';
    ctx.setFont(FONT.label);
    var hm = ctx.measureText(hints);
    ctx.fillText(hints, W - PAD - hm.width, y);

    y += 18;
    ctx.fillRect(PAD, y, W - PAD * 2, 1);
    y += 1 + GAP;

    // --- Station list ---
    var rowH = 48;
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

        // Highlight current station
        if (isCurrent) {
          ctx.fillRect(x, iy, w, rowH - 2);
          ctx.setColor('#FFFFFF');
        }

        // Playing indicator + name
        ctx.setFont(FONT.body);
        var prefix = (isCurrent && s.playing) ? '>> ' : (isCurrent ? '|| ' : '   ');
        var name = prefix + truncateText(ctx, st.name, w - GAP * 2 - ctx.measureText(prefix).width);
        ctx.fillText(name, x + GAP, iy + 4);

        // Tags / country
        ctx.setFont(FONT.small);
        var meta = '';
        if (st.country) meta += st.country;
        if (st.tags) meta += (meta ? ' - ' : '') + st.tags;
        if (meta) {
          ctx.fillText(truncateText(ctx, '   ' + meta, w - GAP * 2), x + GAP, iy + 24);
        }

        if (isCurrent) ctx.setColor('#000000');

        // Separator
        if (!isCurrent) {
          ctx.fillRect(x + GAP, iy + rowH - 2, w - GAP * 2, 1);
        }

        env.hitZone(x, iy, w, rowH, id);

        if (env.input.hit === id) {
          if (s.current === i && s.playing) {
            env.radio.stop();
            s.playing = false;
          } else {
            s.current = i;
            s.playing = true;
            env.radio.play(st.url);
          }
        }
      }
    });
  },

  destroy(env) {
    env.cancelTimers();
    env.radio.stop();
  }
};

function togglePlay(env, s) {
  if (s.playing) {
    env.radio.stop();
    s.playing = false;
  } else if (s.current != null && s.stations[s.current]) {
    env.radio.play(s.stations[s.current].url);
    s.playing = true;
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
  if (s.playing) {
    env.radio.play(s.stations[next].url);
  }
}

function adjustVolume(env, s, delta) {
  s.volume = Math.max(0, Math.min(100, s.volume + delta));
  env.radio.setVolume(s.volume / 100);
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
