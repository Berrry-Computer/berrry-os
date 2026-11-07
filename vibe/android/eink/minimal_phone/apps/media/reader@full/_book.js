// Reader book view: one book, paged. The library pushes it as this app's
// own parameterized instance (app.reader@full() with {name, path}); index.js
// routes that instance here. Moved from view.reader.book, which it replaces.
//
// Page turns:
//   drag / swipe   on a VSYNC host the page follows the finger: every page is
//                  an env.layer ('rp:<n>') and both neighbors are drawn ahead
//                  off screen, so the turn slides two cached bitmaps
//                  (pageSwipeInput with layerKey) and settles on release with
//                  no JS render during the gesture. On INK nothing moves while
//                  the finger is down; the page turns in one refresh on release.
//   tap            left third = back a page, right third = forward a page (one
//                  render, a cut on both cadences).
//   keys / pager   arrows, and the pager's < > below the text.
// The position (state.page) is saved per book with the instance's state.

var SAMPLE_TEXT = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.\n\nCurabitur pretium tincidunt lacus. Nulla gravida orci a odio. Nullam varius, turpis et commodo pharetra, est eros bibendum elit, nec luctus magna felis sollicitudin mauris. Integer in mauris eu nibh euismod gravida. Duis ac tellus et risus vulputate vehicula. Donec lobortis risus a elit. Etiam tempor. Ut ullamcorper, ligula ut dictum pharetra, nisi nunc fringilla magna, in commodo elit erat nec turpis. Ut pharetra auctor tortor.\n\nPraesent dapibus, neque id cursus faucibus, tortor neque egestas augue, eu vulputate magna eros eu erat. Aliquam erat volutpat. Nam dui mi, tincidunt quis, accumsan porttitor, facilisis luctus, metus. Phasellus ultrices nulla quis nibh. Quisque a lectus. Donec consectetuer ligula vulputate sem tristique cursus. Nam nulla quam, gravida non, commodo a, sodales sit amet, nisi.\n\nPellentesque fermentum dolor. Aliquam quam lectus, facilisis auctor, ultrices ut, elementum vulputate, nunc. Sed lacus. Suspendisse faucibus, nunc et pellentesque egestas, lacus ante convallis tellus, vitae iaculis lacus elit id tortor. Vivamus aliquet elit ac nisl. Fusce fermentum odio nec arcu. Vivamus euismod mauris.\n\nIn ut quam vitae odio lacinia tincidunt. Praesent ut ligula non mi varius sagittis. Cras sagittis. Praesent ac sem eget est egestas volutpat. Vivamus a tellus. Pellentesque habitant morbi tristique senectus et netus et malesuada fames ac turpis egestas. Proin pharetra nonummy pede. Mauris et orci. Aenean nec lorem.';

// Defensive: older downloads may have been saved with the Gutenberg license
// header/footer intact. New downloads are already stripped in the reader app.
function stripBoilerplate(text) {
  if (!text) return text;
  var out = text;
  var start = out.search(/\*\*\*\s*START OF (THE|THIS) PROJECT GUTENBERG EBOOK[^*]*\*\*\*/i);
  if (start >= 0) {
    var nl = out.indexOf('\n', start);
    if (nl >= 0) out = out.slice(nl + 1);
  }
  var end = out.search(/\*\*\*\s*END OF (THE|THIS) PROJECT GUTENBERG EBOOK/i);
  if (end >= 0) out = out.slice(0, end);
  return out.replace(/^\s+/, '');
}

// The font is ASCII-only (32-126), so Unicode punctuation (curly quotes, em/en
// dashes, ellipsis) renders as nothing — "ago—never" becomes "agonever".
// Transliterate the common ones to their ASCII equivalents.
function asciiPunct(text) {
  return text
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/—|―/g, '--')
    .replace(/–/g, '-')
    .replace(/…/g, '...')
    .replace(/ /g, ' ')
    .replace(/[•·]/g, '*');
}

// De-wrap Gutenberg's hard-wrapped prose: within a blank-line-delimited block,
// a line break after a "full width" line is a soft wrap (join with a space);
// a break after a short line is intentional (heading, verse, list) and kept.
// Blocks are re-joined with a blank line so wrapText renders paragraph gaps.
var SOFT_WRAP_MIN = 55;
function reflow(text) {
  var blocks = text.split(/\n[ \t]*\n+/);
  var out = [];
  for (var b = 0; b < blocks.length; b++) {
    var lines = blocks[b].split('\n');
    var joined = '';
    for (var i = 0; i < lines.length; i++) {
      var ln = lines[i].replace(/\s+$/, '');
      if (joined === '') { joined = ln.replace(/^\s+/, ''); continue; }
      var prev = lines[i - 1].replace(/\s+$/, '');
      joined += (prev.length >= SOFT_WRAP_MIN ? ' ' : '\n') + ln.replace(/^\s+/, '');
    }
    if (joined.length) out.push(joined);
  }
  return out.join('\n\n');
}

// Bump when normalizeBook's output changes, to invalidate cached s.bkContent.
var CONTENT_VER = 2;

// Full display normalization applied once when a book is opened.
function normalizeBook(text) {
  if (!text) return text;
  var out = asciiPunct(text);
  out = out.replace(/\[Illustration[\s\S]*?\]/gi, ''); // drop image placeholders
  out = out.replace(/_([^_\n]+)_/g, '$1');             // italics markers -> plain
  return reflow(out);
}

function wrapText(ctx, text, maxW, fontSize) {
  ctx.setFont(fontSize);
  // Measure each word once and accumulate, instead of re-measuring a growing
  // "line + word" string on every step. For a full book that's the difference
  // between one measureText per word and one per word-position — a big win on
  // the first-open wrap. (Ignores kerning across the space, negligible here.)
  var spaceW = ctx.measureText(' ').width;
  var paragraphs = text.split('\n');
  var lines = [];

  for (var p = 0; p < paragraphs.length; p++) {
    var para = paragraphs[p];
    if (para.length === 0) { lines.push(''); continue; }
    var words = para.split(' ');
    var line = '';
    var lineW = 0;

    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      var wW = ctx.measureText(w).width;
      if (line.length === 0) {
        line = w; lineW = wW;
      } else if (lineW + spaceW + wW > maxW) {
        lines.push(line);
        line = w; lineW = wW;
      } else {
        line += ' ' + w; lineW += spaceW + wW;
      }
    }
    if (line.length > 0) lines.push(line);
  }
  return lines;
}

// Wrapping a whole book measures every word — for a 1MB text that is far too
// slow to redo on every render (i.e. every page flip). Cache the wrapped lines
// and only rewrap when the book, font size, or column width actually changes.
var _wrapCache = null; // { key, lines }
function wrappedLines(ctx, s, textW, fontSize) {
  var key = (s.bkPath || '') + '|' + fontSize + '|' + textW + '|' +
            (s.bkContent ? s.bkContent.length : 0);
  if (_wrapCache && _wrapCache.key === key) return _wrapCache.lines;
  _wrapCache = { key: key, lines: wrapText(ctx, s.bkContent || '', textW, fontSize) };
  return _wrapCache.lines;
}


// The page used to live in view.reader.book's state. On Android a param-keyed
// instance's state is STATE_DIR/<spec>/<fnv1a(params json)>.json, so the old
// file for the same {name, path} can be found and its page carried over once.
function fnv1a(str) {
  var bytes = unescape(encodeURIComponent(str)), h = 0x811c9dc5;
  for (var i = 0; i < bytes.length; i++) {
    h ^= bytes.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return ('0000000' + h.toString(16)).slice(-8);
}

function migrateOldPosition(env, s) {
  var p = env.params || {};
  if (!env.fs || typeof env.fs.readAbs !== 'function' || typeof VIBE_ROOT !== 'string') return;
  var file = fnv1a(JSON.stringify({ name: p.name, path: p.path })) + '.json';
  var specs = ['view.reader.book@full()', 'view.reader.book@full'];
  for (var i = 0; i < specs.length; i++) {
    var text = null;
    try { text = env.fs.readAbs(VIBE_ROOT + '/state/' + specs[i] + '/' + file); } catch (e) {}
    if (!text) continue;
    try {
      var old = JSON.parse(text);
      if (old && typeof old.page === 'number' && old.page > 0) s.bkPage = old.page;
      if (old && typeof old.fontSize === 'number') s.bkFont = old.fontSize;
    } catch (e2) {}
    return;
  }
}

// Every key here is bk*-prefixed and the position is kept per book in
// s.bkPos. On Android each {name, path} instance has its own state file, but
// hosts without a state_file hook (Kindle, the host runner) key state by spec
// only, so the library and every book share one file: the book must neither
// read nor clobber the library's page/books/view, and opening another book
// must switch to it instead of showing the last one.
function bookInit(env) {
  var p = env.params || {};
  var s = env.state;
  var path = p.path || null;
  if (!s.bkPos || typeof s.bkPos !== 'object') s.bkPos = {};
  var known = Object.prototype.hasOwnProperty.call(s.bkPos, path || '');
  if (s.bkPath !== path || s.bkName == null) {
    s.bkPath = path;
    s.bkContent = null;
    s.bkVer = null;
    s.bkPage = known ? s.bkPos[path || ''] : 0;
  }
  s.bkName = p.name || 'Reading';
  if (s.bkFont == null) s.bkFont = FONT.body;
  if (!known) migrateOldPosition(env, s);
  // Content is cached in state; bump CONTENT_VER whenever normalizeBook
  // changes so already-opened books re-process instead of showing stale text.
  if (s.bkContent && s.bkVer !== CONTENT_VER && s.bkPath) s.bkContent = null;
  if (!s.bkContent) {
    var hadContent = s.bkVer != null;
    if (s.bkPath) {
      // Shelf paths are absolute (VIBE_DATA/books, /mnt/us/documents on
      // Kindle). env.fs.read prepends the data dir, so absolute paths must go
      // through readAbs; only a bare relative path uses env.fs.read.
      var text = s.bkPath.charAt(0) === '/'
        ? env.fs.readAbs(s.bkPath)
        : env.fs.read(s.bkPath);
      s.bkContent = text ? normalizeBook(stripBoilerplate(text)) : '(Could not read file)';
    } else {
      s.bkContent = SAMPLE_TEXT;
    }
    // Re-processed text repaginates; avoid landing mid-nowhere. A first open
    // keeps a page carried over from the old view.
    if (hadContent) s.bkPage = 0;
    s.bkVer = CONTENT_VER;
  }
}

function pageKey(p) { return 'rp:' + p; }

function bookInput(env, ev) {
  if (handleBack(env)) return true;
  var s = env.state;
  var meta = env.cache('_pageList:bkPage') || {};
  var total = Math.max(1, meta.totalPages || 1);
  var input = env.input || {};
  if (ev && ev.kind === 'tap' && (input.hit === 'turn_prev' || input.hit === 'turn_next')) {
    var before = s.bkPage || 0;
    s.bkPage = Math.max(0, Math.min(total - 1, before + (input.hit === 'turn_next' ? 1 : -1)));
    return { handled: true, repaint: s.bkPage !== before };
  }
  if (meta.y != null) {
    var live = pageSwipeInput(env, { stateKey: 'bkPage', total: total, y: meta.y, h: meta.h,
                                     layerKey: pageKey });
    if (live) return { handled: live.handled, repaint: live.repaint };
  }
  var nav = pageListInput(env, { stateKey: 'bkPage' });
  return { handled: nav.handled, repaint: nav.repaint };
}

function bookRender(ctx, env) {
  var W = env.w, H = env.h;
  var s = env.state;

  ctx.clear('#FFFFFF');
  ctx.setColor('#000000');
  var y = drawHeader(ctx, env, s.bkName);

  var marginX = PAD;
  var textW = W - marginX * 2;
  var fontSize = s.bkFont || FONT.body;
  var lineH = fontSize + Math.max(6, Math.round(fontSize * 0.35));
  var indicatorH = uiPagerHeight(env);
  var textAreaH = H - y - indicatorH;
  // Text starts GAP below the band top, so that gap comes out of the budget
  // or the last line of every page runs under the page indicator.
  var linesPerPage = Math.max(1, Math.floor((textAreaH - GAP * 2) / lineH));

  var lines = wrappedLines(ctx, s, textW, fontSize);
  var totalPages = Math.max(1, Math.ceil(lines.length / linesPerPage));
  if (!(s.bkPage >= 0)) s.bkPage = 0;
  if (s.bkPage >= totalPages) s.bkPage = totalPages - 1;
  // pageListInput / pageSwipeInput read the page count and band from here.
  s.bkPos[s.bkPath || ''] = s.bkPage;
  env.cache('_pageList:bkPage', { totalPages: totalPages, perPage: 1, wrap: false,
                                y: y, h: textAreaH });

  var band = { x: 0, y: y, w: W, h: textAreaH };
  var version = function(p) {
    return [s.bkPath, s.bkVer, (s.bkContent || '').length, fontSize, textW, lineH,
            linesPerPage, p];
  };
  var drawPage = function(p) {
    return function() {
      ctx.setColor('#FFFFFF');
      ctx.fillRect(0, y, W, textAreaH);
      ctx.setFont(fontSize);
      ctx.setColor('#000000');
      var end = Math.min((p + 1) * linesPerPage, lines.length);
      var ty = y + GAP;
      for (var i = p * linesPerPage; i < end; i++) {
        if (lines[i].length > 0) ctx.fillText(lines[i], marginX, ty);
        ty += lineH;
      }
    };
  };
  if (env.layer) {
    env.layer(pageKey(s.bkPage), band, version(s.bkPage), drawPage(s.bkPage));
    if (layersAnimate(env)) {
      for (var nb = s.bkPage - 1; nb <= s.bkPage + 1; nb += 2) {
        if (nb >= 0 && nb < totalPages)
          env.layer(pageKey(nb), band, version(nb), drawPage(nb), { prefetch: true });
      }
    }
  } else {
    drawPage(s.bkPage)();
  }

  // Tap the left / right third of the page to turn it.
  var third = Math.floor(W / 3);
  if (s.bkPage > 0) env.hitZone(0, y, third, textAreaH, 'turn_prev');
  if (s.bkPage < totalPages - 1) env.hitZone(W - third, y, third, textAreaH, 'turn_next');

  ctx.setColor('#000000');
  drawPageIndicator(ctx, env, s.bkPage, totalPages, PAD, y + textAreaH, W - PAD * 2, indicatorH);
}

function bookDestroy(env) { _wrapCache = null; }

module.exports = { init: bookInit, onInput: bookInput, render: bookRender, destroy: bookDestroy };
