var WORDS = [
  { word: "ephemeral", pos: "adj.", def: "Lasting for a very short time.", ex: "The ephemeral beauty of cherry blossoms draws crowds each spring." },
  { word: "eloquent", pos: "adj.", def: "Fluent or persuasive in speaking or writing.", ex: "She gave an eloquent speech that moved the audience to tears." },
  { word: "resilient", pos: "adj.", def: "Able to recover quickly from difficulties.", ex: "Children are often more resilient than adults give them credit for." },
  { word: "pragmatic", pos: "adj.", def: "Dealing with things sensibly and realistically.", ex: "We need a pragmatic approach to solve this problem." },
  { word: "candid", pos: "adj.", def: "Truthful and straightforward; frank.", ex: "He gave a candid assessment of the situation." },
  { word: "benevolent", pos: "adj.", def: "Well-meaning and kindly.", ex: "The benevolent donor funded the entire school." },
  { word: "ambiguous", pos: "adj.", def: "Open to more than one interpretation; unclear.", ex: "The contract language was ambiguous and caused disputes." },
  { word: "diligent", pos: "adj.", def: "Having or showing careful and persistent effort.", ex: "The diligent student finished top of her class." },
  { word: "obscure", pos: "adj.", def: "Not discovered or known about; uncertain.", ex: "The reference was too obscure for most readers." },
  { word: "verbose", pos: "adj.", def: "Using more words than needed; wordy.", ex: "His verbose emails were difficult to read." },
  { word: "converge", pos: "v.", def: "Come together from different directions to meet.", ex: "The two rivers converge just north of the city." },
  { word: "derive", pos: "v.", def: "Obtain something from a specified source.", ex: "Many English words derive from Latin." },
  { word: "diminish", pos: "v.", def: "Make or become less; reduce.", ex: "Nothing could diminish her enthusiasm for the project." },
  { word: "elaborate", pos: "v.", def: "Develop or present in detail.", ex: "Could you elaborate on your earlier point?" },
  { word: "fluctuate", pos: "v.", def: "Rise and fall irregularly in number or amount.", ex: "Prices tend to fluctuate with the seasons." },
  { word: "invoke", pos: "v.", def: "Call on as an authority or in support of an argument.", ex: "She invoked the First Amendment in her defense." },
  { word: "mitigate", pos: "v.", def: "Make less severe, serious, or painful.", ex: "Sandbags were used to mitigate the flood damage." },
  { word: "scrutinize", pos: "v.", def: "Examine or inspect closely and thoroughly.", ex: "The auditor will scrutinize every transaction." },
  { word: "sustain", pos: "v.", def: "Strengthen or support physically or mentally.", ex: "The grants helped sustain the research program." },
  { word: "traverse", pos: "v.", def: "Travel across or through.", ex: "They had to traverse the mountain pass before nightfall." },
  { word: "anomaly", pos: "n.", def: "Something that deviates from what is standard or expected.", ex: "The warm winter was an anomaly in the region's climate." },
  { word: "consensus", pos: "n.", def: "General agreement among a group.", ex: "The committee reached a consensus after hours of debate." },
  { word: "dilemma", pos: "n.", def: "A situation requiring a choice between equally undesirable alternatives.", ex: "She faced the dilemma of choosing between two job offers." },
  { word: "entropy", pos: "n.", def: "Lack of order or predictability; gradual decline into disorder.", ex: "Without maintenance, the garden fell into entropy." },
  { word: "hypothesis", pos: "n.", def: "A proposed explanation made as a starting point for investigation.", ex: "The scientist tested her hypothesis with a series of experiments." },
  { word: "paradigm", pos: "n.", def: "A typical example or pattern of something; a model.", ex: "The discovery created a new paradigm in physics." },
  { word: "precedent", pos: "n.", def: "An earlier event or action regarded as an example or guide.", ex: "The court ruling set an important legal precedent." },
  { word: "rhetoric", pos: "n.", def: "The art of effective or persuasive speaking or writing.", ex: "His rhetoric inspired a generation of activists." },
  { word: "threshold", pos: "n.", def: "The magnitude or intensity that must be exceeded for a result.", ex: "The noise level crossed the pain threshold." },
  { word: "zenith", pos: "n.", def: "The highest point reached; the peak.", ex: "The empire was at the zenith of its power." }
];

export default {
  name: 'app.dictionary',
  params: {},

  init(env) {
    initState(env, {
      query: '',
      selected: null,
      history: [],
      scroll: 0
    });
  },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    var w = env.w;
    var h = env.h;

    // Detail view
    if (env.state.selected !== null) {
      if (handleBack(env)) {
        env.state.selected = null;
        return;
      }
      var y = drawHeader(ctx, env, 'Definition');
      var entry = null;
      for (var i = 0; i < WORDS.length; i++) {
        if (WORDS[i].word === env.state.selected) { entry = WORDS[i]; break; }
      }
      if (!entry) { env.state.selected = null; return; }

      y += GAP * 2;
      ctx.setColor('#000000');
      ctx.setFont(FONT.heading);
      ctx.fillText(entry.word, PAD, y);
      var wm = ctx.measureText(entry.word);
      y += wm.height + GAP;

      ctx.setFont(FONT.small);
      ctx.fillText(entry.pos, PAD, y);
      var pm = ctx.measureText(entry.pos);
      y += pm.height + GAP * 2;

      ctx.drawLine(PAD, y, w - PAD, y);
      y += GAP * 2;

      // Definition with word wrap
      ctx.setFont(FONT.body);
      var maxW = w - PAD * 2;
      y = wrapText(ctx, entry.def, PAD, y, maxW, FONT.body);
      y += GAP * 2;

      // Example
      ctx.setFont(FONT.small);
      ctx.fillText('Example:', PAD, y);
      y += FONT.small + GAP;
      ctx.setFont(FONT.body);
      y = wrapText(ctx, '"' + entry.ex + '"', PAD, y, maxW, FONT.body);

      return;
    }

    // Main view
    if (handleBack(env)) return;
    var y = drawHeader(ctx, env, 'Dictionary');
    y += GAP;

    // Search field
    var q = env.state.query;
    // Handle text input
    if (env.input.text && env.input.text.length === 1) {
      q += env.input.text;
      env.state.query = q;
      env.state.scroll = 0;
    }
    if (env.input.key === 'Backspace') {
      q = q.slice(0, -1);
      env.state.query = q;
      env.state.scroll = 0;
    }

    drawTextField(ctx, env, q, PAD, y, w - PAD * 2, 36, 'search', { focused: true, placeholder: 'Search...' });
    y += 36 + GAP * 2;

    // Filter words
    var matches = [];
    var ql = q.toLowerCase();
    for (var i = 0; i < WORDS.length; i++) {
      if (!q || WORDS[i].word.toLowerCase().indexOf(ql) === 0) {
        matches.push(WORDS[i]);
      }
    }

    // Show history if no query
    if (!q && env.state.history && env.state.history.length > 0) {
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      var rm = ctx.measureText('RECENT');
      ctx.fillText('RECENT', PAD, y);
      y += rm.height + GAP;
      ctx.drawLine(PAD, y, w - PAD, y);
      y += GAP;
      for (var i = 0; i < env.state.history.length && y < h - 40; i++) {
        var hw = env.state.history[i];
        var hm2 = ctx.measureText(hw);
        var rowH = hm2.height + GAP * 2;
        env.hitZone(0, y, w, rowH, 'hist_' + i);
        if (env.input.hit === 'hist_' + i) {
          selectWord(env, hw);
          return;
        }
        ctx.setFont(FONT.body);
        ctx.setColor('#000000');
        ctx.fillText(hw, PAD, y + GAP);
        y += rowH;
      }
      y += GAP;
      ctx.setFont(FONT.small);
      var awm = ctx.measureText('ALL WORDS');
      ctx.fillText('ALL WORDS', PAD, y);
      y += awm.height + GAP;
      ctx.drawLine(PAD, y, w - PAD, y);
      y += GAP;
    }

    // Word list
    if (matches.length === 0) {
      ctx.setFont(FONT.body);
      ctx.setColor('#000000');
      ctx.fillText('No matches found.', PAD, y + GAP);
      return;
    }

    var scroll = env.state.scroll || 0;
    for (var i = scroll; i < matches.length && y < h - 20; i++) {
      var entry = matches[i];
      ctx.setFont(FONT.body);
      var em1 = ctx.measureText(entry.word);
      ctx.setFont(FONT.small);
      var em2 = ctx.measureText(entry.pos);
      var rowH = em1.height + em2.height + GAP * 2;
      env.hitZone(0, y, w, rowH, 'word_' + i);
      if (env.input.hit === 'word_' + i) {
        selectWord(env, entry.word);
        return;
      }
      if (env.input.pressed === 'word_' + i) {
        ctx.setColor('#000000');
        ctx.fillRect(0, y, w, rowH);
        ctx.setColor('#FFFFFF');
      } else {
        ctx.setColor('#000000');
      }
      ctx.setFont(FONT.body);
      ctx.fillText(entry.word, PAD, y + GAP);
      ctx.setFont(FONT.small);
      ctx.fillText(entry.pos + ' ' + entry.def.slice(0, 40) + (entry.def.length > 40 ? '...' : ''), PAD, y + GAP + em1.height + 2);
      // Reset color
      ctx.setColor('#000000');
      y += rowH;
      ctx.drawLine(PAD, y, w - PAD, y);
    }
  },

  icon(ctx, env) {
    var w = env.w;
    var h = env.h;
    var pad = 4;
    // Book shape
    ctx.setColor('#000000');
    ctx.strokeRect(pad + 2, pad, w - pad * 2 - 2, h - pad * 2);
    // Spine
    ctx.drawLine(pad + 6, pad, pad + 6, h - pad);
    // "Aa" text
    ctx.setFont(Math.floor(h * 0.35));
    var m = ctx.measureText('Aa');
    ctx.fillText('Aa', Math.floor((w - m.width) / 2) + 2, Math.floor((h - m.height) / 2));
  },

  destroy(env) { env.cancelTimers(); }
};

function selectWord(env, word) {
  env.state.selected = word;
  var hist = env.state.history || [];
  // Remove if already in history, add to front
  var nh = [word];
  for (var i = 0; i < hist.length; i++) {
    if (hist[i] !== word) nh.push(hist[i]);
  }
  if (nh.length > 10) nh = nh.slice(0, 10);
  env.state.history = nh;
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
      y += fontSize + 4;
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

