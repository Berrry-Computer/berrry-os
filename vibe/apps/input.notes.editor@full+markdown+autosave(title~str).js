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
      cursorLine: 0, cursorCol: 0, scrollY: 0, listScroll: 0, nextId: 1,
      selActive: false, selStartLine: 0, selStartCol: 0, selEndLine: 0, selEndCol: 0,
      selAnchorLine: 0, selAnchorCol: 0, selAnchorEndCol: 0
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
    ctx.fillText(dispTitle, Math.floor((W - ttm.width) / 2), y);

    // DEL button
    ctx.setFont(FONT.label);
    drawButton(ctx, env, 'DEL', W - PAD - 50, y - 4, 50, 28, 'del_btn');

    y += ttm.height + GAP;
    ctx.fillRect(PAD, y, W - PAD * 2, RULE);
    y += RULE + GAP;

    // Editor
    var lines = s.lines;
    var curLine = s.cursorLine;
    var curCol = s.cursorCol;

    // Helper: delete selected text, returns true if selection was active
    var _deleteSelection = function() {
      if (!s.selActive) return false;
      // Normalize
      var sl = s.selStartLine, sc = s.selStartCol;
      var el = s.selEndLine, ec = s.selEndCol;
      if (sl > el || (sl === el && sc > ec)) {
        var t = sl; sl = el; el = t; t = sc; sc = ec; ec = t;
      }
      // Delete from (sl,sc) to (el,ec)
      var before = lines[sl].slice(0, sc);
      var after = lines[el].slice(ec);
      lines[sl] = before + after;
      lines.splice(sl + 1, el - sl);
      curLine = sl; curCol = sc;
      s.selActive = false;
      return true;
    };

    // Handle input
    if (env.input.key === 'Enter') {
      _deleteSelection();
      var before = lines[curLine].slice(0, curCol);
      var after = lines[curLine].slice(curCol);
      lines[curLine] = before;
      lines.splice(curLine + 1, 0, after);
      curLine++;
      curCol = 0;
    } else if (env.input.key === 'Backspace') {
      if (_deleteSelection()) { /* done */ }
      else if (curCol > 0) {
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
      _deleteSelection();
      lines[curLine] = lines[curLine].slice(0, curCol) + env.input.text + lines[curLine].slice(curCol);
      curCol += env.input.text.length;
    }

    // Helper: convert screen (tx,ty) to (line, col)
    var _posFromXY = function(tx, ty) {
      ctx.setFont(FONT.small);
      var _lm = ctx.measureText('Mg');
      var _lh = _lm.height + GAP;
      if (ty < y) return null;
      var line = Math.floor((ty - y) / _lh) + (s.scrollY || 0);
      if (line < 0) line = 0;
      if (line >= lines.length) line = lines.length - 1;
      // Find column
      ctx.setFont(FONT.small);
      var lt = lines[line];
      if (lt.startsWith('# ')) { ctx.setFont(FONT.title); lt = lt.slice(2); }
      else if (lt.startsWith('## ')) { ctx.setFont(FONT.section); lt = lt.slice(3); }
      var col = lt.length;
      for (var ci = 0; ci <= lt.length; ci++) {
        if (ctx.measureText(lt.slice(0, ci)).width + PAD >= tx) { col = ci; break; }
      }
      if (lines[line].startsWith('# ')) col += 2;
      else if (lines[line].startsWith('## ')) col += 3;
      col = Math.min(col, lines[line].length);
      ctx.setFont(FONT.small);
      return { line: line, col: col };
    };

    // Helper: find word boundaries at position
    var _wordAt = function(line, col) {
      var text = lines[line];
      var start = col, end = col;
      while (start > 0 && /\w/.test(text[start - 1])) start--;
      while (end < text.length && /\w/.test(text[end])) end++;
      if (start === end) { start = Math.max(0, col - 1); end = Math.min(text.length, col + 1); }
      return { start: start, end: end };
    };

    // Tap: place cursor or double-tap to select word
    if (env.input.touch.active && env.input.touch.type === 'tap' && !env.input.hit) {
      var pos = _posFromXY(env.input.touch.x, env.input.touch.y);
      if (pos) {
        var now = Date.now();
        var dblTap = s._lastTapTime && (now - s._lastTapTime) < 400 &&
          s._lastTapLine === pos.line && Math.abs(s._lastTapCol - pos.col) < 3;
        if (dblTap) {
          var wb = _wordAt(pos.line, pos.col);
          s.selActive = true;
          s.selStartLine = pos.line; s.selStartCol = wb.start;
          s.selEndLine = pos.line; s.selEndCol = wb.end;
          s.selAnchorLine = pos.line; s.selAnchorCol = wb.start; s.selAnchorEndCol = wb.end;
          curLine = pos.line; curCol = wb.end;
          s._lastTapTime = 0;
        } else {
          curLine = pos.line; curCol = pos.col;
          s.selActive = false;
          s._lastTapTime = now;
          s._lastTapLine = pos.line;
          s._lastTapCol = pos.col;
        }
      }
    }

    // Long press: select word at position (skip if drag already active)
    if (env.input.touch.active && env.input.touch.type === 'hold' && !env.input.hit && !(env.input.drag && env.input.drag.active)) {
      var pos = _posFromXY(env.input.touch.x, env.input.touch.y);
      if (pos) {
        var wb = _wordAt(pos.line, pos.col);
        s.selActive = true;
        s.selStartLine = pos.line; s.selStartCol = wb.start;
        s.selEndLine = pos.line; s.selEndCol = wb.end;
        // Store anchor word for word-snap drag
        s.selAnchorLine = pos.line; s.selAnchorCol = wb.start; s.selAnchorEndCol = wb.end;
        curLine = pos.line; curCol = wb.end;
      }
    }

    // Drag: extend selection with word-snap
    if (env.input.drag && env.input.drag.active && s.selActive) {
      var pos = _posFromXY(env.input.drag.x, env.input.drag.y);
      if (pos) {
        // Snap to word boundary in drag direction relative to anchor
        var wb = _wordAt(pos.line, pos.col);
        var afterAnchor = pos.line > s.selAnchorLine ||
          (pos.line === s.selAnchorLine && pos.col >= s.selAnchorCol);
        if (afterAnchor) {
          s.selStartLine = s.selAnchorLine; s.selStartCol = s.selAnchorCol;
          s.selEndLine = pos.line; s.selEndCol = wb.end;
          curLine = pos.line; curCol = wb.end;
        } else {
          s.selStartLine = pos.line; s.selStartCol = wb.start;
          s.selEndLine = s.selAnchorLine; s.selEndCol = s.selAnchorEndCol;
          curLine = pos.line; curCol = wb.start;
        }
      }
    }

    // Drag without selection: move cursor live
    if (env.input.drag && env.input.drag.active && !s.selActive) {
      var pos = _posFromXY(env.input.drag.x, env.input.drag.y);
      if (pos) { curLine = pos.line; curCol = pos.col; }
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
    var lineH = lineMetrics.height + GAP;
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

    // Normalize selection range (start <= end)
    var selSL = s.selStartLine, selSC = s.selStartCol;
    var selEL = s.selEndLine, selEC = s.selEndCol;
    if (s.selActive) {
      if (selSL > selEL || (selSL === selEL && selSC > selEC)) {
        var tl = selSL, tc = selSC;
        selSL = selEL; selSC = selEC;
        selEL = tl; selEC = tc;
      }
    }

    for (var i = scrollY; i < Math.min(lines.length, scrollY + visibleLines + 1); i++) {
      var ly = contentY + (i - scrollY) * lineH;
      var line = lines[i];
      var textX = PAD;

      // Determine display font and stripped text for this line
      var dispFont = FONT.small;
      var dispText = line;
      var prefixLen = 0;
      if (line.startsWith('# ')) { dispFont = FONT.title; dispText = line.slice(2); prefixLen = 2; }
      else if (line.startsWith('## ')) { dispFont = FONT.section; dispText = line.slice(3); prefixLen = 3; }

      // Selection highlight
      if (s.selActive && i >= selSL && i <= selEL) {
        ctx.setFont(dispFont);
        var dm = ctx.measureText('Mg');
        var hlStart = (i === selSL) ? Math.max(0, selSC - prefixLen) : 0;
        var hlEnd = (i === selEL) ? Math.max(0, selEC - prefixLen) : dispText.length;
        hlStart = Math.min(hlStart, dispText.length);
        hlEnd = Math.min(hlEnd, dispText.length);
        var x1 = textX + ctx.measureText(dispText.slice(0, hlStart)).width;
        var x2 = textX + ctx.measureText(dispText.slice(0, hlEnd)).width;
        var textTop = ly + lineH - GAP;
        if (x2 > x1) {
          ctx.setColor('#CCCCCC');
          ctx.fillRect(x1, textTop, x2 - x1, dm.height);
          ctx.setColor('#000000');
        }
        ctx.setFont(FONT.small);
      }

      ctx.setFont(dispFont);
      ctx.fillText(dispText, textX, ly + lineH - GAP);
      ctx.setFont(FONT.small);

      // Selection handles (lollipops)
      if (s.selActive) {
        ctx.setFont(dispFont);
        var dm2 = ctx.measureText('Mg');
        var htTop = ly + lineH - GAP;
        if (i === selSL) {
          var hOff = Math.max(0, Math.min(selSC - prefixLen, dispText.length));
          var hx = textX + ctx.measureText(dispText.slice(0, hOff)).width;
          ctx.fillRect(hx - 1, htTop, 2, dm2.height);
          ctx.fillCircle(hx, htTop - 4, 4);
        }
        if (i === selEL) {
          var hOff = Math.max(0, Math.min(selEC - prefixLen, dispText.length));
          var hx = textX + ctx.measureText(dispText.slice(0, hOff)).width;
          ctx.fillRect(hx - 1, htTop, 2, dm2.height);
          ctx.fillCircle(hx, htTop + dm2.height + 4, 4);
        }
        ctx.setFont(FONT.small);
      }

      // Blinking cursor (only when no selection)
      if (!s.selActive && i === curLine && Math.floor(Date.now() / 500) % 2 === 0) {
        ctx.setFont(dispFont);
        var cursorOffset = Math.max(0, Math.min(curCol - prefixLen, dispText.length));
        var beforeCursor = dispText.slice(0, cursorOffset);
        var cxPos = textX + ctx.measureText(beforeCursor).width;
        var cm = ctx.measureText('Mg');
        ctx.fillRect(cxPos, ly + lineH - GAP, 2, cm.height);
        ctx.setFont(FONT.small);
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
