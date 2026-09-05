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
    var input = env.input || {}
    var W = env.w
    var noteId = env.params && env.params.noteId
    if (!s.lines) s.lines = ['']
    var lines = s.lines
    var curLine = s.cursorLine
    var curCol = s.cursorCol
    var maxTextW = W - PAD * 2
    var contentY = 0
    var self = this
    var changed = false
    var textChanged = false

    // Escape stops editing. This widget is embedded, so the nav pop is its
    // host's business, not its own -- but the host cannot know the field was
    // open. Handled here and left UNCLAIMED on purpose: notes@full owns the
    // screen, so the same Escape must still reach it.
    if (input.key === 'Escape') {
      s.editing = false
      if (env.hideKeyboard) env.hideKeyboard()
      changed = true
    }

    // Helper: delete selected text
    var _deleteSelection = function() {
      if (!s.selActive) return false
      var sl = s.selStartLine, sc = s.selStartCol
      var el = s.selEndLine, ec = s.selEndCol
      if (sl > el || (sl === el && sc > ec)) {
        var t = sl; sl = el; el = t; t = sc; sc = ec; ec = t
      }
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
      if (input.key === 'Enter') {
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
          lines[curLine] = lines[curLine].slice(0, curCol - 1) + lines[curLine].slice(curCol)
          curCol--
          textChanged = true
        } else if (curLine > 0) {
          curCol = lines[curLine - 1].length
          lines[curLine - 1] += lines[curLine]
          lines.splice(curLine, 1)
          curLine--
          textChanged = true
        }
      } else if (input.key === 'ArrowUp') {
        var _vmap = self._buildVisualLines(ctx, lines, maxTextW)
        var _cvi = self._cursorToVisLine(_vmap, curLine, curCol)
        if (_cvi > 0) {
          var prevVl = _vmap.vlines[_cvi - 1]
          curLine = prevVl.lineIdx
          var offsetInVl = Math.min(curCol - (_vmap.vlines[_cvi].startCol), prevVl.text.length)
          curCol = prevVl.startCol + Math.max(0, offsetInVl)
          curCol = Math.min(curCol, lines[curLine].length)
        }
        changed = true
      } else if (input.key === 'ArrowDown') {
        var _vmap = self._buildVisualLines(ctx, lines, maxTextW)
        var _cvi = self._cursorToVisLine(_vmap, curLine, curCol)
        if (_cvi < _vmap.vlines.length - 1) {
          var nextVl = _vmap.vlines[_cvi + 1]
          curLine = nextVl.lineIdx
          var offsetInVl = Math.min(curCol - (_vmap.vlines[_cvi].startCol), nextVl.text.length)
          curCol = nextVl.startCol + Math.max(0, offsetInVl)
          curCol = Math.min(curCol, lines[curLine].length)
        }
        changed = true
      } else if (input.key === 'ArrowLeft') {
        if (curCol > 0) curCol--
        else if (curLine > 0) { curLine--; curCol = lines[curLine].length }
        changed = true
      } else if (input.key === 'ArrowRight') {
        if (curCol < lines[curLine].length) curCol++
        else if (curLine < lines.length - 1) { curLine++; curCol = 0 }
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
    var vmap = this._buildVisualLines(ctx, lines, maxTextW)
    var vlines = vmap.vlines

    // Helper: convert local (tx,ty) to (line, col)
    var _posFromXY = function(tx, ty) {
      if (ty < contentY) return null
      var vi = Math.floor((ty - contentY) / lineH) + (s.scrollY || 0)
      if (vi < 0) vi = 0
      if (vi >= vlines.length) vi = vlines.length - 1
      var vl = vlines[vi]
      ctx.setFont(vl.font)
      var col = vl.startCol + vl.text.length
      for (var ci = 0; ci <= vl.text.length; ci++) {
        if (ctx.measureText(vl.text.slice(0, ci)).width + PAD >= tx) {
          col = vl.startCol + ci
          break
        }
      }
      col = Math.min(col, lines[vl.lineIdx].length)
      ctx.setFont(FONT.small)
      return { line: vl.lineIdx, col: col }
    }

    // Helper: word boundaries
    var _wordAt = function(line, col) {
      var text = lines[line]
      var start = col, end = col
      while (start > 0 && /\w/.test(text[start - 1])) start--
      while (end < text.length && /\w/.test(text[end])) end++
      if (start === end) { start = Math.max(0, col - 1); end = Math.min(text.length, col + 1) }
      return { start: start, end: end }
    }

    var touch = input.touch || {}
    var drag = input.drag

    // Tap: place cursor or double-tap to select word
    if (touch.active && touch.type === 'tap') {
      env.showKeyboard && env.showKeyboard('text')
      var pos = _posFromXY(touch.x, touch.y)
      if (pos) {
        s.editing = true
        var now = Date.now()
        var dblTap = s._lastTapTime && (now - s._lastTapTime) < 400 &&
          s._lastTapLine === pos.line && Math.abs(s._lastTapCol - pos.col) < 3
        if (dblTap) {
          var wb = _wordAt(pos.line, pos.col)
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
      env.showKeyboard && env.showKeyboard('text')
      var pos = _posFromXY(touch.x, touch.y)
      if (pos) {
        s.editing = true
        var wb = _wordAt(pos.line, pos.col)
        s.selActive = true
        s.selStartLine = pos.line; s.selStartCol = wb.start
        s.selEndLine = pos.line; s.selEndCol = wb.end
        s.selAnchorLine = pos.line; s.selAnchorCol = wb.start; s.selAnchorEndCol = wb.end
        curLine = pos.line; curCol = wb.end
        changed = true
      }
    }

    // Drag: extend selection with word-snap
    if (drag && drag.active && s.selActive) {
      var pos = _posFromXY(drag.x, drag.y)
      if (pos) {
        s.editing = true
        var wb = _wordAt(pos.line, pos.col)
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
    if (drag && drag.active && !s.selActive) {
      var pos = _posFromXY(drag.x, drag.y)
      if (pos) { s.editing = true; curLine = pos.line; curCol = pos.col; changed = true }
    }

    s.cursorLine = curLine
    s.cursorCol = curCol

    // Auto-save to file
    if (textChanged && noteId) {
      var newBody = lines.join('\n')
      env.fs.write('notes/' + noteId + '.txt', newBody)
    }

    return changed
  },

  render(ctx, env) {
    _ctx = ctx
    var W = env.w, H = env.h
    var s = env.state
    if (!s.lines) s.lines = ['']
    var keyboardInset = env.system && env.system.keyboardInset ? env.system.keyboardInset : 0
    keyboardInset = Math.max(0, Math.min(H, keyboardInset))
    var viewH = Math.max(0, H - keyboardInset)

    var lines = s.lines
    var curLine = s.cursorLine
    var curCol = s.cursorCol
    var maxTextW = W - PAD * 2
    var contentY = 0
    var self = this

    ctx.clear('#ffffff')
    ctx.setColor('#000000')

    // Build visual line map for touch handling and rendering
    ctx.setFont(FONT.small)
    var lineMetrics = ctx.measureText('Mg')
    var lineH = lineMetrics.height + GAP
    var visibleLines = Math.max(1, Math.floor(viewH / lineH))
    var vmap = this._buildVisualLines(ctx, lines, maxTextW)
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
          ctx.setColor('#000000')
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

  _wrapLine: function(ctx, text, maxW) {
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
      result.push({ text: remaining.slice(0, breakAt), startCol: pos })
      pos += breakAt
    }
    if (result.length === 0) result.push({ text: '', startCol: 0 })
    return result
  },

  _buildVisualLines: function(ctx, lines, maxW) {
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
      var wrapped = this._wrapLine(ctx, line.slice(prefixLen), maxW)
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
