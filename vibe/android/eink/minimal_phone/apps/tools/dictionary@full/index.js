// app.dictionary@full — type a word, get its definition.
//
// The lookup lives here rather than in a navigated view (the old
// widgets/view/dictionary@full was removed once this replaced it)
// instance: that split put the fetch state in module globals of a widget whose
// instance key changes with every word, so a slow or failed request left the
// definition screen blank with nothing to show and nothing to retry.
//
// Two other things this file is careful about, both learned the hard way:
//   * en.wiktionary.org answers in <1s. api.dictionaryapi.dev (the previous
//     endpoint) currently sits ~20s to first byte and 522s on a miss, which is
//     past the 10s read timeout in app/jni/net.c -- every lookup came back as
//     a transport error, i.e. "Looking up..." forever.
//   * a request that never calls back is a real state, so lookups carry their
//     own deadline and turn into a friendly netErrorText line + Retry.

var LOOKUP_TIMEOUT_MS = 20000;
var API = 'https://en.wiktionary.org/api/rest_v1/page/definition/';

// word -> start time, for requests that are still out. Process-lifetime, reset
// by hot reload (which just means the next render re-issues the lookup).
var PENDING = {};

module.exports = {
  name: 'app.dictionary',
  params: {},

  init(env) {
    initState(env, {
      query: '',
      searchFocus: 'search',
      history: [],
      scroll: 0,
      view: 'search',
      word: '',
      page: 0
    });
    // A half-typed or stale query is never worth restoring: on a fresh open
    // the user types a new word, and a leftover one would get appended to.
    env.state.query = '';
  },

  // Input is handled here; render() is draw-only. History row ids index
  // env.state.history, which this handler can read directly.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      var s = env.state;
      var hit = (env.input || {}).hit;

      if (s.view === 'result') {
        // Back returns to the search screen instead of leaving the app.
        if (backPressed(env)) { s.view = 'search'; s.query = ''; s.searchFocus = 'search'; return claimed(); }
        if (hit === 'retry') { clearResult(env, s.word); return true; }
        var total = env.cache('defTotalPages') || 1;
        var page = s.page || 0;
        var before = page;
        var sw = (env.input || {}).swipe;
        if (sw && sw.active) { if (sw.dir === 'left') page++; else if (sw.dir === 'right') page--; }
        if (env.input.key === 'ArrowRight' || hit === '_page_next') page++;
        if (env.input.key === 'ArrowLeft' || hit === '_page_prev') page--;
        s.page = Math.max(0, Math.min(page, total - 1));
        return s.page !== before;
      }

      if (handleBack(env)) return true;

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
    if (env.state.view === 'result' && env.state.word) renderResult(ctx, env);
    else renderSearch(ctx, env);
  },

  destroy(env) {
    env.cancelTimers();
    env.hideKeyboard();
  }
};

// ── search screen ──────────────────────────────────────────────────────────
function renderSearch(ctx, env) {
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
}

// ── result screen ──────────────────────────────────────────────────────────
function renderResult(ctx, env) {
  var s = env.state;
  var w = env.w, h = env.h;
  var word = s.word;
  var top = drawHeader(ctx, env, word);
  var innerW = w - PAD * 2;
  var y = top + GAP;

  // Still out? Show progress, and give up after our own deadline so a request
  // that never calls back cannot leave the screen stuck on "Looking up...".
  var started = PENDING[word];
  if (started != null) {
    if (Date.now() - started > LOOKUP_TIMEOUT_MS) {
      delete PENDING[word];
      setError(env, word, 'Network timeout', '');
    } else {
      ctx.setFont(FONT.body);
      centerText(ctx, 'Looking up "' + word + '"...', y + uiSize(60, env, { min: 60, max: 120 }), w);
      env.timer(250);
      return;
    }
  }

  if (env.cache('errWord') === word) {
    env.cancelTimers();
    drawFailure(ctx, env, y, w, h, env.cache('errText') || 'Lookup failed', env.cache('errDetail') || '');
    return;
  }

  if (env.cache('entryWord') !== word) {
    startLookup(env, word);
    ctx.setFont(FONT.body);
    centerText(ctx, 'Looking up "' + word + '"...', y + uiSize(60, env, { min: 60, max: 120 }), w);
    env.timer(250);
    return;
  }

  env.cancelTimers();
  var entry = env.cache('entry') || { blocks: [] };
  var pagerH = uiCompactPagerHeight(env);
  var contentH = h - y - pagerH - GAP;
  var pages = packPages(entryBlocks(ctx, env, entry, innerW), contentH);
  var total = pages.length;
  var page = Math.max(0, Math.min(s.page || 0, total - 1));
  s.page = page;
  env.cache('defTotalPages', total);

  ctx.clip(0, y, w, contentH);
  var cy = y, blks = pages[page];
  for (var i = 0; i < blks.length; i++) { blks[i].draw(PAD, cy); cy += blks[i].h; }
  ctx.unclip();

  drawPageIndicator(ctx, env, page, total, PAD, h - GAP - pagerH, innerW, pagerH);
}

function drawFailure(ctx, env, y, w, h, msg, detail) {
  ctx.setColor('#000000');
  ctx.setFont(FONT.body);
  var top = y + uiSize(60, env, { min: 60, max: 120 });
  var lines = wrapText(ctx, msg, w - PAD * 4);
  for (var i = 0; i < lines.length; i++) {
    centerText(ctx, lines[i], top + i * (FONT.body + GAP), w);
  }
  var by = top + lines.length * (FONT.body + GAP) + GAP * 2;

  if (detail) {
    ctx.setFont(FONT.small);
    var dl = wrapText(ctx, detail, w - PAD * 4);
    for (var d = 0; d < dl.length && d < 3; d++) {
      centerText(ctx, dl[d], by + d * (FONT.small + 4), w);
    }
    by += Math.min(dl.length, 3) * (FONT.small + 4) + GAP * 2;
  }

  var bw = Math.min(w - PAD * 2, uiSize(220, env, { min: 180, max: 420 }));
  drawButton(ctx, env, 'Retry', Math.round((w - bw) / 2), by, bw,
             uiTouchSize(env, 56, { min: 52, max: 88 }), 'retry', { filled: true });
}

// ── layout blocks ──────────────────────────────────────────────────────────
function entryBlocks(ctx, env, entry, innerW) {
  var blocks = [];
  var blks = entry.blocks || [];
  if (!blks.length) {
    blocks.push({ h: FONT.body + GAP, draw: function (x, y) {
      ctx.setColor('#000000'); ctx.setFont(FONT.body);
      ctx.fillText('No definition text returned.', x, y);
    }});
    return blocks;
  }
  var stepF = uiSize(19, env), stepLH = uiSize(25, env), gut = uiSize(30, env);

  for (var b = 0; b < blks.length; b++) {
    (function (blk) {
      ctx.setFont(FONT.section);
      blocks.push({ h: FONT.section + GAP + RULE + GAP, draw: function (x, y) {
        ctx.setColor('#000000'); ctx.setFont(FONT.section);
        ctx.fillText(blk.pos || 'Definition', x, y);
        ctx.fillRect(x, y + FONT.section + 4, innerW, RULE);
      }});

      for (var d = 0; d < blk.defs.length; d++) {
        (function (n, def) {
          ctx.setFont(stepF);
          var lines = wrapText(ctx, def.text, innerW - gut);
          var exLines = null;
          if (def.example) {
            ctx.setFont(FONT.small);
            exLines = wrapText(ctx, '"' + def.example + '"', innerW - gut - GAP);
          }
          var hh = lines.length * stepLH + (exLines ? exLines.length * (FONT.small + 4) + 4 : 0) + GAP;
          blocks.push({ h: hh, draw: function (x, y) {
            ctx.setColor('#000000'); ctx.setFont(stepF);
            ctx.fillText(n + '.', x, y);
            for (var i = 0; i < lines.length; i++) ctx.fillText(lines[i], x + gut, y + i * stepLH);
            if (!exLines) return;
            var ey = y + lines.length * stepLH + 4;
            ctx.setFont(FONT.small);
            for (var j = 0; j < exLines.length; j++) ctx.fillText(exLines[j], x + gut + GAP, ey + j * (FONT.small + 4));
          }});
        })(d + 1, blk.defs[d]);
      }
    })(blks[b]);
  }
  return blocks;
}

// Greedy pack blocks into pages that each fit within maxH.
function packPages(blocks, maxH) {
  var pages = [], cur = [], h = 0;
  for (var i = 0; i < blocks.length; i++) {
    var bh = blocks[i].h;
    if (cur.length && h + bh > maxH) { pages.push(cur); cur = []; h = 0; }
    cur.push(blocks[i]); h += bh;
  }
  if (cur.length) pages.push(cur);
  return pages.length ? pages : [[]];
}

// ── lookup ─────────────────────────────────────────────────────────────────
function selectWord(env, word) {
  var s = env.state;
  s.query = word;
  s.searchFocus = null;
  s.word = word;
  s.view = 'result';
  s.page = 0;
  env.hideKeyboard();

  var hist = s.history || [];
  var nh = [word];
  for (var i = 0; i < hist.length; i++) if (hist[i] !== word) nh.push(hist[i]);
  s.history = nh.slice(0, 20);
}

function clearResult(env, word) {
  env.cache('entryWord', null);
  env.cache('entry', null);
  env.cache('errWord', null);
  env.cache('errText', null);
  env.cache('errDetail', null);
  delete PENDING[word];
}

function setError(env, word, text, detail) {
  env.cache('errWord', word);
  env.cache('errText', text);
  env.cache('errDetail', detail || null);
}

function startLookup(env, word) {
  if (PENDING[word] != null) return;
  PENDING[word] = Date.now();
  // Two-arg form on purpose: an empty options object is pointless and the two
  // hosts pick the callback slot from argc.
  env.http(API + encodeURIComponent(word.toLowerCase()), function (res) {
    delete PENDING[word];
    try {
      applyResponse(env, word, res);
    } catch (e) {
      // An exception here used to vanish into the host and leave a blank
      // screen; surface it instead.
      setError(env, word, 'Could not read the definition', String((e && e.message) || e));
    }
  });
}

function applyResponse(env, word, res) {
  if (isNetError(res)) {
    setError(env, word, netErrorText(res, env), netErrorDetail(res));
    return;
  }
  if (res.status === 404) {
    setError(env, word, 'No definition found for "' + word + '"', '');
    return;
  }
  if (res.status >= 400) {
    setError(env, word, netErrorText(res, env), 'HTTP ' + res.status);
    return;
  }

  // Hosts differ on whether they pre-parse: take res.json when it is there,
  // fall back to parsing res.body ourselves.
  var data = res.json;
  if (!data && res.body) { try { data = JSON.parse(res.body); } catch (e) { data = null; } }
  if (!data) { setError(env, word, 'Bad response from server', ''); return; }

  var entry = parseEntry(data, word);
  if (!entry.blocks.length) {
    setError(env, word, 'No English definition for "' + word + '"', '');
    return;
  }
  env.cache('entry', entry);
  env.cache('entryWord', word);
  env.cache('errWord', null);
}

// Wiktionary REST shape: { "en": [ { partOfSpeech, definitions: [
//   { definition (HTML), examples: [HTML], parsedExamples: [{example}] } ] } ] }
function parseEntry(data, word) {
  var langs = data.en;
  if (!langs) {
    for (var k in data) { if (data[k] && data[k].length) { langs = data[k]; break; } }
  }
  var out = { word: word, blocks: [] };
  if (!langs || !langs.length) return out;

  for (var i = 0; i < langs.length && out.blocks.length < 6; i++) {
    var g = langs[i] || {};
    var defs = [];
    var src = g.definitions || [];
    for (var d = 0; d < src.length && defs.length < 8; d++) {
      var text = plain(src[d].definition);
      if (!text) continue;
      var ex = '';
      var pe = src[d].parsedExamples;
      if (pe && pe.length) ex = plain(pe[0].example);
      else if (src[d].examples && src[d].examples.length) ex = plain(src[d].examples[0]);
      defs.push({ text: text, example: ex });
    }
    if (defs.length) out.blocks.push({ pos: g.partOfSpeech || 'Definition', defs: defs });
  }
  return out;
}

// The API returns wiki HTML; the renderer draws plain text only.
function plain(html) {
  if (!html) return '';
  return String(html)
    // Wiktionary inlines a <style> block on some senses; dropping only the
    // tags would leave raw CSS ("... .defdate{font-size:smaller}") on screen.
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}
