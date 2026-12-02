// Two children register the same button id, then exchange positions on every
// repaint. A gesture that starts on A must remain A's until it ends. If B has
// moved under the DOWN coordinate by UP, A receives cancel and neither fires.
module.exports = {
  name: 'app.owner_lock',

  init(env) {
    initState(env, { renders: 0 })
    env.timer(2000)
  },

  render(ctx, env) {
    var s = env.state
    s.renders = (s.renders || 0) + 1

    ctx.clear('#FFFFFF')
    ctx.setColor('#000000')
    var y = drawHeader(ctx, env, 'owner lock probe')
    var half = Math.floor((env.h - y) / 2)
    var swap = s.renders % 2 === 0
    var top = swap ? 'B' : 'A'
    var bottom = swap ? 'A' : 'B'

    env.render('app.collide_child@full()', {
      x: 0, y: y, w: env.w, h: half, embedded: true, params: { tag: top }
    })
    env.render('app.collide_child@full()', {
      x: 0, y: y + half, w: env.w, h: half, embedded: true, params: { tag: bottom }
    })
  },

  destroy(env) {}
}
