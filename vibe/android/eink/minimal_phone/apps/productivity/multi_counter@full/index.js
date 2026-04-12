// Demo: params-as-identity multi-instance widgets.
// Renders 4 independent counters -- each has different params,
// so each gets its own WidgetData and persisted state.
module.exports = {
  init(env) {},

  render(ctx, env) {
    var W = env.w, H = env.h
    if (handleBack(env)) return

    ctx.clear('#ffffff')
    var y = drawHeader(ctx, env, 'Multi Counter')

    var cols = 2
    var cellW = Math.floor((W - PAD * 2 - GAP) / cols)
    var cellH = Math.floor((H - y - PAD - GAP) / 2)
    var labels = ['Alpha', 'Beta', 'Gamma', 'Delta']

    for (var i = 0; i < labels.length; i++) {
      var col = i % cols
      var row = Math.floor(i / cols)
      var cx = PAD + col * (cellW + GAP)
      var cy = y + row * (cellH + GAP)
      env.render('view.counter@small()', {
        x: cx, y: cy, w: cellW, h: cellH,
        params: { label: labels[i] }
      })
    }
  }
}
