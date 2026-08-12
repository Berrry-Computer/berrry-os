module.exports = {
  name: 'app.dictionary',
  params: {},

  init(env) {
    initState(env, {
      query: '',
      searchFocus: 'search',
      history: [],
      scroll: 0
    });
  },

  // Input is handled here; render() is draw-only. History row ids index
  // env.state.history, which this handler can read directly.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var hit = (env.input || {}).hit;

      var field = fieldInput(env, s, 'query', {
        id: 'search', focusKey: 'searchFocus', hideOnSubmit: true
      });
      if (field.changed) s.scroll = 0;
      if (field.submitted && s.query.trim()) { selectWord(env, s.query.trim()); return true; }

      if (hit && hit.indexOf('hist_') === 0) {
        var word = (s.history || [])[parseInt(hit.slice(5), 10)];
        if (!word) return false;
        selectWord(env, word);
        return true;
      }

      return pageListInput(env, { stateKey: 'scroll' }).changed || field.changed;
    });
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var w = env.w;
    var h = env.h;
    var s = env.state;

    var y = drawHeader(ctx, env, 'Dictionary');
    y += GAP;

    var fieldH = uiTouchSize(env, 64, { min: 60, max: 82 });
    inputField(ctx, env, s, 'query', {
      id: 'search',
      focusKey: 'searchFocus',
      managed: true,
      x: PAD,
      y: y,
      w: w - PAD * 2,
      h: fieldH,
      lineWidth: uiControlStroke(env),
      focusLineWidth: uiSize(RULE, env, { min: RULE, max: RULE + 2 }),
      hideOnSubmit: true,
      placeholder: 'Type word, press Enter...'
    });
    y += fieldH + GAP * 2;

    // History
    if (s.history && s.history.length > 0) {
      ctx.setFont(FONT.small);
      ctx.fillText('RECENT', PAD, y);
      y += FONT.small + GAP;
      var ruleH = uiControlStroke(env);
      ctx.fillRect(PAD, y, w - PAD * 2, ruleH);
      y += ruleH + GAP;

      var rowH = uiTouchSize(env, 64, { min: 60, max: 84 });
      pageList(ctx, env, {
        items: s.history.length, y: y, h: h - y - GAP - uiPagerHeight(env), rowH: rowH, stateKey: 'scroll',
        managed: true,
        renderItem: function(i, ix, iy, iw) {
          var word = s.history[i];
          var wid = 'hist_' + i;
          var pressed = env.input.pressed === wid;
          if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }
          ctx.setFont(FONT.body);
          var tm = ctx.measureText(word);
          ctx.fillText(word, ix + GAP, iy + Math.floor((rowH - tm.height) / 2));
          if (pressed) ctx.setColor('#000000');
          env.hitZone(ix, iy, iw, rowH, wid);
          ctx.fillRect(ix, iy + rowH - ruleH, iw, ruleH);
        }
      });
    } else {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Type a word and press Enter', y + uiSize(60, env, { min: 60, max: 120 }), w);
    }
  },

  destroy(env) {
    env.cancelTimers();
    env.hideKeyboard();
  }
};

function selectWord(env, word) {
  env.state.query = word;
  env.state.searchFocus = null;
  env.hideKeyboard();
  var hist = env.state.history || [];
  var nh = [word];
  for (var i = 0; i < hist.length; i++) {
    if (hist[i] !== word) nh.push(hist[i]);
  }
  if (nh.length > 20) nh = nh.slice(0, 20);
  env.state.history = nh;
  env.navigate('view.dictionary@full()', { word: word });
}
