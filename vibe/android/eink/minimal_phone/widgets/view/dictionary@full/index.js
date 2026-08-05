var _result = null;
var _fetching = false;
var _fetchError = null;
var _loadedWord = '';

function lookupWord(env, word) {
  word = (word || '').toLowerCase().trim();
  if (!word || _fetching) return;
  _fetching = true;
  _fetchError = null;
  _result = null;
  _loadedWord = word;
  var url = 'https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(word);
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
  name: 'view.dictionary',

  init(env) {
    var p = env.params || {};
    initState(env, {
      word: p.word || '',
      defScroll: 0
    });
    _result = null;
    _fetching = false;
    _fetchError = null;
    _loadedWord = '';
  },

  // Input is handled here; render() is draw-only. Scrolling is a free pixel
  // offset rather than a row index, so it needs no handoff from render.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      var s = env.state;
      var input = env.input || {};
      var before = s.defScroll || 0;
      var scroll = before;

      var sw = input.swipe;
      if (sw && sw.active) {
        if (sw.dir === 'up') scroll += 40;
        if (sw.dir === 'down') scroll -= 40;
      }
      if (input.key === 'ArrowDown') scroll += 30;
      if (input.key === 'ArrowUp') scroll -= 30;

      s.defScroll = Math.max(0, scroll);
      return s.defScroll !== before;
    });
  },

  render(ctx, env) {
    var w = env.w;
    var h = env.h;
    var s = env.state;
    var word = (s.word || '').trim();

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (word && !_fetching && _loadedWord !== word.toLowerCase()) {
      lookupWord(env, word);
    }

    var y = drawHeader(ctx, env, 'Definition');
    y += GAP * 2;

    if (!word) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No word selected', y + 40, w);
      return;
    }

    if (_fetching) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Looking up "' + word + '"...', y + 40, w);
      env.timer(200);
      return;
    }

    if (_fetchError) {
      ctx.setFont(FONT.body);
      centerText(ctx, _fetchError, y + 40, w);
      ctx.setFont(FONT.small);
      centerText(ctx, 'Press Back to go back', y + 80, w);
      return;
    }

    if (!_result) {
      ctx.setFont(FONT.body);
      centerText(ctx, 'No data', y + 40, w);
      return;
    }

    renderEntry(ctx, env, s, _result, y, w, h);
  },

  destroy(env) {
    env.cancelTimers();
  }
};

function renderEntry(ctx, env, s, entry, y, w, h) {
  var maxW = w - PAD * 2;

  ctx.setFont(FONT.heading);
  ctx.fillText(entry.word || s.word, PAD, y);
  y += FONT.heading + GAP;

  if (entry.phonetic) {
    ctx.setFont(FONT.small);
    ctx.fillText(entry.phonetic, PAD, y);
    y += FONT.small + GAP;
  }

  ctx.fillRect(PAD, y, maxW, RULE);
  y += RULE + GAP * 2;

  if (!s.defScroll) s.defScroll = 0;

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
