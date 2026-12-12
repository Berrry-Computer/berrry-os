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

// Folders picked from other providers (iCloud Drive, On My iPad, a repo):
// lib/_folders.js, iOS security-scoped bookmarks. [] elsewhere.
var Folders = require('_folders');

// The ".." row stops here: the Berrry tree, the iOS sandbox, a linked
// folder, or the filesystem root.
function rootFor(env, path) {
  if (path === VIBE_ROOT || path.indexOf(VIBE_ROOT + '/') === 0) return VIBE_ROOT;
  var linked = Folders.containing(env, path);
  if (linked) return linked.path;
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
    // A saved place that is gone (iOS moves the container on every install,
    // a linked folder was removed) opens home instead of an unreadable path.
    if (!p.path && !isDirAt(env, env.state.path)) env.state.path = homeDir(env);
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
    if (hit === 'folder_add') {
      s.documentError = Folders.pick(env) ? '' : 'The folder picker is busy.';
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

    // Paging: the tree's ui.pageList (pageListInput hands it to its pager).
    // While the path field has the keyboard, keys are its own.
    var before = s.page || 0;
    var r = pageListInput(env, { stateKey: 'page', wrap: false, keys: s.inputFocus ? false : 'all' });
    var key = input.key, step = 0;
    if (!s.inputFocus) {
      if (key === 'Page_Down' || key === ' ' || key === 'j') step = 1;
      if (key === 'Page_Up' || key === 'k') step = -1;
    }
    if (step) s.page = Math.max(0, Math.min(before + step, (r ? r.totalPages : env.cache('totalPages') || 1) - 1));
    return s.page !== before || field.changed || !!(r && r.repaint);
  },

  // Retained tree (uiTreeMode): header card, the location/buttons card, the
  // path field as its own card (keystrokes, caret) and the listing as a
  // ui.pageList (one kept canvas per page) with its indicator. Without a
  // layer engine render() paints the same tree.
  layout(env) { return uiTreeMode(env) ? filesTree(env) : null; },

  render(ctx, env) {
    ctx.clear(THEME.bg);
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, filesTree(env));
  },

  destroy(env) {
    env.cancelTimers();
  }
};

// Rows of the current directory: '..' first (unless at the root), then
// directories, then files; a chain of single subdirectories collapses.
function listRows(env, s) {
  var rawEntries = env.fs.readDirStat(s.path);
  var entries = rawEntries ? sortedEntries(rawEntries) : null;
  var rows = [];
  var directoryRoot = rootFor(env, s.path);
  if (s.path !== directoryRoot) rows.push({ name: '..', isDir: true, path: parentPath(s.path, directoryRoot), up: true });
  // Linked folders sit at the top of Documents, ahead of its own entries.
  if (env.documents && s.path === env.documents.directory()) {
    var linked = Folders.list(env);
    for (var li = 0; li < linked.length; li++) {
      if (linked[li].ok) rows.push({ name: '[' + linked[li].name + ']', isDir: true, path: linked[li].path, linked: true });
    }
  }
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
  return { entries: entries, rows: rows };
}

function filesTree(env) {
  var W = env.w;
  var H = env.h;
  var s = env.state;
  s.path = cleanPath(s.path || VIBE_ROOT);
  var mc = env._ctx;
  mc.save();

  // Centered app title, never the path: a long path left-truncated into the
  // header collided with Back and broke the centered-title convention.
  var top = uiHeaderSlots(env, 'Files').top;
  var y = top;

  var docs = null;
  if (env.documents) {
    var documentsH = uiTouchSize(env, 60, { min: 56, max: 78 });
    var documentStatus = env.documents.status() || {};
    var folderStatus = Folders.available(env) ? Folders.status(env) : null;
    if (folderStatus && folderStatus.state === 'picking') env.timer(400);
    else if (folderStatus && folderStatus.state === 'added' && folderStatus.path && s.folderAdded !== folderStatus.id) {
      s.folderAdded = folderStatus.id;     // once per pick: open what was added
      setDirectory(s, folderStatus.path);
    }
    var documentMessage = s.documentError || documentStatus.error ||
      (folderStatus && folderStatus.state === 'picking' ? 'Choose a folder...' : '') ||
      (folderStatus && folderStatus.state === 'error' ? folderStatus.error : '') ||
      (documentStatus.state === 'copying' ? 'Importing...' : documentStatus.state === 'imported' ? 'File imported' : '');
    var imported = documentStatus.state === 'imported' && documentStatus.path;
    docs = { y: y, h: documentsH, message: documentMessage, imported: !!imported, folders: !!folderStatus };
    y += documentsH + GAP;
    if (documentMessage) {
      mc.setFont(FONT.small);
      y += mc.measureText('M').height + GAP;
    }
    if (imported) y += documentsH + GAP;
  }

  // Current location gets its own line, right-truncated so the leading
  // (meaningful) segments stay readable.
  mc.setFont(FONT.small);
  var pathText = pathLabel(mc, s.path, W - PAD * 2);
  if (env.documents) {
    var homePath = env.documents.directory();
    if (s.path === homePath || s.path.indexOf(homePath + '/') === 0)
      pathText = truncateText(mc, 'Documents' + s.path.substring(homePath.length), W - PAD * 2);
  }
  var inFolder = Folders.containing(env, s.path);
  if (inFolder) pathText = truncateText(mc, inFolder.name + s.path.substring(inFolder.path.length), W - PAD * 2);
  var pathY = y;
  y += mc.measureText(pathText).height + GAP;

  mc.setFont(FONT.body);
  var fieldH = uiTouchSize(env, 64, { min: 60, max: 82 });
  var topW = Math.max(uiTouchSize(env, 64, { min: 62, max: 90 }), buttonWidth(mc, 'Home'));
  // Go is drawn filled (bold): measure it bold, with a GAP of slack, or a
  // 420 dpi screen cuts it to "..." inside its own button.
  mc.setFont(FONT.body, 'bold');
  var goW = Math.max(uiTouchSize(env, 56, { min: 56, max: 78 }), buttonWidth(mc, 'Go') + GAP * 2);
  mc.restore();
  var inputCols = layoutX(PAD, W - PAD * 2).split([topW, -1, goW], GAP);
  var fieldY = y;

  // Round 4: air between the field row and the list, not another rule;
  // the rows carry their own separators.
  y += fieldH + GAP * 2;
  var listY = y;

  var chrome = ui.canvas({
    key: 'chrome', x: 0, y: top, w: W, h: listY - top, origin: 'widget', zones: true,
    deps: [W, H, pathText, docs, inputCols, fieldH], transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor(THEME.bg);
      ctx.fillRect(0, top, W, listY - top);
      ctx.setColor(THEME.ink);
      if (docs) {
        ctx.setFont(FONT.body);
        var nb = docs.folders ? 3 : 2;
        var documentsW = (W - PAD * 2 - GAP * (nb - 1)) / nb;
        var dy = docs.y;
        drawButton(ctx, env, 'Documents', PAD, dy, documentsW, docs.h, 'documents_home');
        drawButton(ctx, env, 'Import', PAD + documentsW + GAP, dy, documentsW, docs.h, 'documents_import');
        if (docs.folders) drawButton(ctx, env, 'Folder+', PAD + (documentsW + GAP) * 2, dy, documentsW, docs.h, 'folder_add');
        dy += docs.h + GAP;
        if (docs.message) {
          ctx.setFont(FONT.small);
          ctx.fillText(truncateText(ctx, docs.message, W - PAD * 2), PAD, dy);
          dy += ctx.measureText('M').height + GAP;
        }
        if (docs.imported) {
          ctx.setFont(FONT.body);
          drawButton(ctx, env, 'Open imported file', PAD, dy, W - PAD * 2, docs.h, 'documents_open');
        }
      }
      ctx.setFont(FONT.small);
      ctx.setColor(THEME.ink);
      ctx.fillText(pathText, PAD, pathY);

      ctx.setFont(FONT.body);
      drawButton(ctx, env, 'Home', inputCols[0].x, fieldY, inputCols[0].w, fieldH, 'top_btn');
      drawButton(ctx, env, 'Go', inputCols[2].x, fieldY, inputCols[2].w, fieldH, 'go_btn', { filled: true, size: FONT.body });
    }
  }).enter({ opacity: 1, scale: 1 });

  var listing = listRows(env, s);
  var entries = listing.entries, rows = listing.rows;

  var rowH = uiTouchSize(env, 48);
  var pagerH = uiCompactPagerHeight(env);
  var listH = H - y - GAP - pagerH;
  var rowsPerPage = Math.max(1, Math.floor(listH / rowH));
  var totalPages = Math.max(1, Math.ceil(rows.length / rowsPerPage));
  if (s.page == null) s.page = 0;
  if (s.page >= totalPages) s.page = totalPages - 1;
  if (s.page < 0) s.page = 0;
  // onInput cannot rebuild the row list, so publish what it needs to resolve
  // a row id (every page's: the pager draws neighbours ahead).
  env.cache('totalPages', totalPages);
  var rowTargets = {};
  for (var t = 0; t < rows.length; t++) rowTargets[String(t)] = { path: rows[t].path, isDir: !!rows[t].isDir };
  env.cache('rowTargets', rowTargets);

  var list;
  if (!entries || rows.length === 0) {
    var msg = !entries ? 'Could not read directory' : '(empty)';
    list = ui.canvas({
      key: 'msg', x: 0, y: listY, w: W, h: listH, origin: 'widget', deps: [msg, W, listY],
      transition: _UI_CUT,
      draw: function(ctx) {
        ctx.setColor(THEME.bg);
        ctx.fillRect(0, listY, W, listH);
        ctx.setColor(THEME.ink);
        ctx.setFont(FONT.body);
        ctx.fillText(msg, PAD, listY + 8);
      }
    }).enter({ opacity: 1, scale: 1 });
  } else {
    list = ui.pageList(env, {
      items: rows.length, y: listY, h: listH, rowH: rowH, cols: 1, margin: 0,
      stateKey: 'page', wrap: false,
      indicator: { x: PAD, y: H - GAP - pagerH, w: W - PAD * 2, h: pagerH },
      // What the rows show besides their indexes.
      version: [s.path, rows.length, rows.map(function(r) { return r.name; }).join('/'),
                rows.map(function(r) { return r.size || 0; }).join('/')],
      renderItem: function(r, x, ry, w, ctx) {
        var row = rows[r];
        var rowId = 'row:' + r;
        var pressed = env.input.pressed === rowId;  // lint-render-input: allow
        if (pressed) {
          ctx.setColor(THEME.ink);
          ctx.fillRect(0, ry, W, rowH);
          ctx.setColor(THEME.bg);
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
        if (pressed) ctx.setColor(THEME.ink);
        ctx.fillRect(PAD, ry + rowH - RULE, W - PAD * 2, RULE);
        env.hitZone(0, ry, W, rowH, rowId);
      }
    });
  }

  return ui.zstack({ key: 'files' }, [ui.header(env, 'Files'), chrome,
    pathField(env, s, inputCols[1].x, fieldY, inputCols[1].w, fieldH), list]);
}

// The path field: its own card, repainted on each keystroke, focus change and
// caret blink. The card covers the field's touch rect. Keyboard and caret
// timer are per-frame assertions, so they are made here rather than in draw
// (which only runs when the card repaints).
function pathField(env, s, fx, fy, fw, fh) {
  var id = 'path_input';
  var focused = s.inputFocus === id;
  if (env.cache) env.cache('_fieldRect:' + id, [fx, fy, fw, fh]);
  if (focused && env.showKeyboard) env.showKeyboard('text');
  if (focused) _caretTick(env);
  var r = _touchRect(env, fx, fy, fw, fh);
  var x0 = Math.min(r.x, fx), y0 = Math.min(r.y, fy);
  var x1 = Math.max(r.x + r.w, fx + fw), y1 = Math.max(r.y + r.h, fy + fh);
  return ui.canvas({
    key: 'field', x: x0, y: y0, w: x1 - x0, h: y1 - y0, origin: 'widget', zones: true,
    deps: [fx, fy, fw, fh, String(s.inputPath == null ? '' : s.inputPath), focused,
           focused && _caretVisible(env), env.cache('_fieldCursor:' + id) || null,
           env.cache('_fieldSelection:' + id) || null],
    transition: _UI_CUT,
    draw: function(ctx) {
      ctx.setColor(THEME.bg);
      ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      ctx.setColor(THEME.ink);
      ctx.setFont(FONT.body);
      inputField(ctx, env, s, 'inputPath', {
        id: id,
        focusKey: 'inputFocus',
        managed: true,
        x: fx,
        y: fy,
        w: fw,
        h: fh,
        placeholder: 'path...',
        lineWidth: uiControlStroke(env),
        focusLineWidth: uiSize(RULE, env, { min: RULE, max: RULE + 2, px: true }),
        hideOnSubmit: true
      });
    }
  }).enter({ opacity: 1, scale: 1 });
}
