module.exports = {
  name: 'input.keyboard',
  params: {},

  init(env) {
    initState(env, { shift: false })
  },

  render(ctx, env) {
    var s = env.state
    var W = env.w
    var H = env.h
    var gap = Math.max(4, Math.floor(GAP * 0.75))
    var rows = [
      'qwertyuiop'.split(''),
      'asdfghjkl'.split(''),
      'zxcvbnm'.split('')
    ]

    ctx.setColor('#FFFFFF')
    ctx.fillRect(0, 0, W, H)
    ctx.setColor('#000000')
    ctx.setFont(FONT.small)

    var rowH = Math.max(38, Math.floor((H - gap * 5) / 4))
    var y = gap

    function drawRow(chars, insetKeys) {
      var count = chars.length + (insetKeys || 0)
      var keyW = Math.floor((W - gap * (count + 1)) / count)
      var x = gap + Math.floor((keyW + gap) * ((insetKeys || 0) / 2))
      for (var i = 0; i < chars.length; i++) {
        var ch = chars[i]
        var out = s.shift ? ch.toUpperCase() : ch
        drawButton(ctx, env, out, x, y, keyW, rowH, 'kbd:' + out, { compact: true })
        x += keyW + gap
      }
      y += rowH + gap
    }

    drawRow(rows[0], 0)
    drawRow(rows[1], 1)

    var edgeW = Math.floor((W - gap * 10) / 9)
    var keyW = edgeW
    var x = gap
    drawButton(ctx, env, s.shift ? 'SHIFT' : 'shift', x, y, edgeW + gap, rowH, 'kbd:shift', { compact: true, filled: s.shift })
    x += edgeW + gap * 2
    for (var i = 0; i < rows[2].length; i++) {
      var ch = rows[2][i]
      var out = s.shift ? ch.toUpperCase() : ch
      drawButton(ctx, env, out, x, y, keyW, rowH, 'kbd:' + out, { compact: true })
      x += keyW + gap
    }
    drawButton(ctx, env, '<', x, y, edgeW + gap, rowH, 'kbd:backspace', { compact: true })
    y += rowH + gap

    var enterW = Math.max(edgeW * 2, Math.floor(W * 0.18))
    drawButton(ctx, env, 'space', gap, y, W - enterW - gap * 3, rowH, 'kbd:space', { compact: true })
    drawButton(ctx, env, 'enter', W - enterW - gap, y, enterW, rowH, 'kbd:enter', { compact: true })

    if (env.input.hit === 'kbd:shift') {
      s.shift = !s.shift
    } else if (env.input.hit && env.input.hit.indexOf('kbd:') === 0 && s.shift) {
      s.shift = false
    }
  },

  destroy(env) {}
}
