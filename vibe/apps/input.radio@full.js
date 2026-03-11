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
    });
    // Load top stations on first launch
    if (env.state.stations.length === 0) {
      fetchStations(env, '');
    }
  },

  render(ctx, env) {
    var s = env.state;
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (handleBack(env)) return;
    var y = drawHeader(ctx, env, 'Radio');

    // Search field
    var fieldH = 32;
    var fieldW = W - PAD * 2;

    // Handle typing when editing
    if (s.editing) {
      var k = env.input.key;
      var t = env.input.text;
      if (k === 'Backspace') {
        s.query = s.query.slice(0, -1);
      } else if (k === 'Enter') {
        s.editing = false;
        s.scrollY = 0;
        fetchStations(env, s.query);
      } else if (k === 'Escape') {
        s.editing = false;
      } else if (t && t.length === 1) {
        s.query += t;
      }
    } else {
      var k = env.input.key;
      if (k === 's') {
        s.editing = true;
      } else if (k === 'p') {
        // Toggle play/stop
        if (s.playing) {
          env.radio.stop();
          s.playing = false;
        } else if (s.current != null && s.stations[s.current]) {
          env.radio.play(s.stations[s.current].url);
          s.playing = true;
        }
      }
    }

    drawTextField(ctx, env, s.query, PAD, y, fieldW - 80 - GAP, fieldH, 'search_field', {
      focused: s.editing,
      placeholder: 'Search stations...'
    });

    if (env.input.hit === 'search_field') {
      s.editing = true;
      env.timer(500);
    }

    drawButton(ctx, env, 'Go', W - PAD - 80, y, 80, fieldH, 'search_btn');
    if (env.input.hit === 'search_btn') {
      s.editing = false;
      s.scrollY = 0;
      fetchStations(env, s.query);
    }
    y += fieldH + GAP;

    // Status line
    ctx.setFont(FONT.small);
    if (s.loading) {
      ctx.fillText('Loading...', PAD, y);
      y += 20;
    } else if (s.error) {
      ctx.fillText('Error: ' + s.error, PAD, y);
      y += 20;
    } else {
      var info = s.stations.length + ' stations';
      if (s.playing && s.current != null && s.stations[s.current]) {
        info = 'Playing: ' + s.stations[s.current].name;
      }
      ctx.fillText(truncateText(ctx, info, W - PAD * 2), PAD, y);
      y += 20;
    }

    // Station list
    var rowH = 52;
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
        var isCurrent = s.current === i && s.playing;

        // Highlight current playing station
        if (isCurrent) {
          ctx.fillRect(x, iy, w, rowH - 4);
          ctx.setColor('#FFFFFF');
        }

        // Station name
        ctx.setFont(FONT.body);
        var name = truncateText(ctx, st.name, w - GAP * 2);
        ctx.fillText(name, x + GAP, iy + 6);

        // Tags / country
        ctx.setFont(FONT.small);
        var meta = '';
        if (st.country) meta += st.country;
        if (st.tags) meta += (meta ? ' - ' : '') + st.tags;
        if (meta) {
          ctx.fillText(truncateText(ctx, meta, w - GAP * 2), x + GAP, iy + 28);
        }

        if (isCurrent) ctx.setColor('#000000');

        // Separator
        if (!isCurrent) {
          ctx.fillRect(x + GAP, iy + rowH - 4, w - GAP * 2, 1);
        }

        env.hitZone(x, iy, w, rowH, id);

        if (env.input.hit === id) {
          // Tapped a station — play it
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
