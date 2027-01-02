// Berrry-owned soft keyboard (the Kindle host's input device). Zone ids are
// "kbd:<key>"; the HOST turns a kbd:* tap into the key/text event the focused
// widget receives, so this module never emits keys itself. It only latches
// modifiers and layers in onInput and draws in render. Never claim an event
// here: a claimed kbd:escape would veto the Back it stands for.

function syncMode(s, env) {
  var mode = env.params && env.params.mode ? String(env.params.mode) : 'text'
  if (s.mode !== mode) {
    s.mode = mode
    s.shift = false
    s.ctrl = false
    s.symbols = mode === 'number' || mode === 'numeric'
  }
  if (s.ctrl == null) s.ctrl = false
  return mode
}

function shouldReleaseModifiers(hit) {
  if (!hit || hit.indexOf('kbd:') !== 0) return false
  var k = hit.slice(4)
  return !({
    shift: 1,
    ctrl: 1,
    symbols: 1,
    abc: 1,
    hide: 1,
    joy: 1
  })[k]
}

module.exports = {
  name: 'input.keyboard',
  params: {},

  init(env) {
    initState(env, { shift: false, ctrl: false, symbols: false, mode: 'text' })
  },

  onInput(events, env) {
    var s = env.state
    syncMode(s, env)
    var repaint = false
    for (var i = 0; i < events.length; i++) {
      var hit = events[i] && events[i].hit
      if (!hit || hit.indexOf('kbd:') !== 0) continue
      if (hit === 'kbd:shift') {
        s.shift = !s.shift
      } else if (hit === 'kbd:ctrl') {
        s.ctrl = !s.ctrl
      } else if (hit === 'kbd:symbols') {
        s.symbols = true
        s.shift = false
      } else if (hit === 'kbd:abc') {
        s.symbols = false
        s.shift = false
      } else if (shouldReleaseModifiers(hit)) {
        if (s.shift) s.shift = false
        if (s.ctrl) s.ctrl = false
      }
      repaint = true
    }
    return repaint
  },

  render(ctx, env) {
    var s = env.state
    var input = env.input || {}
    var W = env.w
    var H = env.h
    var mode = syncMode(s, env)
    var terminalMode = mode === 'terminal' || mode === 'agent'

    var useSymbols = !!s.symbols
    var gap = Math.max(4, Math.floor(GAP * 0.75))
    var rowCount = 4
    var rowH = Math.max(34, Math.floor((H - gap * (rowCount + 1)) / rowCount))
    var y = gap

    ctx.setColor(THEME.bg)
    ctx.fillRect(0, 0, W, H)
    ctx.setColor(THEME.ink)
    ctx.setFont(FONT.small)

    function keyPressed(hit) {
      return input.pressed === hit
    }

    function centerText(text, x, y0, w, h) {
      var m = ctx.measureText(text)
      ctx.fillText(text, x + Math.floor((w - m.width) / 2), y0 + Math.floor((h - m.height) / 2))
    }

    function drawJoystick(x, y0, w, h, hit) {
      var pressed = keyPressed(hit)
      drawButton(ctx, env, '', x, y0, w, h, hit, { compact: true, pressed: pressed })
      ctx.setColor(pressed ? '#FFFFFF' : '#000000')
      var cx = x + Math.floor(w / 2)
      var cy = y0 + Math.floor(h / 2)
      var r = Math.max(3, Math.floor(Math.min(w, h) / 14))
      var dx = Math.max(14, Math.floor(w * 0.24))
      var dy = Math.max(10, Math.floor(h * 0.24))
      ctx.setLineWidth(Math.max(1, uiControlStroke(env)))
      ctx.drawLine(cx - dx, cy, cx + dx, cy)
      ctx.drawLine(cx, cy - dy, cx, cy + dy)
      ctx.setLineWidth(1)
      ctx.fillCircle(cx, cy, r)
      centerText('^', cx - 8, y0 + Math.max(2, Math.floor(h * 0.08)), 16, FONT.small + 2)
      centerText('v', cx - 8, y0 + h - FONT.small - Math.max(4, Math.floor(h * 0.10)), 16, FONT.small + 2)
      centerText('<', x + Math.max(4, Math.floor(w * 0.12)), cy - Math.floor(FONT.small / 2), 16, FONT.small + 2)
      centerText('>', x + w - Math.max(20, Math.floor(w * 0.20)), cy - Math.floor(FONT.small / 2), 16, FONT.small + 2)
      ctx.setColor(THEME.ink)
    }

    function drawKey(item, x, y0, w, h) {
      if (item.joy) {
        drawJoystick(x, y0, w, h, item.hit)
        return
      }
      drawButton(ctx, env, item.label, x, y0, w, h, item.hit, {
        compact: true,
        filled: !!item.filled,
        labelAlt: item.labelAlt,
        pressed: keyPressed(item.hit)
      })
    }

    function drawWeightedRow(items) {
      var weight = 0
      for (var i = 0; i < items.length; i++) weight += items[i].weight || 1
      var keyW = Math.floor((W - gap * (items.length + 1)) / weight)
      var x = gap
      for (var j = 0; j < items.length; j++) {
        var item = items[j]
        var w = Math.floor(keyW * (item.weight || 1))
        if (j === items.length - 1) w = W - x - gap
        drawKey(item, x, y, w, rowH)
        x += w + gap
      }
      y += rowH + gap
    }

    function ctrlHit(ch) {
      if (!s.ctrl || !ch || ch.length !== 1 || ch === ' ') return null
      return 'kbd:ctrl-' + ch.toLowerCase()
    }

    function printable(label) {
      return { label: label, hit: ctrlHit(label) || 'kbd:' + label }
    }

    function charItems(chars) {
      var out = []
      for (var i = 0; i < chars.length; i++) {
        var ch = chars[i]
        var label = s.shift && !useSymbols ? ch.toUpperCase() : ch
        out.push(printable(label))
      }
      return out
    }

    // Each char row is [side key][10 chars][side key]. The three rows carry the
    // same total weight (ROW_WEIGHT), so every char key is the same size, and the
    // left key grows a quarter key per row to stagger the rows like a real
    // keyboard. Shifts stay narrow so the letters keep the width.
    var ROW_WEIGHT = 12.8
    var ESC_W = 1.05
    var TAB_W = 1.3
    var SHIFT_L_W = 1.55
    var BKSP_W = ROW_WEIGHT - 10 - ESC_W
    var ENTER_W = ROW_WEIGHT - 10 - TAB_W
    var SHIFT_R_W = ROW_WEIGHT - 10 - SHIFT_L_W

    function backspaceKey() {
      return s.shift
        ? { label: 'Del', hit: 'kbd:delete', weight: BKSP_W }
        : { label: 'Bksp', hit: 'kbd:backspace', weight: BKSP_W }
    }

    function shiftKey(weight) {
      // The stagger makes the right Shift the narrowest side key, so give it
      // shorter spellings to fall back on instead of ellipsizing to "S...".
      return {
        label: 'Shift', labelAlt: ['Shft', 'Sh'],
        hit: 'kbd:shift', filled: s.shift, weight: weight || SHIFT_R_W
      }
    }

    function ctrlKey() {
      return { label: 'Ctrl', hit: 'kbd:ctrl', filled: s.ctrl, weight: 1.35 }
    }

    function bottomModeKey() {
      return useSymbols
        ? { label: 'ABC', hit: 'kbd:abc', filled: true, weight: 1.25 }
        : { label: '123', hit: 'kbd:symbols', weight: 1.25 }
    }

    function bottomRow() {
      drawWeightedRow([
        bottomModeKey(),
        ctrlKey(),
        { label: 'Space', hit: 'kbd:space', weight: 5.2 },
        { label: 'Hide', hit: 'kbd:hide', weight: 1.1 },
        { label: '', hit: 'kbd:joy', joy: true, weight: terminalMode ? 2.25 : 1.9 }
      ])
    }

    if (useSymbols) {
      drawWeightedRow([
        { label: 'Esc', hit: 'kbd:escape', weight: ESC_W }
      ].concat(charItems((s.shift ? '!@#$%^&*()' : '1234567890').split('')), [
        backspaceKey()
      ]))
      drawWeightedRow([
        { label: 'Tab', hit: 'kbd:tab', weight: TAB_W }
      ].concat(charItems(s.shift
        ? ['_', '\\', '|', '~', '{', '}', '[', ']', '<', '>']
        : ['-', '/', ':', ';', '(', ')', '$', '&', '@', '"']
      ), [
        { label: 'Enter', hit: 'kbd:enter', weight: ENTER_W }
      ]))
      drawWeightedRow([
        shiftKey(SHIFT_L_W)
      ].concat(charItems(s.shift
        ? ['.', ',', '?', '!', ';', ':', '+', '=', '-', '/']
        : ['.', ',', '?', '!', "'", '+', '=', '[', ']', '\\']
      ), [
        shiftKey(SHIFT_R_W)
      ]))
      bottomRow()
    } else {
      drawWeightedRow([
        { label: 'Esc', hit: 'kbd:escape', weight: ESC_W }
      ].concat(charItems('qwertyuiop'.split('')), [
        backspaceKey()
      ]))
      drawWeightedRow([
        { label: 'Tab', hit: 'kbd:tab', weight: TAB_W }
      ].concat(charItems(['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', "'"]), [
        { label: 'Enter', hit: 'kbd:enter', weight: ENTER_W }
      ]))
      drawWeightedRow([
        shiftKey(SHIFT_L_W)
      ].concat(charItems(['z', 'x', 'c', 'v', 'b', 'n', 'm', ',', '.', '/']), [
        shiftKey(SHIFT_R_W)
      ]))
      bottomRow()
    }
  },

  destroy(env) {}
}
