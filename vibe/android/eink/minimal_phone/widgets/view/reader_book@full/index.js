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

// Bump when normalizeBook's output changes, to invalidate cached s.content.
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
  var key = (s.bookPath || '') + '|' + fontSize + '|' + textW + '|' +
            (s.content ? s.content.length : 0);
  if (_wrapCache && _wrapCache.key === key) return _wrapCache.lines;
  _wrapCache = { key: key, lines: wrapText(ctx, s.content || '', textW, fontSize) };
  return _wrapCache.lines;
}

module.exports = {
  name: 'view.reader.book',

  init(env) {
    var p = env.params || {};
    initState(env, {
      bookName: p.name || 'READING',
      bookPath: p.path || null,
      content: null,
      fontSize: FONT.body
    });
    var s = env.state;
    // Content is cached in state; bump CONTENT_VER whenever normalizeBook
    // changes so already-opened books re-process instead of showing stale text.
    if (s.content && s.contentVer !== CONTENT_VER && s.bookPath) s.content = null;
    if (!s.content) {
      if (s.bookPath) {
        // Shelf paths are absolute (VIBE_DATA/books, /mnt/us/documents on
        // Kindle). env.fs.read prepends the data dir, so absolute paths must go
        // through readAbs; only a bare relative path uses env.fs.read.
        var text = s.bookPath.charAt(0) === '/'
          ? env.fs.readAbs(s.bookPath)
          : env.fs.read(s.bookPath);
        s.content = text ? normalizeBook(stripBoilerplate(text)) : '(Could not read file)';
      } else {
        s.content = SAMPLE_TEXT;
      }
      s.contentVer = CONTENT_VER;
      s.page = 0; // re-processed text repaginates; avoid landing mid-nowhere
    }
  },

  // Input is handled here; render() is draw-only. Page count depends on how
  // many wrapped lines fit, which only render knows, so pageList publishes it
  // through env.cache and pageListInput clamps against that.
  onInput(events, env) {
    return eachInputEvent(env, events, function(env) {
      if (handleBack(env)) return true;
      return pageListInput(env, { stateKey: 'page' }).changed;
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, s.bookName);

    var marginX = PAD;
    var textW = W - marginX * 2;
    var fontSize = s.fontSize || FONT.body;
    var lineH = fontSize + Math.max(6, Math.round(fontSize * 0.35));
    var indicatorH = uiPagerHeight(env);
    var textAreaH = H - y - indicatorH;
    // renderItem starts at iy + GAP, so that leading gap has to come out of the
    // budget or the last line of every page runs under the page indicator.
    var linesPerPage = Math.max(1, Math.floor((textAreaH - GAP * 2) / lineH));

    var lines = wrappedLines(ctx, s, textW, fontSize);
    var totalPages = Math.max(1, Math.ceil(lines.length / linesPerPage));

    pageList(ctx, env, {
      items: totalPages, y: y, h: textAreaH, rowH: textAreaH, managed: true,
      renderItem: function(pageIdx, ix, iy, iw) {
        ctx.setFont(fontSize);
        ctx.setColor('#000000');
        var startLine = pageIdx * linesPerPage;
        var endLine = Math.min(startLine + linesPerPage, lines.length);
        var ty = iy + GAP;
        for (var i = startLine; i < endLine; i++) {
          if (lines[i].length > 0) ctx.fillText(lines[i], marginX, ty);
          ty += lineH;
        }
      }
    });
  },

  destroy(env) { _wrapCache = null; }
};
