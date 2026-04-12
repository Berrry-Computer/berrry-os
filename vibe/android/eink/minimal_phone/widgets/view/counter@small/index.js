// Reusable counter widget -- each (spec, params) combo gets independent state.
// Params: {label} -- the counter's display name (also serves as identity).
module.exports = {
  init(env) {
    initState(env, { count: 0 })
  },

  render(ctx, env) {
    var s = env.state
    var W = env.w, H = env.h
    var label = (env.params && env.params.label) || 'Counter'

    ctx.clear('#ffffff')
    ctx.setColor('#000000')

    // Label
    ctx.setFont(FONT.body)
    centerText(ctx, label, PAD, W)

    // Count
    ctx.setFont(32)
    centerText(ctx, '' + s.count, H / 2 - 20, W)

    // Buttons -- drawButton returns true on tap, no ID needed
    var btnW = (W - PAD * 2 - GAP) / 2
    var btnY = H - 50 - PAD
    if (drawButton(ctx, env, '-', PAD, btnY, btnW, 50)) s.count--
    if (drawButton(ctx, env, '+', PAD + btnW + GAP, btnY, btnW, 50)) s.count++
  }
}
