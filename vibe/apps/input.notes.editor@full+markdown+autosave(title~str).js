export default {
  name: 'input.notes.editor',
  params: { title: 'Notes' },

  init(env) {
    // Reset to clean state for new schema
    if (!env.state.notes || !Array.isArray(env.state.notes)) {
      env.state.notes = [];
      env.state.query = '';
      env.state.view = 'list';
      env.state.editId = null;
      env.state.lines = null;
      env.state.cursorLine = 0;
      env.state.cursorCol = 0;
      env.state.scrollY = 0;
      env.state.listScroll = 0;
      env.state.nextId = 1;
    }
    initState(env, {
      query: '', view: 'list', editId: null, lines: null,
      cursorLine: 0, cursorCol: 0, scrollY: 0, listScroll: 0, nextId: 1
    });
  },

  render(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (!s.notes) { s.notes = []; s.query = ''; s.view = 'list'; s.nextId = 1; s.listScroll = 0; }
    if (s.view === 'edit') {
      this._renderEdit(ctx, env);
    } else {
      this._renderList(ctx, env);
    }
  },

  _renderList: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;

    if (handleBack(env)) return;

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header: NOTES + count
    var y = PAD;
    ctx.setFont(FONT.title);
    ctx.fillText('NOTES', PAD, y);
    ctx.setFont(FONT.small);
    rightText(ctx, '' + s.notes.length, y + 4, W);
    y += 30;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP * 2;

    // Search/create field
    var fieldH = 36;
    var fieldY = y;

    // Handle typing into search field
    if (env.input.key === 'Backspace') {
      s.query = s.query.slice(0, -1);
      s.listScroll = 0;
    } else if (env.input.key === 'Enter') {
      var filtered = this._filter(s.notes, s.query);
      if (filtered.length > 0) {
        // Open first match
        this._openNote(s, filtered[0].id);
      } else if (s.query.length > 0) {
        // Create new note with query as title
        var note = { id: s.nextId++, title: s.query, body: s.query + '\n', modified: Date.now() };
        s.notes.push(note);
        s.query = '';
        this._openNote(s, note.id);
        // Place cursor after the title line
        s.cursorLine = s.lines.length - 1;
        s.cursorCol = 0;
      }
      return;
    } else if (env.input.key === 'ArrowDown') {
      s.listScroll++;
    } else if (env.input.key === 'ArrowUp') {
      if (s.listScroll > 0) s.listScroll--;
    } else if (env.input.text) {
      s.query += env.input.text;
      s.listScroll = 0;
    }

    drawTextField(ctx, env, s.query, PAD, fieldY, W - PAD * 2, fieldH, 'search', {
      focused: true, placeholder: 'Search or create...'
    });
    y = fieldY + fieldH + GAP * 2;

    // Filter and sort notes
    var filtered = this._filter(s.notes, s.query);
    filtered.sort(function(a, b) { return b.modified - a.modified; });

    // Draw note list
    var itemH = 52;
    var maxVisible = Math.floor((H - y) / itemH);
    var scroll = Math.min(s.listScroll, Math.max(0, filtered.length - maxVisible));
    s.listScroll = scroll;

    ctx.clip(0, y, W, H - y);

    if (filtered.length === 0 && s.query.length > 0) {
      ctx.setFont(FONT.body);
      ctx.setColor('#888888');
      centerText(ctx, 'Enter to create "' + s.query + '"', y + 20, W);
      ctx.setColor('#000000');
    }

    for (var i = scroll; i < filtered.length && i < scroll + maxVisible + 1; i++) {
      var note = filtered[i];
      var iy = y + (i - scroll) * itemH;
      var hitId = 'note_' + note.id;
      var pressed = env.input.pressed === hitId;

      if (pressed) {
        ctx.fillRect(0, iy, W, itemH);
        ctx.setColor('#FFFFFF');
      }

      // Title
      ctx.setFont(FONT.body);
      var title = note.title || 'Untitled';
      ctx.fillText(title, PAD, iy + 6);

      // Date (right-aligned)
      ctx.setFont(FONT.label);
      var d = new Date(note.modified);
      var months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
      var dateStr = months[d.getMonth()] + ' ' + d.getDate();
      rightText(ctx, dateStr, iy + 8, W);

      // Preview (first line of body)
      ctx.setColor(pressed ? '#CCCCCC' : '#888888');
      ctx.setFont(FONT.label);
      var bodyLines = (note.body || '').split('\n');
      var preview = '';
      for (var pi = 1; pi < bodyLines.length; pi++) {
        if (bodyLines[pi].length > 0) { preview = bodyLines[pi]; break; }
      }
      if (preview.length > 50) preview = preview.slice(0, 50) + '...';
      if (preview) ctx.fillText(preview, PAD, iy + 28);

      if (pressed) ctx.setColor('#000000');
      else ctx.setColor('#000000');

      // Separator
      ctx.fillRect(PAD, iy + itemH - 1, W - PAD * 2, 1);
      env.hitZone(0, iy, W, itemH, hitId);

      // Handle tap
      if (env.input.hit === hitId) {
        this._openNote(s, note.id);
        ctx.unclip();
        return;
      }
    }

    ctx.unclip();
    env.timer(500);
  },

  _renderEdit: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;
    var note = this._findNote(s.notes, s.editId);
    if (!note) { s.view = 'list'; return; }

    // Back to list
    if (env.input.key === 'Escape' || env.input.hit === 'back_btn') {
      // Save note body from lines
      note.body = s.lines.join('\n');
      // Title is first non-empty line, or keep existing
      var firstLine = '';
      for (var i = 0; i < s.lines.length; i++) {
        var trimmed = s.lines[i].replace(/^#+\s*/, '');
        if (trimmed.length > 0) { firstLine = trimmed; break; }
      }
      if (firstLine) note.title = firstLine;
      note.modified = Date.now();
      s.view = 'list';
      s.lines = null;
      return;
    }

    // Delete button
    if (env.input.hit === 'del_btn') {
      for (var i = 0; i < s.notes.length; i++) {
        if (s.notes[i].id === s.editId) { s.notes.splice(i, 1); break; }
      }
      s.view = 'list';
      s.lines = null;
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header with note title + delete
    var y = PAD;
    ctx.setFont(FONT.back);
    var backPressed = env.input.pressed === 'back_btn';
    if (backPressed) {
      ctx.fillRect(0, 0, PAD + 100, PAD * 2 + GAP);
      ctx.setColor('#FFFFFF');
    }
    ctx.fillText('< Back', PAD, y);
    if (backPressed) ctx.setColor('#000000');
    env.hitZone(0, 0, PAD + 100, PAD * 2 + GAP, 'back_btn');

    // Title centered
    ctx.setFont(FONT.title);
    var dispTitle = note.title || 'Untitled';
    if (dispTitle.length > 20) dispTitle = dispTitle.slice(0, 20) + '...';
    var ttm = ctx.measureText(dispTitle);
    ctx.fillText(dispTitle, Math.floor((W - ttm.w) / 2), y);

    // DEL button
    ctx.setFont(FONT.label);
    drawButton(ctx, env, 'DEL', W - PAD - 50, y - 4, 50, 28, 'del_btn');

    y += ttm.h + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Editor
    var lines = s.lines;
    var curLine = s.cursorLine;
    var curCol = s.cursorCol;

    // Handle input
    if (env.input.key === 'Enter') {
      var before = lines[curLine].slice(0, curCol);
      var after = lines[curLine].slice(curCol);
      lines[curLine] = before;
      lines.splice(curLine + 1, 0, after);
      curLine++;
      curCol = 0;
    } else if (env.input.key === 'Backspace') {
      if (curCol > 0) {
        lines[curLine] = lines[curLine].slice(0, curCol - 1) + lines[curLine].slice(curCol);
        curCol--;
      } else if (curLine > 0) {
        curCol = lines[curLine - 1].length;
        lines[curLine - 1] += lines[curLine];
        lines.splice(curLine, 1);
        curLine--;
      }
    } else if (env.input.key === 'ArrowUp' && curLine > 0) {
      curLine--;
      curCol = Math.min(curCol, lines[curLine].length);
    } else if (env.input.key === 'ArrowDown' && curLine < lines.length - 1) {
      curLine++;
      curCol = Math.min(curCol, lines[curLine].length);
    } else if (env.input.key === 'ArrowLeft') {
      if (curCol > 0) curCol--;
      else if (curLine > 0) { curLine--; curCol = lines[curLine].length; }
    } else if (env.input.key === 'ArrowRight') {
      if (curCol < lines[curLine].length) curCol++;
      else if (curLine < lines.length - 1) { curLine++; curCol = 0; }
    } else if (env.input.text && env.input.key !== 'Escape') {
      lines[curLine] = lines[curLine].slice(0, curCol) + env.input.text + lines[curLine].slice(curCol);
      curCol += env.input.text.length;
    }

    s.cursorLine = curLine;
    s.cursorCol = curCol;

    // Auto-save on every render
    note.body = lines.join('\n');
    var firstLine = '';
    for (var j = 0; j < lines.length; j++) {
      var tr = lines[j].replace(/^#+\s*/, '');
      if (tr.length > 0) { firstLine = tr; break; }
    }
    if (firstLine) note.title = firstLine;
    note.modified = Date.now();

    // Layout
    ctx.setFont(FONT.small);
    var lineMetrics = ctx.measureText('Mg');
    var lineH = lineMetrics.h + GAP;
    var contentY = y;
    var visibleLines = Math.floor((H - contentY) / lineH);

    // Auto-scroll
    if (curLine < s.scrollY) {
      s.scrollY = curLine;
    } else if (curLine >= s.scrollY + visibleLines) {
      s.scrollY = curLine - visibleLines + 1;
    }
    var scrollY = s.scrollY;

    // Render lines
    ctx.clip(0, contentY, W, H - contentY);

    for (var i = scrollY; i < Math.min(lines.length, scrollY + visibleLines + 1); i++) {
      var ly = contentY + (i - scrollY) * lineH;
      var line = lines[i];
      var textX = PAD;

      if (line.startsWith('# ')) {
        ctx.setFont(FONT.title);
        ctx.fillText(line.slice(2), textX, ly + lineH - GAP);
        ctx.setFont(FONT.small);
      } else if (line.startsWith('## ')) {
        ctx.setFont(FONT.section);
        ctx.fillText(line.slice(3), textX, ly + lineH - GAP);
        ctx.setFont(FONT.small);
      } else {
        ctx.fillText(line, textX, ly + lineH - GAP);
      }

      // Blinking cursor
      if (i === curLine && Math.floor(Date.now() / 500) % 2 === 0) {
        var dispLine = line;
        if (line.startsWith('# ')) { ctx.setFont(FONT.title); dispLine = line.slice(2); }
        else if (line.startsWith('## ')) { ctx.setFont(FONT.section); dispLine = line.slice(3); }

        var cursorOffset = curCol;
        if (line.startsWith('# ') && curCol >= 2) cursorOffset = curCol - 2;
        else if (line.startsWith('## ') && curCol >= 3) cursorOffset = curCol - 3;
        else if (line.startsWith('# ') || line.startsWith('## ')) cursorOffset = 0;

        var beforeCursor = dispLine.slice(0, cursorOffset);
        var cxPos = textX + ctx.measureText(beforeCursor).w;
        ctx.setFont(FONT.small);
        ctx.fillRect(cxPos, ly + GAP, 2, lineMetrics.h);
      }
    }

    ctx.unclip();
    env.timer(500);
  },

  _openNote: function(s, id) {
    var note = this._findNote(s.notes, id);
    if (!note) return;
    s.view = 'edit';
    s.editId = id;
    s.lines = (note.body || '').split('\n');
    if (s.lines.length === 1 && s.lines[0] === '') s.lines = [''];
    s.cursorLine = 0;
    s.cursorCol = 0;
    s.scrollY = 0;
  },

  _findNote: function(notes, id) {
    for (var i = 0; i < notes.length; i++) {
      if (notes[i].id === id) return notes[i];
    }
    return null;
  },

  _filter: function(notes, query) {
    if (!query || query.length === 0) return notes.slice();
    var q = query.toLowerCase();
    var result = [];
    for (var i = 0; i < notes.length; i++) {
      var n = notes[i];
      if ((n.title || '').toLowerCase().indexOf(q) >= 0 ||
          (n.body || '').toLowerCase().indexOf(q) >= 0) {
        result.push(n);
      }
    }
    return result;
  },

  icon(ctx, env) {
    var w = env.w, h = env.h;
    var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
    var pw = Math.floor(w * 0.6), ph = Math.floor(h * 0.72);
    var px = cx - Math.floor(pw / 2), py = cy - Math.floor(ph / 2);
    var fold = Math.floor(pw * 0.28);
    ctx.strokeRect(px, py, pw, ph);
    ctx.strokeRect(px + 1, py + 1, pw - 2, ph - 2);
    ctx.setColor('#FFFFFF');
    ctx.fillRect(px + pw - fold, py, fold + 1, fold + 1);
    ctx.setColor('#000000');
    ctx.drawLine(px + pw - fold, py, px + pw - fold, py + fold);
    ctx.drawLine(px + pw - fold, py + fold, px + pw, py + fold);
    ctx.drawLine(px + pw - fold, py, px + pw, py + fold);
    var margin = 6;
    var lx = px + margin, lw = pw - margin * 2 - fold;
    for (var i = 0; i < 4; i++) {
      var ly = py + Math.floor(ph * 0.28) + i * Math.floor(ph * 0.15);
      var lineW = i === 3 ? Math.floor(lw * 0.55) : lw;
      ctx.fillRect(lx, ly, lineW, 2);
    }
  },

  destroy(env) {
    env.cancelTimers();
  }
};
