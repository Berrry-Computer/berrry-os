function cleanPath(path) {
  path = (path || '').trim();
  if (!path) return VIBE_ROOT;
  if (path[0] !== '/') path = VIBE_ROOT + '/' + path;
  while (path.length > 1 && path[path.length - 1] === '/') path = path.substring(0, path.length - 1);
  return path;
}

function parentPath(path) {
  path = cleanPath(path);
  if (path === VIBE_ROOT) return VIBE_ROOT;
  var i = path.lastIndexOf('/');
  if (i <= 0) return VIBE_ROOT;
  var p = path.substring(0, i);
  return p.indexOf(VIBE_ROOT) === 0 ? p : VIBE_ROOT;
}

function titleFor(path) {
  path = cleanPath(path);
  if (path === VIBE_ROOT) return 'Files';
  if (path.indexOf(VIBE_ROOT + '/') === 0) return path.substring(VIBE_ROOT.length + 1);
  return path;
}

function setDirectory(s, path) {
  s.path = cleanPath(path);
  s.page = 0;
  s.inputFocused = false;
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
      path: cleanPath(p.path || VIBE_ROOT),
      inputPath: '',
      inputFocused: false,
      page: 0
    });
  },

  render(ctx, env) {
    var W = env.w;
    var H = env.h;
    var s = env.state;
    s.path = cleanPath(s.path || VIBE_ROOT);

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    if (handleBack(env)) return;

    var y = drawHeader(ctx, env, titleFor(s.path));
    y += GAP;

    var fieldH = 44;
    ctx.setFont(FONT.body);

    if (s.inputFocused) {
      if (env.input.key === 'Backspace') {
        s.inputPath = s.inputPath.substring(0, s.inputPath.length - 1);
      } else if (env.input.key === 'Enter' && s.inputPath) {
        openPath(env, s, s.inputPath);
        return;
      } else if (env.input.text && env.input.text.length === 1) {
        s.inputPath = (s.inputPath || '') + env.input.text;
      }
    }

    drawButton(ctx, env, 'Top', PAD, y, 58, fieldH, 'top_btn', { filled: env.input.pressed === 'top_btn' });
    drawTextField(ctx, env, s.inputPath, PAD + 66, y, W - PAD * 2 - 126, fieldH, 'path_input', {
      focused: s.inputFocused,
      placeholder: 'path...',
    });
    var goPressed = env.input.pressed === 'go_btn';
    drawButton(ctx, env, 'GO', W - PAD - 50, y, 50, fieldH, 'go_btn', { filled: goPressed });
    env.hitZone(PAD + 66, y, W - PAD * 2 - 126, fieldH, 'path_input');

    if (env.input.hit === 'top_btn') {
      setDirectory(s, VIBE_ROOT);
    } else if (env.input.hit === 'path_input') {
      s.inputFocused = !s.inputFocused;
    } else if (env.input.hit === 'go_btn' && s.inputPath) {
      openPath(env, s, s.inputPath);
      return;
    }

    y += fieldH + GAP * 2;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    var rawEntries = env.fs.readDirStat(s.path);
    var entries = rawEntries ? sortedEntries(rawEntries) : null;
    var rows = [];
    if (s.path !== VIBE_ROOT) rows.push({ name: '..', isDir: true, path: parentPath(s.path), up: true });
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

    var rowH = 48;
    var pagerH = 48;
    var listH = H - y - GAP - pagerH;
    var rowsPerPage = Math.max(1, Math.floor(listH / rowH));
    var totalPages = Math.max(1, Math.ceil(rows.length / rowsPerPage));
    if (s.page == null) s.page = 0;
    if (s.page >= totalPages) s.page = totalPages - 1;
    if (s.page < 0) s.page = 0;

    var sw = env.input.swipe;
    if (sw && sw.active) {
      if (sw.dir === 'left') s.page = Math.min(s.page + 1, totalPages - 1);
      if (sw.dir === 'right') s.page = Math.max(s.page - 1, 0);
    }
    var key = env.input.key;
    if (!s.inputFocused) {
      if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'Page_Down' || key === ' ' || key === 'j') {
        s.page = Math.min(s.page + 1, totalPages - 1);
      }
      if (key === 'ArrowLeft' || key === 'ArrowUp' || key === 'Page_Up' || key === 'k') {
        s.page = Math.max(s.page - 1, 0);
      }
    }
    if (env.input.hit === '_page_next') s.page = Math.min(s.page + 1, totalPages - 1);
    if (env.input.hit === '_page_prev') s.page = Math.max(s.page - 1, 0);

    var start = s.page * rowsPerPage;
    var end = Math.min(start + rowsPerPage, rows.length);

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
        ctx.setFont(FONT.body);
        var label = (row.isDir ? '> ' : '  ') + row.name + (row.isDir && !row.up ? '/' : '');
        ctx.fillText(label, PAD, ry + 8);
        if (!row.isDir) {
          var sizeText = '' + row.size + 'b';
          ctx.setFont(FONT.small);
          var sm = ctx.measureText(sizeText);
          ctx.fillText(sizeText, W - PAD - sm.width, ry + 13);
        }
        if (pressed) ctx.setColor('#000000');
        env.hitZone(0, ry, W, rowH, rowId);
        if (env.input.hit === rowId) {
          if (row.isDir) setDirectory(s, row.path);
          else env.navigate('view.file@full()', { path: row.path });
          ctx.unclip();
          return;
        }
      }
    }
    ctx.unclip();

    drawPageIndicator(ctx, env, s.page, totalPages, PAD, H - GAP - pagerH, W - PAD * 2, pagerH);
  },

  destroy(env) {
    env.cancelTimers();
  }
};
