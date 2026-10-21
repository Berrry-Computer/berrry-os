module.exports = {
  name: 'app.kindle.unsupported',
  params: {},

  init(env) {
    initState(env, {})
  },

  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      return handleBack(env)
    })
  },

  render(ctx, env) {
    var W = env.w
    var H = env.h
    var p = env.params || {}
    var spec = p.spec || 'app'
    var reason = p.reason || 'missing runtime support on this device'

    ctx.clear('#FFFFFF')
    ctx.setColor('#000000')

    var y = drawHeader(ctx, env, isKindle(env) ? 'Kindle port' : 'Unavailable')

    // Round 4: the heading is bold body, not the legacy section size.
    ctx.setFont(FONT.body, 'bold')
    ctx.fillText('Not available here yet', PAD, y)
    y += FONT.body + GAP * 2

    ctx.setFont(FONT.body)
    var lines = wrapText(ctx, spec, W - PAD * 2)
    for (var i = 0; i < lines.length && y < H - PAD; i++) {
      ctx.fillText(lines[i], PAD, y)
      y += FONT.body + GAP
    }

    y += GAP
    ctx.setFont(FONT.small)
    var reasonLines = wrapText(ctx, reason, W - PAD * 2)
    for (var j = 0; j < reasonLines.length && y < H - PAD; j++) {
      ctx.fillText(reasonLines[j], PAD, y)
      y += FONT.small + GAP
    }
  },

  destroy(env) {}
}
