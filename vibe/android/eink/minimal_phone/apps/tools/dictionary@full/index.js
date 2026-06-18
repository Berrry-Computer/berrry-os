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

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var w = env.w;
    var h = env.h;
    var s = env.state;

    if (handleBack(env)) return;
    var y = drawHeader(ctx, env, 'Dictionary');
    y += GAP;

    var fieldH = uiTouchSize(env, 64, { min: 60, max: 82 });
    var searchField = inputField(ctx, env, s, 'query', {
      id: 'search',
      focusKey: 'searchFocus',
      x: PAD,
      y: y,
      w: w - PAD * 2,
      h: fieldH,
      lineWidth: uiControlStroke(env),
      focusLineWidth: uiSize(RULE, env, { min: RULE, max: RULE + 2 }),
      hideOnSubmit: true,
      placeholder: 'Type word, press Enter...'
    });
    if (searchField.changed) s.scroll = 0;
    if (searchField.submitted && s.query.trim()) {
      selectWord(env, s.query.trim());
      return;
    }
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
      scrollList(ctx, env, {
        items: s.history.length, y: y, h: h - y - PAD, rowH: rowH, stateKey: 'scroll',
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

      for (var i = 0; i < s.history.length; i++) {
        if (env.input.hit === 'hist_' + i) {
          selectWord(env, s.history[i]);
          return;
        }
      }
    } else {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Type a word and press Enter', y + 60, w);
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
