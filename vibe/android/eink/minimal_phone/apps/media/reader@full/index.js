// Reader library. Two views:
//   library  - books on device: built-in sample + text files found on the
//              shelves (vibe/data/books, plus /mnt/us/documents on Kindle).
//   browse   - search Project Gutenberg via the keyless Gutendex API and
//              download a book's plain text into books/gutenberg-<id>.txt,
//              which then shows up on the library shelf like any other file.
//
// Input is handled in onInput; render() is draw-only (the native runner clears
// the input pulse before render when a widget exports onInput).

var TEXT_EXT = ['.txt', '.md', '.markdown', '.log'];

function isTextFile(name) {
  var lower = name.toLowerCase();
  for (var i = 0; i < TEXT_EXT.length; i++) {
    if (lower.length > TEXT_EXT[i].length &&
        lower.lastIndexOf(TEXT_EXT[i]) === lower.length - TEXT_EXT[i].length) return true;
  }
  return false;
}

// Book shelves, most specific first. The Kindle keeps sideloaded documents in
// /mnt/us/documents, which is the whole point of a reader on this device.
function shelves(env) {
  var dirs = [{ path: VIBE_DATA + '/books', label: 'books' }];
  if (isKindle(env)) dirs.unshift({ path: '/mnt/us/documents', label: 'documents' });
  return dirs;
}

function scanBooks(env) {
  var books = [{ name: 'Sample Text', path: null, note: 'Built-in sample' }];
  var dirs = shelves(env);
  for (var d = 0; d < dirs.length; d++) {
    var entries = env.fs.readDirStat(dirs[d].path);
    if (!entries) continue;
    var files = [];
    for (var i = 0; i < entries.length; i++) {
      if (entries[i].isDir || !isTextFile(entries[i].name)) continue;
      files.push({
        name: entries[i].name.replace(/\.(txt|md|markdown|log)$/i, ''),
        path: dirs[d].path + '/' + entries[i].name,
        note: dirs[d].label + '  ' + Math.max(1, Math.round((entries[i].size || 0) / 1024)) + 'K'
      });
    }
    files.sort(function(a, b) { return a.name.toLowerCase().localeCompare(b.name.toLowerCase()); });
    books = books.concat(files);
  }
  return books;
}

// ── Project Gutenberg browse (via Gutendex) ───────────────────────────────
// Transient browse state (not persisted; module-level like mapsearch).
var GUTENDEX = 'https://gutendex.com/books/';
var _results = null;      // Gutendex results array
var _searching = false;
var _error = null;
var _downloading = null;  // id currently downloading
var _dlError = null;
var _openAfter = null;    // {name, path} to navigate to once a download lands

// Strip the Project Gutenberg license header/footer so the reader opens on the
// actual first page. Falls back to the raw text if the markers are missing.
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

function runSearch(env, q) {
  if (_searching) return;
  _searching = true; _results = null; _error = null; _dlError = null;
  var url = q
    ? GUTENDEX + '?search=' + encodeURIComponent(q)
    : GUTENDEX + '?sort=popular';
  env.http(url, {}, function (res) {
    _searching = false;
    var d = res && res.json;
    if (d && d.results && d.results.length) _results = d.results;
    else { _results = []; _error = q ? 'No matches' : 'Could not load catalog'; }
  });
}

function authorOf(b) {
  if (b && b.authors && b.authors.length) return b.authors[0].name;
  return 'Unknown';
}

// Turn a book title into a safe, readable filename stem.
function safeName(title) {
  return String(title || 'book')
    .replace(/[\/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60) || 'book';
}

function download(env, b) {
  if (_downloading) return;
  _downloading = b.id; _dlError = null;
  // Direct cache URL is a plain 200 (the format map's .txt.utf-8 is a 302).
  var url = 'https://www.gutenberg.org/cache/epub/' + b.id + '/pg' + b.id + '.txt';
  var name = b.title || ('Gutenberg #' + b.id);
  // Readable, unique filename so the shelf shows the title, not an id.
  var path = 'books/' + safeName(b.title) + ' (' + b.id + ').txt';
  env.http(url, {}, function (res) {
    _downloading = null;
    if (!res || !res.body || (res.status && res.status >= 400)) {
      _dlError = 'Download failed'; return;
    }
    var cleaned = stripBoilerplate(res.body);
    if (!env.fs.write(path, cleaned)) { _dlError = 'Save failed'; return; }
    // The file now lives on the books shelf; a rescan on the way back to the
    // library will surface it. Open it straight away.
    _openAfter = { name: name, path: VIBE_DATA + '/' + path };
  });
}

module.exports = {
  name: 'app.reader',
  params: {},

  init(env) {
    initState(env, { page: 0, brpage: 0, q: '', view: 'library' });
    // The old hardcoded books/*.txt list pointed at files that never existed;
    // state may still hold it, so always rescan.
    env.state.books = scanBooks(env);
  },

  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    if (s.view === 'browse') return this._handleBrowse(env);
    return this._handleLibrary(env);
  },

  _handleLibrary: function(env) {
    var s = env.state;
    if (handleBack(env)) return true;
    var hit = (env.input || {}).hit;

    if (hit === 'browse_btn') { s.view = 'browse'; s.brpage = 0; return true; }
    if (hit === 'refresh_btn') { s.books = scanBooks(env); s.page = 0; return true; }

    if (hit && hit.indexOf('del:') === 0) {
      var targets = env.cache('bookTargets') || {};
      var del = targets[hit.slice(4)];
      if (del && del.path) { env.fs.unlink(del.path); s.books = scanBooks(env); }
      return true;
    }
    if (hit && hit.indexOf('book:') === 0) {
      var t = (env.cache('bookTargets') || {})[hit.slice(5)];
      if (!t) return false;
      env.navigate('view.reader.book@full()', { name: t.name, path: t.path || '' });
      return true;
    }

    return pageListInput(env, { stateKey: 'page' }).changed;
  },

  _handleBrowse: function(env) {
    var s = env.state;
    var input = env.input || {};
    // Back (header tap, Escape, or system Back) returns to the library rather
    // than popping out of the app. backPressed() is how drawHeader's Back is
    // detected — there is no 'back_btn' hitzone.
    if (backPressed(env)) {
      s.view = 'library'; s.books = scanBooks(env); s.page = 0;
      return true;
    }

    var f = fieldInput(env, s, 'q', { id: 'q', focused: true, hideOnSubmit: false });
    if (f.submitted) { runSearch(env, s.q); return true; }
    if (input.hit === 'go_btn') { runSearch(env, s.q); return true; }

    if (input.hit && input.hit.indexOf('res:') === 0) {
      var b = _results && _results[parseInt(input.hit.slice(4), 10)];
      if (b) download(env, b);
      return true;
    }

    var moved = pageListInput(env, { stateKey: 'brpage' }).changed;
    return f.changed || moved;
  },

  render(ctx, env) {
    var s = env.state;
    // A download completed (async, outside onInput): open the new book.
    if (_openAfter) {
      var t = _openAfter; _openAfter = null;
      env.navigate('view.reader.book@full()', { name: t.name, path: t.path });
      return;
    }
    if (s.view === 'browse') { this._renderBrowse(ctx, env); return; }
    this._renderLibrary(ctx, env);
  },

  _renderLibrary: function(ctx, env) {
    var W = env.w, H = env.h, s = env.state;
    var books = s.books || [];

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Reader');
    y += GAP;

    var btnH = uiTouchSize(env, 56, { min: 52, max: 78 });
    var rescanW = Math.max(uiTouchSize(env, 96, { min: 88, max: 140 }), buttonWidth(ctx, 'Rescan'));
    var browseW = W - PAD * 2 - rescanW - GAP;
    drawButton(ctx, env, '+ Get free books', PAD, y, browseW, btnH, 'browse_btn', { filled: true });
    drawButton(ctx, env, 'Rescan', W - PAD - rescanW, y, rescanW, btnH, 'refresh_btn',
               { filled: env.input.pressed === 'refresh_btn' });
    y += btnH + GAP;

    ctx.setFont(FONT.small);
    var shelfNames = [];
    var dirs = shelves(env);
    for (var d = 0; d < dirs.length; d++) shelfNames.push(dirs[d].path);
    ctx.setColor('#000000');
    ctx.fillText(truncateText(ctx, shelfNames.join('  '), W - PAD * 2),
                 PAD, y + Math.floor((FONT.small) / 2));
    y += FONT.small + GAP;
    var ruleH = uiControlStroke(env);
    ctx.fillRect(PAD, y, W - PAD * 2, ruleH);
    y += ruleH + GAP;

    // 48px rows were unreadable at the Kindle's 1.875 scale; size from the text.
    ctx.setFont(FONT.body);
    var titleH = ctx.measureText('Mg').height;
    ctx.setFont(FONT.small);
    var noteH = ctx.measureText('Mg').height;
    var rowH = Math.max(uiTouchSize(env, 64, { min: 60, max: 96 }), titleH + noteH + GAP * 3);

    var pagerH = uiCompactPagerHeight(env);
    var listH = H - y - GAP - pagerH;
    var delW = uiTouchSize(env, 56, { min: 48, max: 72 });

    var targets = {};
    var res = pageList(ctx, env, {
      items: books.length, y: y, h: listH, rowH: rowH, stateKey: 'page',
      managed: true, indicator: false,
      renderItem: function(i, ix, iy, iw) {
        var book = books[i];
        var rowId = 'book:' + i;
        var deletable = !!book.path;
        var textW = iw - (deletable ? delW : 0);
        var pressed = env.input.pressed === rowId;
        if (pressed) {
          ctx.setColor('#000000');
          ctx.fillRect(0, iy, W, rowH);
          ctx.setColor('#FFFFFF');
        } else {
          ctx.setColor('#000000');
        }

        var ty = iy + Math.floor((rowH - titleH - noteH - GAP) / 2);
        ctx.setFont(FONT.body);
        ctx.fillText(truncateText(ctx, book.name, textW), ix, ty);
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, book.note || '', textW), ix, ty + titleH + GAP);

        if (deletable) {
          ctx.setColor(pressed ? '#FFFFFF' : '#000000');
          ctx.setFont(FONT.title);
          ctx.fillText('x', ix + iw - delW + Math.floor(delW / 3),
                       iy + Math.floor((rowH - FONT.title) / 2));
          env.hitZone(ix + iw - delW, iy, delW, rowH, 'del:' + i);
        }

        ctx.setColor('#000000');
        ctx.fillRect(PAD, iy + rowH - ruleH, W - PAD * 2, ruleH);
        env.hitZone(0, iy, W - (deletable ? delW : 0), rowH, rowId);
        targets[String(i)] = { name: book.name, path: book.path || '' };
      }
    });
    env.cache('bookTargets', targets);

    drawPageIndicator(ctx, env, res.page, res.totalPages, PAD, H - GAP - pagerH, W - PAD * 2, pagerH);
  },

  _renderBrowse: function(ctx, env) {
    var W = env.w, H = env.h, s = env.state;

    // Auto-load popular titles the first time browse is shown.
    if (!_results && !_searching && !_error) runSearch(env, '');

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'Free Books');
    y += GAP;

    var fieldH = uiTouchSize(env, 48, { min: 44, max: 68 });
    var goW = Math.max(uiTouchSize(env, 80, { min: 72, max: 120 }), buttonWidth(ctx, 'Go'));
    var fieldW = W - PAD * 2 - goW - GAP;
    inputField(ctx, env, s, 'q', {
      id: 'q', x: PAD, y: y, w: fieldW, h: fieldH, managed: true, focused: true,
      placeholder: 'Search title or author'
    });
    drawButton(ctx, env, 'Go', W - PAD - goW, y, goW, fieldH, 'go_btn', { filled: true });
    y += fieldH + GAP;

    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    if (_dlError) { centerText(ctx, _dlError, y + 4, W); y += FONT.small + GAP; }
    if (_downloading != null) { centerText(ctx, 'Downloading...', y + 4, W); return; }
    if (_searching) { ctx.setFont(FONT.body); centerText(ctx, 'Searching...', y + 30, W); return; }
    if (_error) { ctx.setFont(FONT.body); centerText(ctx, _error, y + 30, W); return; }
    if (!_results) { centerText(ctx, 'Loading popular titles...', y + 30, W); return; }

    ctx.setFont(FONT.body);
    var titleH = ctx.measureText('Mg').height;
    ctx.setFont(FONT.small);
    var authH = ctx.measureText('Mg').height;
    var rowH = Math.max(uiTouchSize(env, 76, { min: 68, max: 104 }), titleH + authH + GAP * 3);

    var pagerH = uiCompactPagerHeight(env);
    var listH = H - y - GAP - pagerH;
    var ruleH = uiControlStroke(env);

    var res = pageList(ctx, env, {
      items: _results.length, y: y, h: listH, rowH: rowH, stateKey: 'brpage',
      managed: true, indicator: false,
      renderItem: function(i, ix, iy, iw) {
        var b = _results[i];
        var rowId = 'res:' + i;
        if (env.input.pressed === rowId) {
          ctx.setColor('#000000'); ctx.fillRect(0, iy, W, rowH);
          ctx.setColor('#FFFFFF');
        } else {
          ctx.setColor('#000000');
        }
        var ty = iy + Math.floor((rowH - titleH - authH - GAP) / 2);
        ctx.setFont(FONT.body);
        ctx.fillText(truncateText(ctx, b.title || '(untitled)', iw), ix, ty);
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, authorOf(b), iw), ix, ty + titleH + GAP);

        ctx.setColor('#000000');
        ctx.fillRect(PAD, iy + rowH - ruleH, W - PAD * 2, ruleH);
        env.hitZone(0, iy, W, rowH, rowId);
      }
    });

    drawPageIndicator(ctx, env, res.page, res.totalPages, PAD, H - GAP - pagerH, W - PAD * 2, pagerH);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
