// The drawing context is a host-owned singleton (a global on Android, a
// long-lived object on the Kindle runner). onInput needs measureText to map a
// touch to a (line, col) and to walk wrapped lines, so the last ctx handed to
// render is kept here.
var _ctx = null;

module.exports = {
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
    _ctx = ctx;
    var W = env.w, H = env.h;
    var s = env.state;

    if (!s.notes) { s.notes = []; s.query = ''; s.view = 'list'; s.nextId = 1; s.listScroll = 0; }
    if (s.view === 'edit') {
      this._renderEdit(ctx, env);
    } else {
      this._renderList(ctx, env);
    }
  },

  // All input lives here; render() is draw-only (env.input.pressed for press
  // feedback only).
  onInput(events, env) {
    var self = this;
    return eachInputEvent(env, events, function() {
      var s = env.state;
      if (!s.notes) { s.notes = []; s.query = ''; s.view = 'list'; s.nextId = 1; s.listScroll = 0; }
      return s.view === 'edit' ? self._editInput(env) : self._listInput(env);
    });
  },

  _listInput: function(env) {
    var s = env.state;
    var input = env.input || {};

    if (handleBack(env)) return true;

    var changed = false;
    if (input.key === 'ArrowDown') {
      s.listScroll++;
    } else if (input.key === 'ArrowUp') {
      if (s.listScroll > 0) s.listScroll--;
    }
    if (input.key === 'ArrowUp' || input.key === 'ArrowDown') changed = true;

    var searchField = fieldInput(env, s, 'query', { id: 'search', focused: true });
    if (searchField.changed) { s.listScroll = 0; changed = true; }
    if (searchField.submitted) {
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
      return true;
    }

    var hit = input.hit;
    if (hit && hit.indexOf('note_') === 0) {
      var nid = parseInt(hit.slice(5), 10);
      if (!isNaN(nid) && this._findNote(s.notes, nid)) {
        this._openNote(s, nid);
        return true;
      }
    }

    return changed || searchField.repaint;
  },

  _editInput: function(env) {
    var ctx = _ctx;
    if (!ctx) return false;
    var s = env.state;
    var input = env.input || {};
    var W = env.w;
    var note = this._findNote(s.notes, s.editId);
    if (!note) { s.view = 'list'; return true; }
    if (!s.lines) return false;

    // Back to list
    if (input.key === 'Escape' || input.hit === 'back_btn') {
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
      // Claimed: this Back closes the editor sub-view, so it must NOT also
      // pop the screen out from under it.
      return claimed();
    }

    // Delete button
    if (input.hit === 'del_btn') {
      for (var i = 0; i < s.notes.length; i++) {
        if (s.notes[i].id === s.editId) { s.notes.splice(i, 1); break; }
      }
      s.view = 'list';
      s.lines = null;
      return true;
    }

    var lines = s.lines;
    var curLine = s.cursorLine;
    var curCol = s.cursorCol;
    var maxTextW = W - PAD * 2;
    var contentY = this._contentY(ctx, env, note);
    var self = this;
    var changed = false;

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

    // Visual line map -- built BEFORE the touch helpers, which need it.
    var vmap = this._buildVisualLines(ctx, lines, maxTextW);
    var vlines = vmap.vlines;

    // Handle input
    if (input.key === 'Enter') {
      _deleteSelection();
      var before = lines[curLine].slice(0, curCol);
      var after = lines[curLine].slice(curCol);
      lines[curLine] = before;
      lines.splice(curLine + 1, 0, after);
      curLine++;
      curCol = 0;
    } else if (input.key === 'Backspace') {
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
    } else if (input.key === 'ArrowUp') {
      // Navigate visual lines
      var _vmap = self._buildVisualLines(ctx, lines, maxTextW);
      var _cvi = self._cursorToVisLine(_vmap, curLine, curCol);
      if (_cvi > 0) {
        var prevVl = _vmap.vlines[_cvi - 1];
        curLine = prevVl.lineIdx;
        var offsetInVl = Math.min(curCol - (_vmap.vlines[_cvi].startCol), prevVl.text.length);
        curCol = prevVl.startCol + Math.max(0, offsetInVl);
        curCol = Math.min(curCol, lines[curLine].length);
      }
    } else if (input.key === 'ArrowDown') {
      var _vmap = self._buildVisualLines(ctx, lines, maxTextW);
      var _cvi = self._cursorToVisLine(_vmap, curLine, curCol);
      if (_cvi < _vmap.vlines.length - 1) {
        var nextVl = _vmap.vlines[_cvi + 1];
        curLine = nextVl.lineIdx;
        var offsetInVl = Math.min(curCol - (_vmap.vlines[_cvi].startCol), nextVl.text.length);
        curCol = nextVl.startCol + Math.max(0, offsetInVl);
        curCol = Math.min(curCol, lines[curLine].length);
      }
    } else if (input.key === 'ArrowLeft') {
      if (curCol > 0) curCol--;
      else if (curLine > 0) { curLine--; curCol = lines[curLine].length; }
    } else if (input.key === 'ArrowRight') {
      if (curCol < lines[curLine].length) curCol++;
      else if (curLine < lines.length - 1) { curLine++; curCol = 0; }
    } else if (input.text && input.key !== 'Escape') {
      _deleteSelection();
      lines[curLine] = lines[curLine].slice(0, curCol) + input.text + lines[curLine].slice(curCol);
      curCol += input.text.length;
    }
    if (input.key || input.text) changed = true;

    // Helper: convert screen (tx,ty) to (line, col) using visual line map
    var _posFromXY = function(tx, ty) {
      ctx.setFont(FONT.small);
      var _lm = ctx.measureText('Mg');
      var _lh = _lm.height + GAP;
      if (ty < contentY) return null;
      var vi = Math.floor((ty - contentY) / _lh) + (s.scrollY || 0);
      if (vi < 0) vi = 0;
      if (vi >= vlines.length) vi = vlines.length - 1;
      var vl = vlines[vi];
      ctx.setFont(vl.font);
      var col = vl.startCol + vl.text.length;
      for (var ci = 0; ci <= vl.text.length; ci++) {
        if (ctx.measureText(vl.text.slice(0, ci)).width + PAD >= tx) {
          col = vl.startCol + ci;
          break;
        }
      }
      col = Math.min(col, lines[vl.lineIdx].length);
      ctx.setFont(FONT.small);
      return { line: vl.lineIdx, col: col };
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
    if (input.touch && input.touch.active && input.touch.type === 'tap' && !input.hit) {
      var pos = _posFromXY(input.touch.x, input.touch.y);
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
    if (input.touch && input.touch.active && input.touch.type === 'hold' && !input.hit && !(input.drag && input.drag.active)) {
      var pos = _posFromXY(input.touch.x, input.touch.y);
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
    if (input.drag && input.drag.active && s.selActive) {
      var pos = _posFromXY(input.drag.x, input.drag.y);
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
    if (input.drag && input.drag.active && !s.selActive) {
      var pos = _posFromXY(input.drag.x, input.drag.y);
      if (pos) { curLine = pos.line; curCol = pos.col; }
    }
    if ((input.touch && input.touch.active) || (input.drag && input.drag.active)) changed = true;

    s.cursorLine = curLine;
    s.cursorCol = curCol;

    // Auto-save on every render (only update modified when content changes)
    var newBody = lines.join('\n');
    if (newBody !== note.body) {
      note.body = newBody;
      var firstLine = '';
      for (var j = 0; j < lines.length; j++) {
        var tr = lines[j].replace(/^#+\s*/, '');
        if (tr.length > 0) { firstLine = tr; break; }
      }
      if (firstLine) note.title = firstLine;
      note.modified = Date.now();
    }

    return changed;
  },

  // Y of the first editor text line: mirrors the header laid out by
  // _renderEdit, which is where the touch->(line,col) mapping is anchored.
  _contentY: function(ctx, env, note) {
    var y = PAD;
    ctx.setFont(FONT.title);
    var dispTitle = note.title || 'Untitled';
    if (dispTitle.length > 20) dispTitle = dispTitle.slice(0, 20) + '...';
    var ttm = ctx.measureText(dispTitle);
    ctx.setFont(FONT.small);
    return y + ttm.height + GAP + RULE + GAP;
  },
  _renderList: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;


    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');

    // Header
    var y = drawHeader(ctx, env, 'NOTES');
    y += GAP;

    // Search/create field
    var fieldH = 36;
    var fieldY = y;


    var searchField = inputField(ctx, env, s, 'query', {
      id: 'search',
      x: PAD,
      y: fieldY,
      w: W - PAD * 2,
      h: fieldH,
      focused: true,
      managed: true,
      placeholder: 'Search or create...'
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

    }

    ctx.unclip();
    env.timer(500 - (Date.now() % 500) + 10);
  },

  _renderEdit: function(ctx, env) {
    var W = env.w, H = env.h;
    var s = env.state;
    var note = this._findNote(s.notes, s.editId);
    if (!note) { s.view = 'list'; return; }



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
    drawIcon(ctx, 'back', PAD, y - 2, 16, 20);
    ctx.fillText('Back', PAD + 18, y);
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
    var maxTextW = W - PAD * 2;
    var contentY = y;
    var self = this;






    // Layout
    ctx.setFont(FONT.small);
    var lineMetrics = ctx.measureText('Mg');
    var lineH = lineMetrics.height + GAP;
    var visibleLines = Math.floor((H - contentY) / lineH);

    // Build visual line map (word-wrapped)
    var vmap = this._buildVisualLines(ctx, lines, maxTextW);
    var vlines = vmap.vlines;

    // Find visual line for cursor
    var curVisLine = this._cursorToVisLine(vmap, curLine, curCol);

    // Auto-scroll (in visual lines)
    if (curVisLine < s.scrollY) {
      s.scrollY = curVisLine;
    } else if (curVisLine >= s.scrollY + visibleLines) {
      s.scrollY = curVisLine - visibleLines + 1;
    }
    var scrollY = s.scrollY;

    // Render visual lines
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

    for (var vi = scrollY; vi < Math.min(vlines.length, scrollY + visibleLines + 1); vi++) {
      var vl = vlines[vi];
      var ly = contentY + (vi - scrollY) * lineH;
      var textX = PAD;
      var logIdx = vl.lineIdx;
      var dispText = vl.text;
      var dispFont = vl.font;
      var startCol = vl.startCol;
      var endCol = startCol + dispText.length;

      // Selection highlight
      if (s.selActive && logIdx >= selSL && logIdx <= selEL) {
        ctx.setFont(dispFont);
        var dm = ctx.measureText('Mg');
        var hlStart = (logIdx === selSL) ? Math.max(0, selSC - startCol) : 0;
        var hlEnd = (logIdx === selEL) ? Math.max(0, selEC - startCol) : dispText.length;
        hlStart = Math.max(0, Math.min(hlStart, dispText.length));
        hlEnd = Math.max(0, Math.min(hlEnd, dispText.length));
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
        if (logIdx === selSL && selSC >= startCol && selSC <= endCol) {
          var hOff = selSC - startCol;
          var hx = textX + ctx.measureText(dispText.slice(0, hOff)).width;
          ctx.fillRect(hx - 1, htTop, 2, dm2.height);
          ctx.fillCircle(hx, htTop - 4, 4);
        }
        if (logIdx === selEL && selEC >= startCol && selEC <= endCol) {
          var hOff = selEC - startCol;
          var hx = textX + ctx.measureText(dispText.slice(0, hOff)).width;
          ctx.fillRect(hx - 1, htTop, 2, dm2.height);
          ctx.fillCircle(hx, htTop + dm2.height + 4, 4);
        }
        ctx.setFont(FONT.small);
      }

      // Blinking cursor (only when no selection)
      if (!s.selActive && vi === curVisLine && Math.floor(Date.now() / 500) % 2 === 0) {
        ctx.setFont(dispFont);
        var cursorOffset = Math.max(0, Math.min(curCol - startCol, dispText.length));
        var beforeCursor = dispText.slice(0, cursorOffset);
        var cxPos = textX + ctx.measureText(beforeCursor).width;
        var cm = ctx.measureText('Mg');
        ctx.fillRect(cxPos, ly + lineH - GAP, 2, cm.height);
        ctx.setFont(FONT.small);
      }
    }

    ctx.unclip();
    env.timer(500 - (Date.now() % 500) + 10);
  },

  // Word-wrap a single line into visual sub-lines
  // Returns array of { text, startCol } where startCol is offset into original line
  _wrapLine: function(ctx, text, maxW) {
    if (text.length === 0) return [{ text: '', startCol: 0 }];
    var result = [];
    var pos = 0;
    while (pos < text.length) {
      var remaining = text.slice(pos);
      var w = ctx.measureText(remaining).width;
      if (w <= maxW) {
        result.push({ text: remaining, startCol: pos });
        break;
      }
      // Binary search for how many chars fit
      var lo = 1, hi = remaining.length, fit = 1;
      while (lo <= hi) {
        var mid = (lo + hi) >> 1;
        if (ctx.measureText(remaining.slice(0, mid)).width <= maxW) {
          fit = mid; lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      // Try to break at a space
      var breakAt = fit;
      for (var j = fit; j > Math.max(0, fit - 15); j--) {
        if (remaining[j - 1] === ' ') { breakAt = j; break; }
      }
      result.push({ text: remaining.slice(0, breakAt), startCol: pos });
      pos += breakAt;
    }
    if (result.length === 0) result.push({ text: '', startCol: 0 });
    return result;
  },

  // Build visual line map from logical lines
  // Returns { vlines: [{lineIdx, text, startCol, font, prefixLen}], logToVis: [firstVisIdx...] }
  _buildVisualLines: function(ctx, lines, maxW) {
    var vlines = [];
    var logToVis = [];
    for (var i = 0; i < lines.length; i++) {
      logToVis.push(vlines.length);
      var line = lines[i];
      var font = FONT.small;
      var prefixLen = 0;
      if (line.startsWith('# ')) { font = FONT.title; prefixLen = 2; }
      else if (line.startsWith('## ')) { font = FONT.section; prefixLen = 3; }
      ctx.setFont(font);
      var dispText = line.slice(prefixLen);
      var wrapped = this._wrapLine(ctx, dispText, maxW);
      for (var j = 0; j < wrapped.length; j++) {
        vlines.push({
          lineIdx: i,
          text: wrapped[j].text,
          startCol: prefixLen + wrapped[j].startCol,
          font: font,
          prefixLen: prefixLen
        });
      }
    }
    ctx.setFont(FONT.small);
    return { vlines: vlines, logToVis: logToVis };
  },

  // Find which visual line a cursor (logLine, logCol) maps to
  _cursorToVisLine: function(vmap, logLine, logCol) {
    var start = vmap.logToVis[logLine];
    var end = (logLine + 1 < vmap.logToVis.length) ? vmap.logToVis[logLine + 1] : vmap.vlines.length;
    for (var i = end - 1; i >= start; i--) {
      if (logCol >= vmap.vlines[i].startCol) return i;
    }
    return start;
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

  destroy(env) {
    env.cancelTimers();
  }
};
