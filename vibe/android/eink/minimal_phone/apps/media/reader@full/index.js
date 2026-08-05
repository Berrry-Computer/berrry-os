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
  if (isEinkSlow(env)) dirs.unshift({ path: '/mnt/us/documents', label: 'documents' });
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
        name: entries[i].name,
        path: dirs[d].path + '/' + entries[i].name,
        note: dirs[d].label + '  ' + Math.max(1, Math.round((entries[i].size || 0) / 1024)) + 'K'
      });
    }
    files.sort(function(a, b) { return a.name.toLowerCase().localeCompare(b.name.toLowerCase()); });
    books = books.concat(files);
  }
  return books;
}

module.exports = {
  name: 'app.reader',
  params: {},

  init(env) {
    initState(env, { page: 0 });
    // The old hardcoded books/*.txt list pointed at files that never existed;
    // state may still hold it, so always rescan.
    env.state.books = scanBooks(env);
  },

  // Input is handled here; render() is draw-only. Row ids index a scanned list,
  // so render publishes the targets through env.cache.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    if (handleBack(env)) return true;
    var hit = (env.input || {}).hit;

    if (hit === 'refresh_btn') {
      env.state.books = scanBooks(env);
      env.state.page = 0;
      return true;
    }

    if (hit && hit.indexOf('book:') === 0) {
      var targets = env.cache('bookTargets') || {};
      var book = targets[hit.slice(5)];
      if (!book) return false;
      env.navigate('view.reader.book@full()', { name: book.name, path: book.path || '' });
      return true;
    }

    return pageListInput(env, { stateKey: 'page' }).changed;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;
    var books = s.books || [];

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    var y = drawHeader(ctx, env, 'Reader');
    y += GAP;

    var btnH = uiTouchSize(env, 56, { min: 52, max: 78 });
    var btnW = Math.max(uiTouchSize(env, 110, { min: 100, max: 160 }), buttonWidth(ctx, 'Rescan'));
    drawButton(ctx, env, 'Rescan', W - PAD - btnW, y, btnW, btnH, 'refresh_btn',
               { filled: env.input.pressed === 'refresh_btn' });

    ctx.setFont(FONT.small);
    var shelfNames = [];
    var dirs = shelves(env);
    for (var d = 0; d < dirs.length; d++) shelfNames.push(dirs[d].path);
    ctx.fillText(truncateText(ctx, shelfNames.join('  '), W - PAD * 2 - btnW - GAP),
                 PAD, y + Math.floor((btnH - ctx.measureText('M').height) / 2));

    y += btnH + GAP;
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

    var targets = {};
    var res = pageList(ctx, env, {
      items: books.length, y: y, h: listH, rowH: rowH, stateKey: 'page',
      managed: true, indicator: false,
      renderItem: function(i, ix, iy, iw) {
        var book = books[i];
        var rowId = 'book:' + i;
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
        ctx.fillText(truncateText(ctx, book.name, iw), ix, ty);
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, book.note || '', iw), ix, ty + titleH + GAP);

        ctx.setColor('#000000');
        ctx.fillRect(PAD, iy + rowH - ruleH, W - PAD * 2, ruleH);
        env.hitZone(0, iy, W, rowH, rowId);
        targets[String(i)] = { name: book.name, path: book.path || '' };
      }
    });
    env.cache('bookTargets', targets);

    drawPageIndicator(ctx, env, res.page, res.totalPages, PAD, H - GAP - pagerH, W - PAD * 2, pagerH);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
