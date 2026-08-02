module.exports = {
  name: 'input.keyboard',
  params: {},

  init(env) {
    initState(env, { shift: false, symbols: false, mode: 'text' })
  },

  render(ctx, env) {
    var s = env.state
    var W = env.w
    var H = env.h
    var mode = env.params && env.params.mode ? String(env.params.mode) : 'text'
    if (s.mode !== mode) {
      s.mode = mode
      s.shift = false
      s.symbols = mode === 'number' || mode === 'numeric'
    }

    var useSymbols = !!s.symbols
    var gap = Math.max(4, Math.floor(GAP * 0.75))
    var rowCount = 5
    var rowH = Math.max(34, Math.floor((H - gap * (rowCount + 1)) / rowCount))
    var y = gap

    ctx.setColor('#FFFFFF')
    ctx.fillRect(0, 0, W, H)
    ctx.setColor('#000000')
    ctx.setFont(FONT.small)

    function isTextKey(hit) {
      if (!hit || hit.indexOf('kbd:') !== 0) return false
      var k = hit.slice(4)
      return !({
        shift: 1,
        symbols: 1,
        abc: 1,
        backspace: 1,
        enter: 1,
        escape: 1,
        space: 1,
        tab: 1,
        left: 1,
        right: 1,
        up: 1,
        down: 1,
        pageup: 1,
        pagedown: 1
      })[k]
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
        drawButton(ctx, env, item.label, x, y, w, rowH, item.hit, {
          compact: true,
          filled: !!item.filled
        })
        x += w + gap
      }
      y += rowH + gap
    }

    function charItems(chars) {
      var out = []
      for (var i = 0; i < chars.length; i++) {
        var ch = chars[i]
        var label = s.shift && !useSymbols ? ch.toUpperCase() : ch
        out.push({ label: label, hit: 'kbd:' + label })
      }
      return out
    }

    if (useSymbols) {
      drawWeightedRow(charItems('1234567890'.split('')))
      drawWeightedRow(charItems(['-', '/', ':', ';', '(', ')', '$', '&', '@']))
      drawWeightedRow(charItems(['.', ',', '?', '!', "'", '"', '+', '=', '#']))
      drawWeightedRow([
        { label: 'ABC', hit: 'kbd:abc', filled: true, weight: 1.3 },
        { label: 'tab', hit: 'kbd:tab', weight: 1.1 },
        { label: 'BS', hit: 'kbd:backspace', weight: 1.1 },
        { label: '<', hit: 'kbd:left' },
        { label: '^', hit: 'kbd:up' },
        { label: 'v', hit: 'kbd:down' },
        { label: '>', hit: 'kbd:right' }
      ])
    } else {
      drawWeightedRow(charItems('qwertyuiop'.split('')))
      drawWeightedRow(charItems('asdfghjkl'.split('')))
      drawWeightedRow([
        { label: s.shift ? 'SHIFT' : 'shift', hit: 'kbd:shift', filled: s.shift, weight: 1.6 },
        { label: s.shift ? 'Z' : 'z', hit: 'kbd:' + (s.shift ? 'Z' : 'z') },
        { label: s.shift ? 'X' : 'x', hit: 'kbd:' + (s.shift ? 'X' : 'x') },
        { label: s.shift ? 'C' : 'c', hit: 'kbd:' + (s.shift ? 'C' : 'c') },
        { label: s.shift ? 'V' : 'v', hit: 'kbd:' + (s.shift ? 'V' : 'v') },
        { label: s.shift ? 'B' : 'b', hit: 'kbd:' + (s.shift ? 'B' : 'b') },
        { label: s.shift ? 'N' : 'n', hit: 'kbd:' + (s.shift ? 'N' : 'n') },
        { label: s.shift ? 'M' : 'm', hit: 'kbd:' + (s.shift ? 'M' : 'm') },
        { label: 'BS', hit: 'kbd:backspace', weight: 1.4 }
      ])
      drawWeightedRow([
        { label: '123', hit: 'kbd:symbols', weight: 1.3 },
        { label: 'tab', hit: 'kbd:tab', weight: 1.1 },
        { label: '<', hit: 'kbd:left' },
        { label: '^', hit: 'kbd:up' },
        { label: 'v', hit: 'kbd:down' },
        { label: '>', hit: 'kbd:right' },
        { label: 'pg+', hit: 'kbd:pagedown', weight: 1.1 },
        { label: 'pg-', hit: 'kbd:pageup', weight: 1.1 }
      ])
    }

    drawWeightedRow([
      { label: 'esc', hit: 'kbd:escape', weight: 1.5 },
      { label: 'space', hit: 'kbd:space', weight: 4.6 },
      { label: 'enter', hit: 'kbd:enter', weight: 1.8 }
    ])

    var hit = env.input.hit
    if (hit === 'kbd:shift') {
      s.shift = !s.shift
    } else if (hit === 'kbd:symbols') {
      s.symbols = true
      s.shift = false
    } else if (hit === 'kbd:abc') {
      s.symbols = false
      s.shift = false
    } else if (s.shift && isTextKey(hit)) {
      s.shift = false
    }
  },

  destroy(env) {}
}
