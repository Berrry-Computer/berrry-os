var _result = null;
var _fetching = false;
var _fetchError = null;

function lookupWord(env, word) {
  if (!word || _fetching) return;
  _fetching = true;
  _fetchError = null;
  _result = null;
  var url = 'https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word.toLowerCase().trim());
  env.http(url, {}, function(res) {
    _fetching = false;
    if (res.error) { _fetchError = res.error; return; }
    if (res.json && res.json.length > 0) {
      _result = res.json[0];
    } else {
      _fetchError = 'Word not found';
    }
  });
}

module.exports = {
  name: 'app.dictionary',
  params: {},

  init(env) {
    initState(env, {
      query: '',
      viewing: false,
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

    if (s.viewing) {
      renderDefinition(ctx, env, s, w, h);
      return;
    }

    if (handleBack(env)) return;
    var y = drawHeader(ctx, env, 'Dictionary');
    y += GAP;

    if (env.input.text && env.input.text.length === 1) {
      s.query += env.input.text;
      s.scroll = 0;
    }
    if (env.input.key === 'Backspace') {
      s.query = s.query.slice(0, -1);
      s.scroll = 0;
    }
    if (env.input.key === 'Enter' && s.query.trim()) {
      selectWord(env, s.query.trim());
      return;
    }

    drawTextField(ctx, env, s.query, PAD, y, w - PAD * 2, 48, 'search', { focused: true, placeholder: 'Type word, press Enter...' });
    y += 48 + GAP * 2;

    if (_fetching) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Looking up...', y + 40, w);
      env.timer(200);
      return;
    }
    if (_fetchError) {
      ctx.setFont(FONT.body);
      centerText(ctx, _fetchError, y + 40, w);
    }

    // History
    if (s.history && s.history.length > 0) {
      ctx.setFont(FONT.small);
      ctx.fillText('RECENT', PAD, y);
      y += FONT.small + GAP;
      ctx.fillRect(PAD, y, w - PAD * 2, RULE);
      y += RULE + GAP;

      var rowH = 48;
      scrollList(ctx, env, {
        items: s.history.length, y: y, h: h - y - PAD, rowH: rowH, stateKey: 'scroll',
        renderItem: function(i, ix, iy, iw) {
          var word = s.history[i];
          var wid = 'hist_' + i;
          var pressed = env.input.pressed === wid;
          if (pressed) { ctx.fillRect(ix, iy, iw, rowH); ctx.setColor('#FFFFFF'); }
          ctx.setFont(FONT.body);
          ctx.fillText(word, ix + GAP, iy + GAP + 4);
          if (pressed) ctx.setColor('#000000');
          env.hitZone(ix, iy, iw, rowH, wid);
          ctx.fillRect(ix, iy + rowH - RULE, iw, RULE);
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

  destroy(env) { env.cancelTimers(); }
};

function selectWord(env, word) {
  env.state.query = word;
  env.state.viewing = true;
  var hist = env.state.history || [];
  var nh = [word];
  for (var i = 0; i < hist.length; i++) {
    if (hist[i] !== word) nh.push(hist[i]);
  }
  if (nh.length > 20) nh = nh.slice(0, 20);
  env.state.history = nh;
  lookupWord(env, word);
}

function renderDefinition(ctx, env, s, w, h) {
  if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
    s.viewing = false;
    _result = null;
    _fetchError = null;
    return;
  }

  var y = drawHeader(ctx, env, 'Definition');
  y += GAP * 2;

  if (_fetching) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'Looking up "' + s.query + '"...', y + 40, w);
    env.timer(200);
    return;
  }

  if (_fetchError) {
    ctx.setFont(FONT.body);
    centerText(ctx, _fetchError, y + 40, w);
    ctx.setFont(FONT.small);
    centerText(ctx, 'Press Escape to go back', y + 80, w);
    return;
  }

  if (!_result) {
    ctx.setFont(FONT.body);
    centerText(ctx, 'No data', y + 40, w);
    return;
  }

  var entry = _result;
  var maxW = w - PAD * 2;

  // Word
  ctx.setFont(FONT.heading);
  ctx.fillText(entry.word, PAD, y);
  y += FONT.heading + GAP;

  // Phonetic
  if (entry.phonetic) {
    ctx.setFont(FONT.small);
    ctx.fillText(entry.phonetic, PAD, y);
    y += FONT.small + GAP;
  }

  ctx.fillRect(PAD, y, maxW, RULE);
  y += RULE + GAP * 2;

  // Scroll for definitions
  var sw = env.input.swipe;
  if (sw && sw.active) {
    if (sw.dir === 'up') s.defScroll = (s.defScroll || 0) + 40;
    if (sw.dir === 'down') s.defScroll = (s.defScroll || 0) - 40;
  }
  if (env.input.key === 'ArrowDown') s.defScroll = (s.defScroll || 0) + 30;
  if (env.input.key === 'ArrowUp') s.defScroll = (s.defScroll || 0) - 30;
  if (!s.defScroll) s.defScroll = 0;
  if (s.defScroll < 0) s.defScroll = 0;

  var contentTop = y;
  ctx.clip(0, contentTop, w, h - contentTop);
  var cy = contentTop - s.defScroll;

  var meanings = entry.meanings || [];
  for (var mi = 0; mi < meanings.length; mi++) {
    var meaning = meanings[mi];
    if (cy > h) break;

    ctx.setFont(FONT.body);
    ctx.setColor('#000000');
    ctx.fillText(meaning.partOfSpeech || '', PAD, cy);
    cy += FONT.body + GAP;

    var defs = meaning.definitions || [];
    for (var di = 0; di < defs.length && di < 4; di++) {
      if (cy > h + 100) break;
      var def = defs[di];
      ctx.setFont(FONT.body);
      cy = wrapText(ctx, (di + 1) + '. ' + def.definition, PAD + 10, cy, maxW - 10, FONT.body);
      cy += 4;

      if (def.example) {
        ctx.setFont(FONT.small);
        cy = wrapText(ctx, '"' + def.example + '"', PAD + 20, cy, maxW - 20, FONT.small);
        cy += 4;
      }
    }

    // Synonyms
    if (meaning.synonyms && meaning.synonyms.length > 0) {
      ctx.setFont(FONT.small);
      var synText = 'Syn: ' + meaning.synonyms.slice(0, 5).join(', ');
      cy = wrapText(ctx, synText, PAD, cy + 4, maxW, FONT.small);
    }

    cy += GAP * 2;
  }

  ctx.unclip();
}

function wrapText(ctx, text, x, y, maxW, fontSize) {
  var words = text.split(' ');
  var line = '';
  ctx.setFont(fontSize);
  for (var i = 0; i < words.length; i++) {
    var test = line ? line + ' ' + words[i] : words[i];
    var m = ctx.measureText(test);
    if (m.width > maxW && line) {
      ctx.fillText(line, x, y);
      y += fontSize + GAP;
      line = words[i];
    } else {
      line = test;
    }
  }
  if (line) {
    ctx.fillText(line, x, y);
    y += fontSize + 4;
  }
  return y;
}
