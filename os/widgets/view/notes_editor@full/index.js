// Per-note editor — one instance per note via params {noteId}.
// Reads/writes note content from env.fs ('notes/{noteId}.txt').
// Rendered inline by app.notes container.
// The drawing context is a host-owned singleton (a global on Android, a
// long-lived object on the Kindle runner). onInput needs measureText to map a
// touch to a (line, col), so the last ctx handed to render is kept here.
var _ctx = null

module.exports = {
  init(env) {
    var noteId = env.params && env.params.noteId
    initState(env, {
      lines: null,
      cursorLine: 0, cursorCol: 0,
      scrollY: 0,
      selActive: false,
      selStartLine: 0, selStartCol: 0,
      selEndLine: 0, selEndCol: 0,
      selAnchorLine: 0, selAnchorCol: 0, selAnchorEndCol: 0,
      editing: true,
      _lastTapTime: 0, _lastTapLine: 0, _lastTapCol: 0
    })
    // Load content from file
    if (!env.state.lines && noteId) {
      var content = env.fs.read('notes/' + noteId + '.txt')
      env.state.lines = content ? content.split('\n') : ['']
    }
    if (!env.state.lines) env.state.lines = ['']
    // A state file from before Escape was declined may hold editing:false.
    env.state.editing = true
  },

  // All input lives here; render() is draw-only.
  onInput(events, env) {
    var self = this
    return eachInputEvent(env, events, function() {
      return self._handleInput(env)
    })
  },

  _handleInput: function(env) {
    var ctx = _ctx
    if (!ctx) return false
    var s = env.state
    var input = editShortcutInput(env.input || {})
    var W = env.w
    var noteId = env.params && env.params.noteId
    if (!s.lines) s.lines = ['']
    var lines = s.lines
    var curLine = s.cursorLine
    var curCol = textBoundary(env, lines[curLine], s.cursorCol, 0)
    var maxTextW = W - PAD * 2
    var contentY = 0
    var self = this
    var changed = false
    var textChanged = false
    var selectMoves = {SelectLeft:'ArrowLeft',SelectRight:'ArrowRight',SelectUp:'ArrowUp',SelectDown:'ArrowDown',SelectHome:'Home',SelectEnd:'End'}
    var extending = !!selectMoves[input.key]
    var moveKey = selectMoves[input.key] || input.key
    if (env.cache && ((input.key && moveKey !== 'ArrowUp' && moveKey !== 'ArrowDown' && input.key !== 'Copy') ||
        (input.touch && input.touch.active) || (input.drag && (input.drag.active || input.drag.ended)) || input.text)) env.cache('_notesVertical', null)


    // History is per-widget process cache, never persisted with the note.
    var history = env.cache && env.cache('_editHistory')
    var beforeEdit = this._editSnapshot(s)
    if (!history || history.current !== beforeEdit.text) {
      history = { current: beforeEdit.text, undo: [], redo: [] }
    }
    var historyAction = input.key === 'Undo' || input.key === 'Redo'

    // Escape is not ours: it closes the note, which is notes@full's business,
    // so it is declined below and bubbles up there. (It used to set
    // editing=false here as well, which the next open of the same note --
    // same instance, persisted state -- inherited: typed keys went nowhere
    // until a tap.)

    // Helper: delete selected text
    var _deleteSelection = function() {
      if (!s.selActive) return false
      var sl = s.selStartLine, sc = s.selStartCol
      var el = s.selEndLine, ec = s.selEndCol
      if (sl > el || (sl === el && sc > ec)) {
        var t = sl; sl = el; el = t; t = sc; sc = ec; ec = t
      }
      sc = textBoundary(env, lines[sl], sc, 0)
      if (ec > 0) ec = textBoundary(env, lines[el], ec - 1, 1)
      var before = lines[sl].slice(0, sc)
      var after = lines[el].slice(ec)
      lines[sl] = before + after
      lines.splice(sl + 1, el - sl)
      curLine = sl; curCol = sc
      s.selActive = false
      return true
    }

    // Handle keys
    if (s.editing !== false) {
      if (historyAction) {
        var source = input.key === 'Undo' ? history.undo : history.redo
        var target = input.key === 'Undo' ? history.redo : history.undo
        if (source.length) {
          target.push(beforeEdit)
          var restored = source.pop()
          lines = s.lines = restored.text.split('\n')
          Object.keys(restored.position).forEach(function(key) { s[key] = restored.position[key] })
          curLine = s.cursorLine; curCol = s.cursorCol
          changed = true; textChanged = true
        }
      } else if (input.key === 'SelectAll') {
        s.selActive = true
        s.selStartLine = 0; s.selStartCol = 0
        s.selEndLine = lines.length - 1; s.selEndCol = lines[lines.length - 1].length
        s.selAnchorLine = 0; s.selAnchorCol = 0; s.selAnchorEndCol = lines[0].length
        curLine = s.selEndLine; curCol = s.selEndCol
        changed = true
      } else if (input.key === 'Copy' || input.key === 'Cut') {
        if (s.selActive && env.clipboard && env.clipboard.set) {
          var sl = s.selStartLine, sc = s.selStartCol, el = s.selEndLine, ec = s.selEndCol
          if (sl > el || (sl === el && sc > ec)) {
            var swap = sl; sl = el; el = swap; swap = sc; sc = ec; ec = swap
          }
          sc = textBoundary(env, lines[sl], sc, 0)
          if (ec > 0) ec = textBoundary(env, lines[el], ec - 1, 1)
          var selected = lines.slice(sl, el + 1)
          selected[selected.length - 1] = selected[selected.length - 1].slice(0, ec)
          selected[0] = selected[0].slice(sc)
          var copied = env.clipboard.set(selected.join('\n'))
          if (input.key === 'Cut' && copied !== false) { _deleteSelection(); textChanged = true }
          changed = true
        }
      } else if (input.key === 'Paste') {
        var pasted = env.clipboard && env.clipboard.get ? env.clipboard.get() : null
        if (typeof pasted === 'string' && pasted.length) {
          _deleteSelection()
          var parts = pasted.replace(/\r\n?/g, '\n').split('\n')
          var prefix = lines[curLine].slice(0, curCol), suffix = lines[curLine].slice(curCol)
          var lastColumn = parts.length === 1 ? curCol + parts[0].length : parts[parts.length - 1].length
          parts[0] = prefix + parts[0]
          parts[parts.length - 1] += suffix
          // Avoid apply()/spread argument limits for large clipboard contents.
          s.lines = lines = lines.slice(0, curLine).concat(parts, lines.slice(curLine + 1))
          curLine += parts.length - 1; curCol = lastColumn
          changed = true; textChanged = true
        }
      } else if (input.key === 'Enter') {
        _deleteSelection()
        var before = lines[curLine].slice(0, curCol)
        var after = lines[curLine].slice(curCol)
        lines[curLine] = before
        lines.splice(curLine + 1, 0, after)
        curLine++
        curCol = 0
        changed = true; textChanged = true
      } else if (input.key === 'Backspace') {
        changed = true
        if (_deleteSelection()) { textChanged = true }
        else if (curCol > 0) {
          var previous = textBoundary(env, lines[curLine], curCol, -1)
          lines[curLine] = lines[curLine].slice(0, previous) + lines[curLine].slice(curCol)
          curCol = previous
          textChanged = true
        } else if (curLine > 0) {
          curCol = lines[curLine - 1].length
          lines[curLine - 1] += lines[curLine]
          lines.splice(curLine, 1)
          curLine--
          textChanged = true
        }
      } else if (input.key === 'Delete') {
        changed = true
        if (_deleteSelection()) { textChanged = true }
        else if (curCol < lines[curLine].length) {
          var next = textBoundary(env, lines[curLine], curCol, 1)
          lines[curLine] = lines[curLine].slice(0, curCol) + lines[curLine].slice(next)
          textChanged = true
        } else if (curLine < lines.length - 1) {
          lines[curLine] += lines[curLine + 1]
          lines.splice(curLine + 1, 1)
          textChanged = true
        }
      } else if (['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End'].indexOf(moveKey) >= 0) {
        var anchorLine = s.selActive ? s.selAnchorLine : curLine
        var anchorCol = s.selActive ? s.selAnchorCol : curCol
        if (s.selActive && !extending && moveKey !== 'Home' && moveKey !== 'End') {
          var sl = s.selStartLine, sc = s.selStartCol, el = s.selEndLine, ec = s.selEndCol
          if (sl > el || (sl === el && sc > ec)) { var swap = sl; sl = el; el = swap; swap = sc; sc = ec; ec = swap }
          var backward = moveKey === 'ArrowLeft' || moveKey === 'ArrowUp'
          curLine = backward ? sl : el; curCol = backward ? sc : ec
          if (env.cache) env.cache('_notesVertical', null)
        } else if (moveKey === 'ArrowUp' || moveKey === 'ArrowDown') {
          var moved = self._moveVertical(ctx, env, lines, curLine, curCol, maxTextW, moveKey === 'ArrowUp' ? -1 : 1)
          curLine = moved.line; curCol = moved.col
        } else if (moveKey === 'ArrowLeft') {
          if (curCol > 0) curCol = textBoundary(env, lines[curLine], curCol, -1)
          else if (curLine > 0) { curLine--; curCol = lines[curLine].length }
        } else if (moveKey === 'ArrowRight') {
          if (curCol < lines[curLine].length) curCol = textBoundary(env, lines[curLine], curCol, 1)
          else if (curLine < lines.length - 1) { curLine++; curCol = 0 }
        } else curCol = moveKey === 'Home' ? 0 : lines[curLine].length
        if (extending) {
          s.selAnchorLine = anchorLine; s.selAnchorCol = anchorCol; s.selAnchorEndCol = anchorCol
          s.selStartLine = anchorLine; s.selStartCol = anchorCol
          s.selEndLine = curLine; s.selEndCol = curCol
          s.selActive = anchorLine !== curLine || anchorCol !== curCol
        } else s.selActive = false
        changed = true
      } else if (input.text) {
        _deleteSelection()
        lines[curLine] = lines[curLine].slice(0, curCol) + input.text + lines[curLine].slice(curCol)
        curCol += input.text.length
        changed = true; textChanged = true
      }
    }

    ctx.setFont(FONT.small)
    var lineMetrics = ctx.measureText('Mg')
    var lineH = lineMetrics.height + GAP
    var vmap = this._buildVisualLines(ctx, lines, maxTextW, env)
    var vlines = vmap.vlines

    // Helper: convert local (tx,ty) to (line, col)
    var _posFromXY = function(tx, ty) {
      if (ty < contentY) return null
      var vi = Math.floor((ty - contentY) / lineH) + (s.scrollY || 0)
      if (vi < 0) vi = 0
      if (vi >= vlines.length) vi = vlines.length - 1
      var vl = vlines[vi]
      ctx.setFont(vl.font)
      var col = vl.startCol, wordCol = vl.startCol, distance = Infinity
      for (var ci = 0; ci <= vl.text.length;) {
        var px = ctx.measureText(vl.text.slice(0, ci)).width + PAD
        var delta = Math.abs(px - tx)
        if (delta < distance) { distance = delta; col = vl.startCol + ci }
        // Word selection uses the glyph under the finger, not the nearest caret
        // (the right half of a final letter otherwise selects following space).
        if (px <= tx && ci < vl.text.length) wordCol = vl.startCol + ci
        if (ci === vl.text.length) break
        ci = textBoundary(env, vl.text, ci, 1)
      }
      ctx.setFont(FONT.small)
      return { line: vl.lineIdx, col: col, wordCol: wordCol }
    }

    var _wordAt = function(line, col) {
      return textWordRange(env,lines[line],col) || {start:0,end:0}
    }

    var touch = input.touch || {}
    var drag = input.drag

    // Tap: place cursor or double-tap to select word
    if (touch.active && touch.type === 'tap') {
      env.showKeyboard && env.showKeyboard('prose')
      var pos = _posFromXY(touch.x, touch.y)
      if (pos) {
        s.editing = true
        var now = Date.now()
        var dblTap = s._lastTapTime && (now - s._lastTapTime) < 400 &&
          s._lastTapLine === pos.line && Math.abs(s._lastTapCol - pos.col) < 3
        if (dblTap) {
          var wb = _wordAt(pos.line, pos.wordCol)
          s.selActive = true
          s.selStartLine = pos.line; s.selStartCol = wb.start
          s.selEndLine = pos.line; s.selEndCol = wb.end
          s.selAnchorLine = pos.line; s.selAnchorCol = wb.start; s.selAnchorEndCol = wb.end
          curLine = pos.line; curCol = wb.end
          s._lastTapTime = 0
        } else {
          curLine = pos.line; curCol = pos.col
          s.selActive = false
          s._lastTapTime = now
          s._lastTapLine = pos.line
          s._lastTapCol = pos.col
        }
        changed = true
      }
    }

    // Long press: select word
    if (touch.active && touch.type === 'hold' && !(drag && drag.active)) {
      env.showKeyboard && env.showKeyboard('prose')
      var pos = _posFromXY(touch.x, touch.y)
      if (pos) {
        s.editing = true
        var wb = _wordAt(pos.line, pos.wordCol)
        s.selActive = true
        s.selStartLine = pos.line; s.selStartCol = wb.start
        s.selEndLine = pos.line; s.selEndCol = wb.end
        s.selAnchorLine = pos.line; s.selAnchorCol = wb.start; s.selAnchorEndCol = wb.end
        curLine = pos.line; curCol = wb.end
        changed = true
      }
    }

    // Drag: extend selection with word-snap
    if (drag && (drag.active || drag.ended) && s.selActive) {
      var pos = _posFromXY(drag.x, drag.y)
      if (pos) {
        s.editing = true
        var wb = _wordAt(pos.line, pos.wordCol)
        var afterAnchor = pos.line > s.selAnchorLine ||
          (pos.line === s.selAnchorLine && pos.col >= s.selAnchorCol)
        if (afterAnchor) {
          s.selStartLine = s.selAnchorLine; s.selStartCol = s.selAnchorCol
          s.selEndLine = pos.line; s.selEndCol = wb.end
          curLine = pos.line; curCol = wb.end
        } else {
          s.selStartLine = pos.line; s.selStartCol = wb.start
          s.selEndLine = s.selAnchorLine; s.selEndCol = s.selAnchorEndCol
          curLine = pos.line; curCol = wb.start
        }
        changed = true
      }
    }

    // Drag without selection: move cursor
    if (drag && (drag.active || drag.ended) && !s.selActive) {
      var pos = _posFromXY(drag.x, drag.y)
      if (pos) { s.editing = true; curLine = pos.line; curCol = pos.col; changed = true }
    }

    s.cursorLine = curLine
    s.cursorCol = textBoundary(env, lines[curLine], curCol, 0)

    if (textChanged) {
      var body = lines.join('\n')
      if (!historyAction && body !== beforeEdit.text) {
        history.undo.push(beforeEdit)
        history.redo = []
      }
      history.current = body
      // Bound both snapshot count and retained UTF-16 text (about 2 MiB).
      var size = function(stack) { return stack.reduce(function(n, entry) { return n + entry.text.length }, 0) }
      while (history.undo.length + history.redo.length > 50 || size(history.undo) + size(history.redo) > 1048576) {
        if (history.undo.length) history.undo.shift()
        else history.redo.shift()
      }
    }
    if (env.cache) env.cache('_editHistory', history)

    // Auto-save to file
    if (textChanged && noteId) {
      var newBody = lines.join('\n')
      env.fs.write('notes/' + noteId + '.txt', newBody)
    }

    // notes@full seeds keyboard focus here ({focus:true}), so keys reach this
    // editor and not the screen. The ones the screen acts on -- leaving the
    // note (Escape / Back) and hiding the overlay keyboard -- are declined so
    // they bubble up to it.
    if (input.key === 'Escape' || input.key === 'Back' || input.hit === 'kbd:hide') {
      return { handled: false, repaint: changed }
    }
    return changed
  },

  _moveVertical: function(ctx, env, lines, line, col, width, direction) {
    var map = this._buildVisualLines(ctx, lines, width, env)
    var current = this._cursorToVisLine(map,line,col), row = map.vlines[current]
    var text = lines.join('\n'), previous = env.cache && env.cache('_notesVertical')
    ctx.setFont(row.font)
    var x = previous && previous.text === text && previous.line === line && previous.col === col && previous.width === width
      ? previous.x : ctx.measureText(lines[line].slice(row.startCol,Math.max(row.startCol,col))).width
    var targetIndex = current + direction
    if (targetIndex >= 0 && targetIndex < map.vlines.length) {
      var target = map.vlines[targetIndex], best = 0, distance = Infinity
      ctx.setFont(target.font)
      for (var stop = 0; stop <= target.text.length;) {
        if (stop === target.text.length && stop > 0 && targetIndex + 1 < map.vlines.length &&
            map.vlines[targetIndex+1].lineIdx === target.lineIdx && map.vlines[targetIndex+1].startCol === target.startCol+stop) break
        var delta = Math.abs(ctx.measureText(target.text.slice(0,stop)).width-x)
        if (delta < distance) { best = stop; distance = delta }
        if (stop === target.text.length) break
        stop = textBoundary(env,target.text,stop,1)
      }
      line = target.lineIdx; col = target.startCol + best
    }
    if (env.cache) env.cache('_notesVertical',{text:text,line:line,col:col,width:width,x:x})
    ctx.setFont(FONT.small)
    return {line:line,col:col}
  },

  _editSnapshot: function(s) {
    var position = {}
    ;['cursorLine', 'cursorCol', 'scrollY', 'selActive', 'selStartLine', 'selStartCol',
      'selEndLine', 'selEndCol', 'selAnchorLine', 'selAnchorCol', 'selAnchorEndCol'].forEach(function(key) {
      position[key] = s[key]
    })
    return { text: s.lines.join('\n'), position: position }
  },

  render(ctx, env) {
    _ctx = ctx
    var W = env.w, H = env.h
    var s = env.state
    if (!s.lines) s.lines = ['']
    var keyboardInset = env.system && env.system.keyboardInset ? env.system.keyboardInset : 0
    keyboardInset = Math.max(0, Math.min(H, keyboardInset))
    var viewH = Math.max(0, H - keyboardInset)
    // Address body gestures to this embedded editor instead of its container.
    if (viewH > 0) env.hitZone(0, 0, W, viewH, 'notes_editor_body')

    var lines = s.lines
    var curLine = s.cursorLine
    var curCol = textBoundary(env, lines[curLine], s.cursorCol, 0)
    var maxTextW = W - PAD * 2
    var contentY = 0
    var self = this

    ctx.clear(THEME.bg)
    ctx.setColor(THEME.ink)

    // Build visual line map for touch handling and rendering
    ctx.setFont(FONT.small)
    var lineMetrics = ctx.measureText('Mg')
    var lineH = lineMetrics.height + GAP
    var visibleLines = Math.max(1, Math.floor(viewH / lineH))
    var vmap = this._buildVisualLines(ctx, lines, maxTextW, env)
    var vlines = vmap.vlines

    // Find visual line for cursor
    var curVisLine = this._cursorToVisLine(vmap, curLine, curCol)

    // Auto-scroll
    if (curVisLine < s.scrollY) s.scrollY = curVisLine
    else if (curVisLine >= s.scrollY + visibleLines) s.scrollY = curVisLine - visibleLines + 1
    var scrollY = s.scrollY

    // Render visual lines
    ctx.clip(0, contentY, W, viewH)

    // Normalize selection
    var selSL = s.selStartLine, selSC = s.selStartCol
    var selEL = s.selEndLine, selEC = s.selEndCol
    if (s.selActive && (selSL > selEL || (selSL === selEL && selSC > selEC))) {
      var tl = selSL, tc = selSC
      selSL = selEL; selSC = selEC; selEL = tl; selEC = tc
    }

    for (var vi = scrollY; vi < Math.min(vlines.length, scrollY + visibleLines + 1); vi++) {
      var vl = vlines[vi]
      var ly = contentY + (vi - scrollY) * lineH
      var textX = PAD
      var logIdx = vl.lineIdx
      var dispText = vl.text
      var dispFont = vl.font
      var startCol = vl.startCol
      var endCol = startCol + dispText.length

      // Selection highlight
      if (s.selActive && logIdx >= selSL && logIdx <= selEL) {
        ctx.setFont(dispFont)
        var dm = ctx.measureText('Mg')
        var hlStart = (logIdx === selSL) ? Math.max(0, selSC - startCol) : 0
        var hlEnd = (logIdx === selEL) ? Math.max(0, selEC - startCol) : dispText.length
        hlStart = Math.max(0, Math.min(hlStart, dispText.length))
        hlEnd = Math.max(0, Math.min(hlEnd, dispText.length))
        var x1 = textX + ctx.measureText(dispText.slice(0, hlStart)).width
        var x2 = textX + ctx.measureText(dispText.slice(0, hlEnd)).width
        var textTop = ly + lineH - GAP
        if (x2 > x1) {
          ctx.setColor('#cccccc')
          ctx.fillRect(x1, textTop, x2 - x1, dm.height)
          ctx.setColor(THEME.ink)
        }
        ctx.setFont(FONT.small)
      }

      ctx.setFont(dispFont)
      ctx.fillText(dispText, textX, ly + lineH - GAP)
      ctx.setFont(FONT.small)

      // Selection handles
      if (s.selActive) {
        ctx.setFont(dispFont)
        var dm2 = ctx.measureText('Mg')
        var htTop = ly + lineH - GAP
        if (logIdx === selSL && selSC >= startCol && selSC <= endCol) {
          var hOff = selSC - startCol
          var hx = textX + ctx.measureText(dispText.slice(0, hOff)).width
          ctx.fillRect(hx - 1, htTop, 2, dm2.height)
          ctx.fillCircle(hx, htTop - 4, 4)
        }
        if (logIdx === selEL && selEC >= startCol && selEC <= endCol) {
          var hOff = selEC - startCol
          var hx = textX + ctx.measureText(dispText.slice(0, hOff)).width
          ctx.fillRect(hx - 1, htTop, 2, dm2.height)
          ctx.fillCircle(hx, htTop + dm2.height + 4, 4)
        }
        ctx.setFont(FONT.small)
      }

      // Blinking cursor
      if (s.editing !== false && !s.selActive && vi === curVisLine && Math.floor(Date.now() / 500) % 2 === 0) {
        ctx.setFont(dispFont)
        var cursorOffset = Math.max(0, Math.min(curCol - startCol, dispText.length))
        var cxPos = textX + ctx.measureText(dispText.slice(0, cursorOffset)).width
        var cm = ctx.measureText('Mg')
        ctx.fillRect(cxPos, ly + lineH - GAP, 2, cm.height)
        ctx.setFont(FONT.small)
      }
    }

    ctx.unclip()
    env.timer(500 - (Date.now() % 500) + 10)
  },

  _wrapLine: function(ctx, text, maxW, env) {
    if (text.length === 0) return [{ text: '', startCol: 0 }]
    var result = []
    var pos = 0
    while (pos < text.length) {
      var remaining = text.slice(pos)
      var w = ctx.measureText(remaining).width
      if (w <= maxW) { result.push({ text: remaining, startCol: pos }); break }
      var lo = 1, hi = remaining.length, fit = 1
      while (lo <= hi) {
        var mid = (lo + hi) >> 1
        if (ctx.measureText(remaining.slice(0, mid)).width <= maxW) { fit = mid; lo = mid + 1 }
        else { hi = mid - 1 }
      }
      var breakAt = fit
      for (var j = fit; j > Math.max(0, fit - 15); j--) {
        if (remaining[j - 1] === ' ') { breakAt = j; break }
      }
      breakAt = textBoundary(env, remaining, breakAt, 0) || textBoundary(env, remaining, 0, 1)
      result.push({ text: remaining.slice(0, breakAt), startCol: pos })
      pos += breakAt
    }
    if (result.length === 0) result.push({ text: '', startCol: 0 })
    return result
  },

  _buildVisualLines: function(ctx, lines, maxW, env) {
    var vlines = []
    var logToVis = []
    for (var i = 0; i < lines.length; i++) {
      logToVis.push(vlines.length)
      var line = lines[i]
      var font = FONT.small
      var prefixLen = 0
      if (line.startsWith('# ')) { font = FONT.title; prefixLen = 2 }
      else if (line.startsWith('## ')) { font = FONT.section; prefixLen = 3 }
      ctx.setFont(font)
      var wrapped = this._wrapLine(ctx, line.slice(prefixLen), maxW, env)
      for (var j = 0; j < wrapped.length; j++) {
        vlines.push({
          lineIdx: i, text: wrapped[j].text,
          startCol: prefixLen + wrapped[j].startCol,
          font: font, prefixLen: prefixLen
        })
      }
    }
    ctx.setFont(FONT.small)
    return { vlines: vlines, logToVis: logToVis }
  },

  _cursorToVisLine: function(vmap, logLine, logCol) {
    var start = vmap.logToVis[logLine]
    var end = (logLine + 1 < vmap.logToVis.length) ? vmap.logToVis[logLine + 1] : vmap.vlines.length
    for (var i = end - 1; i >= start; i--) {
      if (logCol >= vmap.vlines[i].startCol) return i
    }
    return start
  },

  destroy(env) { env.cancelTimers() }
}
