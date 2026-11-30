// Storyteller -- a Kindle-style reader that weaves a fresh short story on the fly.
//
// No network, no API key: the story is generated on-device from a genre grammar,
// so it works the same on the Minimal Phone and the Kindle port. Two views:
//   cover  - pick a genre, tap "Weave a tale" (or "Surprise me")
//   read   - the generated story, paginated like a book (page, don't scroll)
//
// Input is handled in onInput; render() is draw-only.

// ------------------------------------------------------------------ grammar --
// Font is ASCII-only (32-126); keep every string plain ASCII. Use ' and -- .

function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
function chance(p) { return Math.random() < p; }
function cap(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }

// Shared name pools so heroes and companions feel like people, not tokens.
var NAMES = ['Mara', 'Tomas', 'Ivy', 'Cole', 'Senna', 'Rafe', 'Ada', 'Bram',
             'Noor', 'Wren', 'Elias', 'Juno', 'Kade', 'Liora', 'Osei', 'Vale'];

var GENRES = [
  {
    key: 'mystery', label: 'Mystery',
    role: ['detective', 'archivist', 'night clerk', 'retired inspector', 'locksmith'],
    place: ['a fog-bound harbor town', 'the old records office', 'a shuttered theater',
            'the last train of the night', 'a rain-slick city block'],
    object: ['a key with no lock', 'a photograph of a stranger', 'an unsigned letter',
             'a pocket watch stopped at 3:14', 'a ledger of missing names'],
    foe: ['a debt no one would name', 'a witness who kept changing the story',
          'a fire that had never been reported', 'a face from an old case'],
    mood: ['careful', 'sleepless', 'stubborn', 'quiet'],
    verb: ['traced', 'shadowed', 'questioned', 'pieced together']
  },
  {
    key: 'scifi', label: 'Sci-Fi',
    role: ['station engineer', 'cartographer of dead stars', 'courier pilot',
           'memory technician', 'terraform botanist'],
    place: ['a listening post at the edge of the system', 'the drifting hull of the Meridian',
            'a colony under a dimming sun', 'the ring above a drowned world'],
    object: ['a signal that answered too quickly', 'a seed vault sealed for a thousand years',
             'a map of a star that should not exist', 'a message in her own voice'],
    foe: ['a silence that spread ship to ship', 'an intelligence learning to lie',
          'the cold doing arithmetic on the air', 'orders that arrived from no one'],
    mood: ['exact', 'weightless', 'awake', 'far from home'],
    verb: ['charted', 'decoded', 'rerouted', 'listened for']
  },
  {
    key: 'fantasy', label: 'Fantasy',
    role: ['hedge-witch', 'reluctant knight', 'map-mender', 'keeper of small gods',
           'apprentice bell-ringer'],
    place: ['a valley the maps forgot', 'the bridge between two winters',
            'a market that only opened at dusk', 'the tower where the rivers began'],
    object: ['a coin that grew warm near lies', 'a name the wind kept repeating',
             'a lantern that burned without oil', 'a thread spun from someone else\'s luck'],
    foe: ['a bargain coming due', 'a drought with a memory', 'a king made of paper and rumor',
          'the thing that lived under the last bell'],
    mood: ['barefoot', 'unbowed', 'curious', 'threadbare'],
    verb: ['followed', 'mended', 'bargained with', 'woke']
  },
  {
    key: 'adventure', label: 'Adventure',
    role: ['ferry captain', 'mountain guide', 'salvage diver', 'kite-maker', 'trail cook'],
    place: ['a river no one had run in years', 'a pass above the treeline',
            'a coast of broken lighthouses', 'the far side of the monsoon'],
    object: ['a chart drawn by a drowned man', 'a compass that pointed at wanting',
             'a rope one arm too short', 'a boat named after a promise'],
    foe: ['a storm with a grudge', 'a season closing early', 'a rival who knew the shortcut',
          'the current that had taken the others'],
    mood: ['sunburned', 'reckless', 'grinning', 'half-starved'],
    verb: ['climbed', 'rowed against', 'outran', 'crossed']
  },
  {
    key: 'cozy', label: 'Cozy',
    role: ['baker', 'librarian', 'clockmaker', 'lighthouse keeper', 'seed-seller'],
    place: ['a town where it always drizzled', 'a bookshop with a stubborn stove',
            'a garden going quietly wild', 'a bakery that opened before the birds'],
    object: ['a recipe missing its last line', 'a letter meant for the wrong house',
             'a cat with opinions', 'a jar of buttons and older stories'],
    foe: ['a winter that overstayed', 'a rumor that soured the milk',
          'a lease no one had renewed', 'the loneliness of a good kettle unused'],
    mood: ['unhurried', 'kind', 'sleepy', 'content'],
    verb: ['baked', 'shelved', 'wound', 'tended']
  },
  {
    key: 'horror', label: 'Eerie',
    role: ['caretaker', 'radio operator', 'undertaker\'s apprentice', 'census taker'],
    place: ['a house that counted its own rooms', 'the marsh past the last streetlight',
            'a town that answered to a different clock', 'the well behind the church'],
    object: ['a mirror that lagged a breath behind', 'a photograph gaining people',
             'a door that was warm on the wrong side', 'a name scratched off the register'],
    foe: ['something patient in the walls', 'a hunger wearing a familiar coat',
          'the quiet that came before the knocking', 'a debt the dark remembered'],
    mood: ['watchful', 'cold-handed', 'certain', 'unsleeping'],
    verb: ['heard', 'counted', 'followed', 'answered']
  }
];

function genreByKey(k) {
  for (var i = 0; i < GENRES.length; i++) if (GENRES[i].key === k) return GENRES[i];
  return GENRES[0];
}

function makeTitle(g, hero, nouns) {
  var t = pick([
    'The ' + cap(pick(g.mood)) + ' ' + cap(nouns.objectNoun),
    cap(nouns.objectNoun) + ' of ' + cap(nouns.placeNoun),
    hero + ' and the ' + cap(nouns.objectNoun),
    'What ' + hero + ' ' + pick(g.verb) + ' at ' + cap(nouns.placeNoun),
    'The Last ' + cap(pick(g.role))
  ]);
  return t;
}

// Reduce a noun-phrase to a short handle for titles ("a key with no lock" -> "Key").
function shortNoun(phrase) {
  var s = phrase.replace(/^(a|an|the) /i, '');
  s = s.split(/ with | that | of | in | drawn | made | named | spun | sealed /i)[0];
  s = s.split(',')[0];
  var words = s.split(' ');
  return words.slice(0, 2).join(' ');
}

// Weave one story. Slots are bound once, then paragraphs reference them so the
// tale stays internally consistent while every run reads differently.
function generateStory(genreKey) {
  var g = genreByKey(genreKey);
  var hero = pick(NAMES);
  var ally = pick(NAMES.filter(function (n) { return n !== hero; }));
  var role = pick(g.role);
  var place = pick(g.place);
  var object = pick(g.object);
  var foe = pick(g.foe);
  var mood = pick(g.mood);

  var nouns = { objectNoun: shortNoun(object), placeNoun: shortNoun(place) };
  var title = makeTitle(g, hero, nouns);

  var P = [];

  // 1. ordinary world
  P.push(pick([
    hero + ' had been the ' + role + ' of ' + place + ' for longer than felt wise, and had made a small, ' + mood + ' peace with it.',
    'For years ' + hero + ' worked as the ' + role + ' of ' + place + ', asking little and, until that week, receiving less.',
    'Nobody in ' + place + ' thought twice about ' + hero + ', the ' + mood + ' ' + role + ' who kept to the edges of things.'
  ]));

  // 2. inciting object
  P.push(pick([
    'Then came ' + object + '. It arrived without ceremony, the way trouble prefers to.',
    'It began with ' + object + ' -- ordinary enough to ignore, strange enough that ' + hero + ' could not.',
    'On a grey morning ' + hero + ' found ' + object + ', and the ordinary shape of the day quietly came apart.'
  ]));

  // 3. call / companion
  P.push(pick([
    hero + ' brought it to ' + ally + ', who had a gift for noticing what others walked past. "This isn\'t nothing," ' + ally + ' said, and meant it.',
    'Only ' + ally + ' would listen. "You already know what you have to do," ' + ally + ' said, which was both unhelpful and true.',
    'By evening ' + hero + ' and ' + ally + ' had bent every lamp in the room over it, and agreed on exactly one thing: they could not leave it alone.'
  ]));

  // 4. rising obstacle
  P.push(pick([
    'What ' + hero + ' ' + pick(g.verb) + ' next led straight to ' + foe + '. Doors that had always opened began to stick.',
    'The deeper they went, the clearer it became: at the bottom of it waited ' + foe + '.',
    hero + ' ' + pick(g.verb) + ' the thread as far as it went, and it went toward ' + foe + ' -- toward the one place ' + hero + ' had promised never to go back to.'
  ]));

  // 5. midpoint turn
  P.push(pick([
    'Halfway through, the story turned over in ' + hero + '\'s hands. The ' + object.replace(/^(a|an|the) /i, '') + ' had not been lost at all. It had been left, on purpose, for someone exactly like ' + hero + '.',
    'That was when ' + hero + ' understood the mistake everyone had made, including ' + hero + ': they had all been reading it backwards.',
    'And then ' + ally + ' said the thing that changed the shape of it -- one sentence, and suddenly ' + place + ' looked like a room with a second door.'
  ]));

  // 6. setback / low point
  P.push(pick([
    'It cost them. For one long night it looked as though ' + foe + ' would simply outlast them, the way it had outlasted everyone before.',
    'There was a moment, ' + mood + ' and very quiet, when ' + hero + ' nearly put it all down and walked home. The easy road was right there, unlit and inviting.',
    hero + ' lost the thread once, badly, and paid for it. ' + cap(ally) + ' was not there for the worst of it, and that was its own kind of cold.'
  ]));

  // 7. climax
  P.push(pick([
    'So ' + hero + ' did the un-' + mood + ' thing and went back anyway -- into ' + place + ', straight at ' + foe + ', with nothing but ' + object.replace(/^(a|an|the) /i, 'the ') + ' and a plan barely worth the name.',
    'In the end ' + hero + ' met ' + foe + ' the only honest way left: face to face, in ' + place + ', with ' + ally + ' holding the light.',
    'The reckoning came fast. ' + cap(hero) + ' ' + pick(g.verb) + ' the last of it, and ' + foe + ' finally had to answer for itself.'
  ]));

  // 8. resolution
  P.push(pick([
    'When it was over, ' + place + ' looked the same and was not. ' + cap(hero) + ' had changed, and the town would spend a while pretending not to notice.',
    'They did not win the way stories promise. They won the smaller, truer way: enough. ' + cap(ally) + ' called it a good outcome, and for once ' + hero + ' agreed.',
    cap(object) + ' went quiet at last. ' + cap(hero) + ', who had wanted only to be left alone, found the silence didn\'t sit the way it used to.'
  ]));

  // 9. coda
  P.push(pick([
    'Some mornings ' + hero + ' still takes it out and turns it over, just to be sure the ending stayed put. So far it has.',
    'People still ask ' + hero + ' how it ended. The honest answer is that it didn\'t, exactly -- it just handed the telling on to someone else.',
    'And if you ever pass through ' + place + ', ask for the ' + role + '. There is a story there, and it is still, quietly, going.'
  ]));

  return { title: title, genre: g.label, genreKey: g.key, text: P.join('\n\n') };
}

// ------------------------------------------------------------------- layout --
// Paginated reading, mirroring view.reader.book: wrap once, page through lines.

function wrapText(ctx, text, maxW, fontSize) {
  ctx.setFont(fontSize);
  var spaceW = ctx.measureText(' ').width;
  var paragraphs = text.split('\n');
  var lines = [];
  for (var p = 0; p < paragraphs.length; p++) {
    var para = paragraphs[p];
    if (para.length === 0) { lines.push(''); continue; }
    var words = para.split(' ');
    var line = '', lineW = 0;
    for (var i = 0; i < words.length; i++) {
      var w = words[i], wW = ctx.measureText(w).width;
      if (line.length === 0) { line = w; lineW = wW; }
      else if (lineW + spaceW + wW > maxW) { lines.push(line); line = w; lineW = wW; }
      else { line += ' ' + w; lineW += spaceW + wW; }
    }
    if (line.length > 0) lines.push(line);
  }
  return lines;
}

var _wrapCache = null; // { key, lines }
function wrappedLines(ctx, story, textW, fontSize) {
  var key = (story.title || '') + '|' + fontSize + '|' + textW + '|' + story.text.length;
  if (_wrapCache && _wrapCache.key === key) return _wrapCache.lines;
  _wrapCache = { key: key, lines: wrapText(ctx, story.text, textW, fontSize) };
  return _wrapCache.lines;
}

// --------------------------------------------------------------------- app ---

module.exports = {
  name: 'app.storyteller',
  params: {},

  init(env) {
    initState(env, { view: 'cover', genre: 'mystery', page: 0, story: null });
  },

  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function () {
      var s = env.state, hit = (env.input || {}).hit;
      if (s.view === 'read') {
        if (handleBack(env)) { s.view = 'cover'; return true; }
        if (hit === 'again') { self._weave(env, s.story ? s.story.genreKey : s.genre); return true; }
        return pageListInput(env, { stateKey: 'page' }).changed;
      }
      // cover
      if (handleBack(env)) return true;
      if (hit && hit.indexOf('g:') === 0) { s.genre = hit.slice(2); return true; }
      if (hit === 'weave') { self._weave(env, s.genre); return true; }
      if (hit === 'surprise') { self._weave(env, pick(GENRES).key); return true; }
      if (hit === 'reopen' && s.story) { s.view = 'read'; return true; }
      return false;
    });
  },

  _weave(env, genreKey) {
    var s = env.state;
    _wrapCache = null;
    s.story = generateStory(genreKey);
    s.genre = s.story.genreKey;
    s.page = 0;
    s.view = 'read';
  },

  // Retained tree (uiTreeMode): header card, the cover's picker card or the
  // reader's action row and its pages (ui.pageList, one kept canvas per
  // page). Without a layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? storyTree(env) : null; },

  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, storyTree(env));
  },

  destroy(env) { _wrapCache = null; env.cancelTimers(); }
};

function storyTree(env) {
  return env.state.view === 'read' && env.state.story ? readTree(env) : coverTree(env);
}

function coverTree(env) {
  var W = env.w, H = env.h, s = env.state;
  var y = uiHeaderHeight(env);
  var pressed = env.input.pressed || null;  // lint-render-input: allow
  var lastTitle = s.story ? s.story.title : null;
  return ui.zstack({ key: 'cover' }, [ui.header(env, 'Stories'), ui.canvas({
    key: 'picker', x: 0, y: y, w: W, h: H - y, origin: 'widget', zones: true,
    deps: [W, H, y, s.genre, lastTitle, pressed], transition: _UI_CUT,
    draw: function (ctx) {
      ctx.setColor('#000000');
      // The picker is a fixed-size block (caption, 3x2 moods, actions). On a
      // tall phone or tablet it used to sit under the header with the bottom
      // half of the screen empty: grow the cells a little when there is room,
      // cap the width on a wide landscape screen, and center the block in the
      // space between the header and the "Last tale" bar.
      var y = uiHeaderHeight(env);
      var cols = 2;
      var rows = Math.ceil(GENRES.length / cols);
      var btnH = uiTouchSize(env, 64, { min: 56, max: 92 });
      var bottom = H - uiFooterBottomPad(env) - (s.story ? btnH + GAP * 2 : 0);
      var avail = bottom - y;
      var cellH = uiTouchSize(env, 60, { min: 54, max: 88 });
      var capH = FONT.small + GAP * 2;
      var blockH = function (ch) { return capH + rows * (ch + GAP) + GAP + btnH; };
      var grown = Math.round(cellH * 1.5);
      if (blockH(grown) <= avail * 0.6) cellH = grown;
      y += Math.max(0, Math.floor((avail - blockH(cellH)) / 2));
      var bw = Math.min(W - PAD * 2, FONT.body * 36);
      var x0 = Math.floor((W - bw) / 2);

      ctx.setFont(FONT.small);
      centerText(ctx, 'Pick a mood. A new tale every time.', y, W);
      y += capH;

      // Genre grid, selected one inverts.
      var cellW = Math.floor((bw - GAP * (cols - 1)) / cols);
      ctx.setFont(FONT.body);
      for (var i = 0; i < GENRES.length; i++) {
        var c = i % cols, r = Math.floor(i / cols);
        var bx = x0 + c * (cellW + GAP);
        var by = y + r * (cellH + GAP);
        var sel = GENRES[i].key === s.genre;
        drawButton(ctx, env, GENRES[i].label, bx, by, cellW, cellH, 'g:' + GENRES[i].key,
                   { filled: sel, size: FONT.body });
      }
      y += rows * (cellH + GAP) + GAP;

      // Actions.
      var halfW = Math.floor((bw - GAP) / 2);
      drawButton(ctx, env, 'Weave a tale', x0, y, halfW, btnH, 'weave', { filled: true, size: FONT.body });
      drawButton(ctx, env, 'Surprise me', x0 + halfW + GAP, y, halfW, btnH, 'surprise', { size: FONT.body });
      y += btnH + GAP;

      // Re-open the last story if there is one.
      if (s.story) {
        var ry = H - uiFooterBottomPad(env) - btnH;
        ctx.setColor('#000000');
        ctx.fillRect(PAD, ry - GAP, W - PAD * 2, uiControlStroke(env));
        drawButton(ctx, env, 'Last tale: ' + truncateTitle(ctx, s.story.title, W - PAD * 2 - 120),
                   PAD, ry, W - PAD * 2, btnH, 'reopen', { size: FONT.body });
      }
    }
  }).enter({ opacity: 1, scale: 1 })]);
}

function readTree(env) {
  var W = env.w, H = env.h, s = env.state;
  var story = s.story;
  var mc = env._ctx;
  // The title is cut at the font the frame starts with, as render() did.
  mc.save();
  var title = truncateTitle(mc, story.title, W - 160);
  mc.restore();
  var hdr = ui.header(env, title);
  var y = uiHeaderHeight(env);

  // "New" action, top-right under the header rule; its width is measured at
  // the header title's font (drawHeader left it set).
  mc.save();
  mc.setFont(FONT.title, 'bold');
  var newW = Math.max(uiTouchSize(env, 72, { min: 64, max: 110 }), buttonWidth(mc, 'New tale'));
  mc.restore();
  var newH = uiTouchSize(env, 40, { min: 36, max: 56 });
  var barY = y;
  var pressed = env.input.pressed || null;  // lint-render-input: allow
  // drawButton grows the key to its minimum height, past the row into the
  // text band; the card covers it and sits over the pages, as render() drew it.
  var keyH = Math.max(48, FONT.body + PAD, newH);
  var bar = ui.canvas({
    key: 'bar', x: 0, y: barY, w: W, h: keyH + GAP * 2, z: 1, origin: 'widget', zones: true,
    deps: [W, barY, newW, newH, story.genre, pressed === 'again'], transition: _UI_CUT,
    draw: function (ctx) {
      // The label keeps the header title's font, as drawHeader left it.
      ctx.setColor('#000000');
      ctx.setFont(FONT.title, 'bold');
      drawButton(ctx, env, 'New tale', W - PAD - newW, barY + GAP, newW, newH, 'again');
      // Genre + subtitle line on the left.
      ctx.setFont(FONT.small);
      ctx.setColor('#000000');
      ctx.fillText(cap(story.genre) + ' · a short tale', PAD, barY + GAP + Math.floor(newH / 2) - Math.floor(FONT.small / 2));
    }
  }).enter({ opacity: 1, scale: 1 });
  y += newH + GAP * 2;

  var marginX = PAD;
  var textW = W - marginX * 2;
  var fontSize = FONT.body;
  var lineH = fontSize + Math.max(6, Math.round(fontSize * 0.4));
  var indicatorH = uiPagerHeight(env);
  var textAreaH = H - y - indicatorH;
  var linesPerPage = Math.max(1, Math.floor((textAreaH - GAP * 2) / lineH));

  mc.save();
  var lines = wrappedLines(mc, story, textW, fontSize);
  mc.restore();
  var totalPages = Math.max(1, Math.ceil(lines.length / linesPerPage));

  return ui.zstack({ key: 'read' }, [hdr, bar, ui.pageList(env, {
    items: totalPages, y: y, h: textAreaH, rowH: textAreaH, stateKey: 'page',
    version: [_wrapCache.key, linesPerPage, lineH],   // kept pages: the tale's wrap
    renderItem: function (pageIdx, ix, iy, w, ctx) {
      ctx.setFont(fontSize);
      ctx.setColor('#000000');
      var start = pageIdx * linesPerPage;
      var end = Math.min(start + linesPerPage, lines.length);
      var ty = iy + GAP;
      for (var i = start; i < end; i++) {
        if (lines[i].length > 0) ctx.fillText(lines[i], marginX, ty);
        ty += lineH;
      }
    }
  })]);
}

// Small helper: truncate a title to a pixel width with an ellipsis.
function truncateTitle(ctx, title, maxW) {
  return truncateText(ctx, title || '', maxW);
}
