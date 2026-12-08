// Reader library. Two views:
//   library  - books on device: built-in sample + text files found on the
//              shelves (vibe/data/books, plus /mnt/us/documents on Kindle).
//   browse   - search Project Gutenberg via the keyless Gutendex API and
//              download a book's plain text into books/gutenberg-<id>.txt,
//              which then shows up on the library shelf like any other file.
//
// A third view, the book itself, is this app's own parameterized instance
// (app.reader@full() with {name, path}); its code lives in _book.js.
//
// Input is handled in onInput; render() is draw-only (the native runner clears
// the input pulse before render when a widget exports onInput).

var book = require('./_book.js');

function isBook(env) {
  var p = env.params || {};
  return typeof p.name === 'string';
}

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
var _dlTitle = null;      // title shown in the progress panel
var _dlStart = 0;         // epoch ms the download began (for elapsed display)
var _dlToken = 0;         // bumped to invalidate an in-flight download (cancel)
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

// Map of Gutenberg id -> absolute shelf path for books already downloaded, so
// the catalog can mark them and open instead of downloading again. Matches both
// the current "<title> (<id>).txt" naming and the older "gutenberg-<id>.txt".
function downloadedById(env) {
  var map = {};
  var names = env.fs.readDir(VIBE_DATA + '/books') || [];
  for (var i = 0; i < names.length; i++) {
    var m = names[i].match(/\((\d+)\)\.txt$/i) || names[i].match(/gutenberg-(\d+)\.txt$/i);
    if (m) map[m[1]] = VIBE_DATA + '/books/' + names[i];
  }
  return map;
}

function openBook(env, name, absPath) {
  env.navigate('app.reader@full()', { name: name, path: absPath });
}

function cancelDownload(env) {
  _dlToken++;              // any in-flight callback for the old token is ignored
  _downloading = null; _dlTitle = null;
  _dlError = 'Download cancelled';
  env.cancelTimers();
}

function download(env, b) {
  if (_downloading) return;
  var name = b.title || ('Gutenberg #' + b.id);

  // Already on the shelf: open it, never refetch.
  var have = downloadedById(env)[String(b.id)];
  if (have) { openBook(env, name, have); return; }

  _downloading = b.id; _dlTitle = name; _dlError = null;
  _dlStart = Number(env.system.time); _dlToken++;
  var myToken = _dlToken;
  env.timer(1000); // refresh the elapsed-time readout while it runs

  // Direct cache URL is a plain 200 (the format map's .txt.utf-8 is a 302).
  var url = 'https://www.gutenberg.org/cache/epub/' + b.id + '/pg' + b.id + '.txt';
  // Readable, unique filename so the shelf shows the title, not an id.
  var path = 'books/' + safeName(b.title) + ' (' + b.id + ').txt';
  env.http(url, {}, function (res) {
    if (myToken !== _dlToken) return;   // cancelled or superseded — drop result
    _downloading = null; _dlTitle = null;
    env.cancelTimers();
    if (!res || !res.body || (res.status && res.status >= 400)) {
      _dlError = 'Download failed — try again'; return;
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
    if (isBook(env)) { book.init(env); return; }
    initState(env, { page: 0, brpage: 0, q: '', view: 'library' });
    // The old hardcoded books/*.txt list pointed at files that never existed;
    // state may still hold it, so always rescan.
    env.state.books = scanBooks(env);
  },

  onInput(events, env) {
    if (isBook(env)) return eachInputEvent(env, events, book.onInput);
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

    if (hit === 'browse_btn' && !netUnavailable(env)) { viewSlide(env, 1); s.view = 'browse'; s.brpage = 0; return true; }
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
      env.navigate('app.reader@full()', { name: t.name, path: t.path || '' });
      return true;
    }

    return pageListInput(env, { stateKey: 'page' });
  },

  _handleBrowse: function(env) {
    var s = env.state;
    var input = env.input || {};

    // While a download is in flight the panel owns the screen: only Cancel or
    // Back (which cancels) do anything.
    if (_downloading != null) {
      if (input.hit === 'cancel_dl' || backPressed(env)) cancelDownload(env);
      return claimed();
    }

    // Back (header tap, Escape, or system Back) returns to the library rather
    // than popping out of the app. backPressed() is how drawHeader's Back is
    // detected — there is no 'back_btn' hitzone.
    if (backPressed(env)) {
      viewSlide(env, -1);
      s.view = 'library'; s.books = scanBooks(env); s.page = 0;
      return claimed();
    }

    var f = fieldInput(env, s, 'q', { id: 'q', focused: true, hideOnSubmit: false });
    if (f.submitted) { runSearch(env, s.q); return true; }
    if (input.hit === 'go_btn') { runSearch(env, s.q); return true; }

    if (input.hit && input.hit.indexOf('res:') === 0) {
      var b = _results && _results[parseInt(input.hit.slice(4), 10)];
      if (b) download(env, b);   // opens directly if already on the shelf
      return true;
    }

    var moved = pageListInput(env, { stateKey: 'brpage' }).changed;
    return f.changed || moved;
  },

  // Retained tree (uiTreeMode) for the library and the book: header, the
  // library's action card and its books as a ui.pageList, or the book's
  // pages as a ui.pager. Browse (the Gutenberg search) keeps immediate
  // render: layout() returns null there. Without a layer engine render()
  // paints the same tree.
  layout(env) { return uiTreeMode(env) ? readerTree(env) : null; },

  render(ctx, env) {
    var s = env.state;
    // A download completed (async, outside onInput): open the new book.
    if (!isBook(env) && _openAfter) {
      var t = _openAfter; _openAfter = null;
      env.navigate('app.reader@full()', { name: t.name, path: t.path });
      return;
    }
    if (!isBook(env) && s.view === 'browse') { this._renderBrowse(ctx, env); return; }
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, readerTree(env));
  },

  _libraryTree: function(env) {
    var W = env.w, H = env.h, s = env.state;
    var books = s.books || [];
    var mc = env._ctx;

    var hdr = ui.header(env, 'Reader');
    var y = uiHeaderHeight(env);

    var btnH = uiTouchSize(env, 56, { min: 52, max: 78 });
    // The free-book catalog (Gutenberg) needs the network; without it the
    // library is only what is already on the device, and Rescan gets the row.
    var online = !netUnavailable(env);
    // Rescan's width is measured at the header title's font, as render() did.
    mc.save();
    mc.setFont(FONT.title, 'bold');
    var rescanW = online ? Math.max(uiTouchSize(env, 96, { min: 88, max: 140 }), buttonWidth(mc, 'Rescan'))
                         : W - PAD * 2;
    mc.restore();
    var ruleH = uiControlStroke(env);
    var topY = y;
    var pressed = env.input.pressed || null;  // lint-render-input: allow
    var top = ui.canvas({
      key: 'actions', x: 0, y: topY, w: W, h: btnH + GAP + FONT.small + GAP + ruleH + GAP,
      origin: 'widget', zones: true, transition: _UI_CUT,
      deps: [W, topY, btnH, rescanW, online, isKindle(env), pressed],
      draw: function(ctx) {
        var y = topY;
        ctx.setColor(THEME.ink);
        if (online) {
          var browseW = W - PAD * 2 - rescanW - GAP;
          drawButton(ctx, env, '+ Get free books', PAD, y, browseW, btnH, 'browse_btn', { filled: true, size: FONT.body });
        }
        drawButton(ctx, env, 'Rescan', W - PAD - rescanW, y, rescanW, btnH, 'refresh_btn',
                   { filled: env.input.pressed === 'refresh_btn', size: FONT.body });  // lint-render-input: allow
        y += btnH + GAP;

        // Where books come from, in words (the raw folder paths meant nothing).
        ctx.setFont(FONT.small);
        ctx.setColor(THEME.ink);
        var where = isKindle(env) ? 'Your Kindle documents and downloaded books'
                                  : (online ? 'Downloaded books' : 'Books on this device');
        ctx.fillText(truncateText(ctx, where, W - PAD * 2),
                     PAD, y + Math.floor((FONT.small) / 2));
        y += FONT.small + GAP;
        ctx.fillRect(PAD, y, W - PAD * 2, ruleH);
      }
    }).enter({ opacity: 1, scale: 1 });
    y += btnH + GAP + FONT.small + GAP + ruleH + GAP;

    // 48px rows were unreadable at the Kindle's 1.875 scale; size from the text.
    mc.save();
    mc.setFont(FONT.body);
    var titleH = mc.measureText('Mg').height;
    mc.setFont(FONT.small);
    var noteH = mc.measureText('Mg').height;
    mc.restore();
    var rowH = Math.max(uiTouchSize(env, 64, { min: 60, max: 96 }), titleH + noteH + GAP * 3);

    var pagerH = uiCompactPagerHeight(env);
    var listH = H - y - GAP - pagerH;
    var delW = uiTouchSize(env, 56, { min: 48, max: 72 });

    // Row targets for onInput, by index (every book, not only the page drawn).
    var targets = {};
    for (var bi = 0; bi < books.length; bi++)
      targets[String(bi)] = { name: books[bi].name, path: books[bi].path || '' };
    env.cache('bookTargets', targets);

    var kids = [hdr, top];
    kids.push(ui.pageList(env, {
      items: books.length, y: y, h: listH, rowH: rowH, stateKey: 'page',
      indicator: { x: PAD, y: H - GAP - pagerH, w: W - PAD * 2, h: pagerH },
      // A page repaints when the shelf changes.
      version: [books.map(function(b) { return b.name + '|' + (b.path || '') + '|' + (b.note || ''); }),
                titleH, noteH, delW, ruleH],
      renderItem: function(i, ix, iy, iw, ctx) {
        var book = books[i];
        var rowId = 'book:' + i;
        var deletable = !!book.path;
        var textW = iw - (deletable ? delW : 0);
        var pressed = env.input.pressed === rowId;  // lint-render-input: allow
        if (pressed) {
          ctx.setColor(THEME.ink);
          ctx.fillRect(0, iy, W, rowH);
          ctx.setColor(THEME.bg);
        } else {
          ctx.setColor(THEME.ink);
        }

        var ty = iy + Math.floor((rowH - titleH - noteH - GAP) / 2);
        ctx.setFont(FONT.body, 'bold');
        ctx.fillText(truncateText(ctx, book.name, textW), ix, ty);
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, book.note || '', textW), ix, ty + titleH + GAP);

        if (deletable) {
          ctx.setColor(pressed ? '#FFFFFF' : '#000000');
          drawRowClose(ctx, env, iy, rowH);   // icon only; hit zone below keeps its id/size
          env.hitZone(ix + iw - delW, iy, delW, rowH, 'del:' + i);
        }

        ctx.setColor(THEME.ink);
        ctx.fillRect(PAD, iy + rowH - ruleH, W - PAD * 2, ruleH);
        env.hitZone(0, iy, W - (deletable ? delW : 0), rowH, rowId);
      }
    }));
    // Only the built-in sample: tell a first-time reader how books get in,
    // under the sample row, instead of leaving the shelf blank.
    if (books.length === 1 && !books[0].path) {
      var hintY = y + rowH + PAD;
      var hint = {
        title: 'Your shelf is empty',
        body: online ? 'Tap + Get free books for public-domain classics from Project Gutenberg. Downloads land here.'
                     : (isKindle(env) ? 'Books in your Kindle documents folder show up here. Tap Rescan after adding some.'
                                      : 'Plain-text books saved on this device show up here. Tap Rescan after adding some.')
      };
      kids.push(ui.canvas({
        key: 'shelfHint', x: 0, y: hintY, w: W, h: Math.max(1, H - hintY), origin: 'widget',
        transition: _UI_CUT, deps: [W, H, hintY, hint],
        draw: function(ctx) { drawEmptyState(ctx, env, hintY, hint); }
      }).enter({ opacity: 1, scale: 1 }));
    }

    return ui.zstack({ key: 'library' }, kids);
  },

  _renderBrowse: function(ctx, env) {
    var W = env.w, H = env.h, s = env.state;

    // Auto-load popular titles the first time browse is shown.
    if (!_results && !_searching && !_error) runSearch(env, '');

    ctx.clear(THEME.bg);
    ctx.setColor(THEME.ink);
    var y = drawHeader(ctx, env, 'Free books');

    var fieldH = uiTouchSize(env, 48, { min: 44, max: 68 });
    var goW = Math.max(uiTouchSize(env, 80, { min: 72, max: 120 }), buttonWidth(ctx, 'Go'));
    var fieldW = W - PAD * 2 - goW - GAP;
    inputField(ctx, env, s, 'q', {
      id: 'q', x: PAD, y: y, w: fieldW, h: fieldH, managed: true, focused: true,
      placeholder: 'Search title or author'
    });
    drawButton(ctx, env, 'Go', W - PAD - goW, y, goW, fieldH, 'go_btn', { filled: true, size: FONT.body });
    y += fieldH + GAP;

    // Download in progress: full panel with elapsed time + Cancel.
    if (_downloading != null) { this._renderDownloadPanel(ctx, env, y); return; }

    ctx.setFont(FONT.small);
    ctx.setColor(THEME.ink);
    if (_dlError) { centerText(ctx, _dlError, y + GAP, W); y += FONT.small + GAP; }
    if (_searching) { ctx.setFont(FONT.body); centerText(ctx, 'Searching...', y + GAP * 2, W); return; }
    if (_error) { ctx.setFont(FONT.body); centerText(ctx, _error, y + GAP * 2, W); return; }
    if (!_results) { centerText(ctx, 'Loading popular titles...', y + GAP * 2, W); return; }

    var have = downloadedById(env);   // ids already on the shelf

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
        var inLib = !!have[String(b.id)];
        var pressed = env.input.pressed === rowId;
        if (pressed) {
          ctx.setColor(THEME.ink); ctx.fillRect(0, iy, W, rowH);
          ctx.setColor(THEME.bg);
        } else {
          ctx.setColor(THEME.ink);
        }

        // Right-aligned "In library" tag; title wraps before it.
        var tagW = 0;
        if (inLib) {
          ctx.setFont(FONT.small);
          var tag = 'In library';
          tagW = ctx.measureText(tag).width + GAP;
          ctx.fillText(tag, ix + iw - tagW + GAP, iy + Math.floor((rowH - authH) / 2));
        }

        var ty = iy + Math.floor((rowH - titleH - authH - GAP) / 2);
        ctx.setFont(FONT.body, 'bold');
        ctx.fillText(truncateText(ctx, b.title || '(untitled)', iw - tagW), ix, ty);
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, authorOf(b), iw - tagW), ix, ty + titleH + GAP);

        ctx.setColor(THEME.ink);
        ctx.fillRect(PAD, iy + rowH - ruleH, W - PAD * 2, ruleH);
        env.hitZone(0, iy, W, rowH, rowId);
      }
    });

    drawPageIndicator(ctx, env, res.page, res.totalPages, PAD, H - GAP - pagerH, W - PAD * 2, pagerH);
  },

  _renderDownloadPanel: function(ctx, env, y) {
    var W = env.w, H = env.h;
    var cx = Math.floor(W / 2);
    var panelY = y + Math.floor((H - y) / 3);

    ctx.setColor(THEME.ink);
    ctx.setFont(FONT.title, 'bold');
    centerText(ctx, 'Downloading', panelY, W);
    panelY += FONT.title + GAP;

    ctx.setFont(FONT.body);
    centerText(ctx, truncateText(ctx, _dlTitle || '', W - PAD * 2), panelY, W);
    panelY += FONT.body + GAP * 2;

    // No byte-level progress from env.http, so show elapsed time as the live
    // activity signal (refreshed once a second by the running timer).
    var elapsed = Math.max(0, Math.floor((Number(env.system.time) - _dlStart) / 1000));
    ctx.setFont(FONT.body);
    centerText(ctx, elapsed + 's', panelY, W);
    panelY += FONT.body + GAP;

    if (elapsed >= 12) {
      ctx.setFont(FONT.small);
      centerText(ctx, 'Taking a while — you can cancel and retry.', panelY, W);
      panelY += FONT.small + GAP;
    }

    var btnW = Math.max(uiTouchSize(env, 160, { min: 140, max: 220 }), buttonWidth(ctx, 'Cancel'));
    var btnH = uiTouchSize(env, 52, { min: 48, max: 72 });
    drawButton(ctx, env, 'Cancel', cx - Math.floor(btnW / 2), panelY + GAP, btnW, btnH, 'cancel_dl',
               { filled: env.input.pressed === 'cancel_dl', size: FONT.body });
  },

  destroy(env) {
    env.cancelTimers();
    if (isBook(env)) book.destroy(env);
  }
};

function readerTree(env) {
  if (isBook(env)) return book.tree(env);
  if (env.state.view === 'browse') return null;   // immediate render
  return module.exports._libraryTree(env);
}
