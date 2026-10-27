function cleanPath(path) {
  path = (path || '').trim();
  if (!path) return VIBE_ROOT;
  if (path[0] !== '/') path = VIBE_ROOT + '/' + path;
  while (path.length > 1 && path[path.length - 1] === '/') path = path.substring(0, path.length - 1);
  return path;
}

function parentPath(path, root) {
  root = root || VIBE_ROOT;
  path = cleanPath(path);
  if (path === root) return root;
  var i = path.lastIndexOf('/');
  if (i <= 0) return root;
  if (root === '/') return path.substring(0, i);
  var p = path.substring(0, i);
  return p === root || p.indexOf(root + '/') === 0 ? p : root;
}

function titleFor(path) {
  path = cleanPath(path);
  if (path === VIBE_ROOT) return 'Files';
  if (path.indexOf(VIBE_ROOT + '/') === 0) return path.substring(VIBE_ROOT.length + 1);
  return path;
}

// Location line under the header. The tail (where you actually are) is what
// matters, so a path too long to fit keeps its last two segments.
function pathLabel(ctx, path, maxW) {
  path = cleanPath(path);
  var rel = path === VIBE_ROOT ? '/'
    : (path.indexOf(VIBE_ROOT + '/') === 0 ? path.substring(VIBE_ROOT.length + 1) : path);
  if (ctx.measureText(rel).width <= maxW) return rel;
  var parts = rel.split('/');
  if (parts.length > 2) rel = '.../' + parts.slice(parts.length - 2).join('/');
  return truncateText(ctx, rel, maxW);
}

function isDirAt(env, path) {
  try { var st = env.fs.stat(path); return !!(st && st.isDir); } catch (e) { return false; }
}

// Where Files opens: the user's documents, not the widget source tree. iOS:
// the app's Documents; Kindle: /mnt/us/documents (the USB-visible shelf);
// Android: shared Documents, else the storage root. VIBE_DATA is the last resort.
function homeDir(env) {
  if (env.documents) return env.documents.directory();
  var tries = isKindle(env) ? ['/mnt/us/documents'] : ['/sdcard/Documents', '/sdcard'];
  for (var i = 0; i < tries.length; i++) if (isDirAt(env, tries[i])) return tries[i];
  return VIBE_DATA;
}

// The ".." row stops here: the Berrry tree, the iOS sandbox, or the filesystem root.
function rootFor(env, path) {
  if (path === VIBE_ROOT || path.indexOf(VIBE_ROOT + '/') === 0) return VIBE_ROOT;
  if (env.documents) {
    var d = env.documents.directory();
    if (path === d || path.indexOf(d + '/') === 0) return d;
  }
  return '/';
}

function setDirectory(s, path) {
  s.path = cleanPath(path);
  s.page = 0;
  s.inputFocus = null;
}

function openPath(env, s, path) {
  path = cleanPath(path);
  var st = env.fs.stat(path);
  if (st && st.isDir) setDirectory(s, path);
  else env.navigate('view.file@full()', { path: path });
}

function sortedEntries(entries) {
  entries.sort(function(a, b) {
    if (!!a.isDir !== !!b.isDir) return a.isDir ? -1 : 1;
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  return entries;
}

function collapsedDir(env, basePath, name) {
  var parts = [name];
  var path = basePath + '/' + name;
  for (var depth = 0; depth < 12; depth++) {
    var entries = env.fs.readDirStat(path);
    if (!entries || entries.length !== 1 || !entries[0].isDir) break;
    parts.push(entries[0].name);
    path += '/' + entries[0].name;
  }
  return { name: parts.join('/'), path: path };
}

module.exports = {
  name: 'app.files',
  params: {},

  init(env) {
    var p = env.params || {};
    initState(env, {
      path: cleanPath(p.path || homeDir(env)),
      inputPath: '',
      inputFocus: null,
      page: 0,
      expandedDir: -1,
    });
    // Older builds opened on (and saved) the widget tree root; move them home.
    if (!p.path && env.state.path === VIBE_ROOT) env.state.path = homeDir(env);
  },

  // Input is handled here; render() is draw-only. Row ids are page-relative
  // indices into a list only render can build, so render publishes the row
  // targets through env.cache for this handler to resolve.
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      return self._handleInput(env);
    });
  },

  _handleInput: function(env) {
    var s = env.state;
    var input = env.input || {};
    var hit = input.hit;

    if (handleBack(env)) return true;

    var field = fieldInput(env, s, 'inputPath', {
      id: 'path_input', focusKey: 'inputFocus', hideOnSubmit: true
    });
    if (field.submitted && s.inputPath) { openPath(env, s, s.inputPath); return true; }

    if (hit === 'top_btn') { setDirectory(s, homeDir(env)); return true; }
    if (hit === 'documents_home' && env.documents) { setDirectory(s, env.documents.directory()); return true; }
    if (hit === 'documents_import' && env.documents) {
      s.documentError = env.documents.import(s.path) ? '' : 'Cannot import here. Open Documents first.';
      return true;
    }
    if (hit === 'documents_open' && env.documents) {
      var imported = env.documents.status() || {};
      if (imported.state === 'imported' && imported.path) openPath(env, s, imported.path);
      return true;
    }
    if (hit === 'go_btn' && s.inputPath) { openPath(env, s, s.inputPath); return true; }

    if (hit && hit.indexOf('row:') === 0) {
      var targets = env.cache('rowTargets') || {};
      var row = targets[hit.slice(4)];
      if (!row) return false;
      if (row.isDir) setDirectory(s, row.path);
      else env.navigate('view.file@full()', { path: row.path });
      return true;
    }

    var totalPages = env.cache('totalPages') || 1;
    var before = s.page || 0;
    var page = before;
    var sw = input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left') page++;
      if (sw.dir === 'right') page--;
    }
    var key = input.key;
    if (!s.inputFocus) {
      if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'Page_Down' || key === ' ' || key === 'j') page++;
      if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'Page_Up' || key === 'k') page--;
    }
    if (hit === '_page_next') page++;
    if (hit === '_page_prev') page--;
    s.page = Math.max(0, Math.min(page, totalPages - 1));
    return s.page !== before || field.changed;
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;
    s.path = cleanPath(s.path || VIBE_ROOT);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Centered app title, never the path: a long path left-truncated into the
    // header collided with Back and broke the centered-title convention.
    var y = drawHeader(ctx, env, 'Files');

    if (env.documents) {
      ctx.setFont(FONT.body);
      var documentsH = uiTouchSize(env, 60, { min: 56, max: 78 });
      var documentsW = (W - PAD * 2 - GAP) / 2;
      drawButton(ctx, env, 'Documents', PAD, y, documentsW, documentsH, 'documents_home');
      drawButton(ctx, env, 'Import', PAD + documentsW + GAP, y, documentsW, documentsH, 'documents_import');
      y += documentsH + GAP;
      var documentStatus = env.documents.status() || {};
      var documentMessage = s.documentError || documentStatus.error ||
        (documentStatus.state === 'copying' ? 'Importing...' : documentStatus.state === 'imported' ? 'File imported' : '');
      if (documentMessage) {
        ctx.setFont(FONT.small);
        ctx.fillText(truncateText(ctx, documentMessage, W - PAD * 2), PAD, y);
        y += ctx.measureText('M').height + GAP;
      }
      if (documentStatus.state === 'imported' && documentStatus.path) {
        ctx.setFont(FONT.body);
        drawButton(ctx, env, 'Open imported file', PAD, y, W - PAD * 2, documentsH, 'documents_open');
        y += documentsH + GAP;
      }
    }

    // Current location gets its own line, right-truncated so the leading
    // (meaningful) segments stay readable.
    ctx.setFont(FONT.small);
    ctx.setColor('#000000');
    var pathText = pathLabel(ctx, s.path, W - PAD * 2);
    if (env.documents) {
      var homePath = env.documents.directory();
      if (s.path === homePath || s.path.indexOf(homePath + '/') === 0)
        pathText = truncateText(ctx, 'Documents' + s.path.substring(homePath.length), W - PAD * 2);
    }
    var pathM = ctx.measureText(pathText);
    ctx.fillText(pathText, PAD, y);
    y += pathM.height + GAP;

    ctx.setFont(FONT.body);
    var fieldH = uiTouchSize(env, 64, { min: 60, max: 82 });
    var topW = Math.max(uiTouchSize(env, 64, { min: 62, max: 90 }), buttonWidth(ctx, 'Home'));
    var goW = Math.max(uiTouchSize(env, 56, { min: 56, max: 78 }), buttonWidth(ctx, 'Go'));
    var inputCols = layoutX(PAD, W - PAD * 2).split([topW, -1, goW], GAP);

    drawButton(ctx, env, 'Home', inputCols[0].x, y, inputCols[0].w, fieldH, 'top_btn');
    inputField(ctx, env, s, 'inputPath', {
      id: 'path_input',
      focusKey: 'inputFocus',
      managed: true,
      x: inputCols[1].x,
      y: y,
      w: inputCols[1].w,
      h: fieldH,
      placeholder: 'path...',
      lineWidth: uiControlStroke(env),
      focusLineWidth: uiSize(RULE, env, { min: RULE, max: RULE + 2 }),
      hideOnSubmit: true
    });
    drawButton(ctx, env, 'Go', inputCols[2].x, y, inputCols[2].w, fieldH, 'go_btn', { filled: true, size: FONT.body });

    // Round 4: air between the field row and the list, not another rule;
    // the rows carry their own separators.
    y += fieldH + GAP * 2;

    var rawEntries = env.fs.readDirStat(s.path);
    var entries = rawEntries ? sortedEntries(rawEntries) : null;
    var rows = [];
    var directoryRoot = rootFor(env, s.path);
    if (s.path !== directoryRoot) rows.push({ name: '..', isDir: true, path: parentPath(s.path, directoryRoot), up: true });
    if (entries) {
      for (var i = 0; i < entries.length; i++) {
        var name = entries[i].name;
        var path = s.path + '/' + name;
        if (entries[i].isDir) {
          var collapsed = collapsedDir(env, s.path, name);
          name = collapsed.name;
          path = collapsed.path;
        }
        rows.push({
          name: name,
          isDir: entries[i].isDir,
          size: entries[i].size || 0,
          path: path
        });
      }
    }

    var rowH = uiTouchSize(env, 48);
    var pagerH = uiCompactPagerHeight(env);
    var listH = H - y - GAP - pagerH;
    var rowsPerPage = Math.max(1, Math.floor(listH / rowH));
    var totalPages = Math.max(1, Math.ceil(rows.length / rowsPerPage));
    if (s.page == null) s.page = 0;
    if (s.page >= totalPages) s.page = totalPages - 1;
    if (s.page < 0) s.page = 0;
    // onInput cannot rebuild the row list, so publish what it needs to clamp.
    env.cache('totalPages', totalPages);

    var start = s.page * rowsPerPage;
    var end = Math.min(start + rowsPerPage, rows.length);

    var rowTargets = {};
    ctx.clip(0, y, W, listH);
    if (!entries) {
      ctx.setFont(FONT.body);
      ctx.fillText('Could not read directory', PAD, y + 8);
    } else if (rows.length === 0) {
      ctx.setFont(FONT.body);
      ctx.fillText('(empty)', PAD, y + 8);
    } else {
      for (var r = start; r < end; r++) {
        var row = rows[r];
        var ry = y + (r - start) * rowH;
        var rowId = 'row:' + r;
        var pressed = env.input.pressed === rowId;
        if (pressed) {
          ctx.setColor('#000000');
          ctx.fillRect(0, ry, W, rowH);
          ctx.setColor('#FFFFFF');
        }
        // Every row starts its name at the same x; the '>' marker lives in a
        // fixed-width gutter so files and directories line up.
        ctx.setFont(FONT.body);
        var markW = ctx.measureText('>').width;
        var nameX = PAD + markW + GAP;
        var label = row.name + (row.isDir && !row.up ? '/' : '');
        var labelY = ry + Math.floor((rowH - ctx.measureText('M').height) / 2);
        var labelW = W - PAD - nameX;
        if (!row.isDir) {
          var sizeText = '' + row.size + 'b';
          ctx.setFont(FONT.small);
          var sm = ctx.measureText(sizeText);
          labelW = Math.max(1, labelW - sm.width - GAP * 2);
          ctx.fillText(sizeText, W - PAD - sm.width, ry + Math.floor((rowH - sm.height) / 2));
        }
        ctx.setFont(FONT.body);
        if (row.isDir) ctx.fillText('>', PAD, labelY);
        ctx.fillText(truncateText(ctx, label, labelW), nameX, labelY);
        if (pressed) ctx.setColor('#000000');
        ctx.fillRect(PAD, ry + rowH - RULE, W - PAD * 2, RULE);
        env.hitZone(0, ry, W, rowH, rowId);
        rowTargets[String(r)] = { path: row.path, isDir: !!row.isDir };
      }
    }
    ctx.unclip();
    env.cache('rowTargets', rowTargets);

    drawPageIndicator(ctx, env, s.page, totalPages, PAD, H - GAP - pagerH, W - PAD * 2, pagerH);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
