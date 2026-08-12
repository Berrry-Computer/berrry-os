// Renders two collide_child instances. Different params = different instances,
// so they are distinct owners even though their zone ids are identical.
module.exports = {
  name: 'app.collide_host',
  init(env) { initState(env, {}) },
  render(ctx, env) {
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'collision probe');
    var half = Math.floor(env.h - y) / 2;
    env.render('app.collide_child@full()', { x: 0, y: y, w: env.w, h: half, embedded: true, params: { tag: 'A' } });
    env.render('app.collide_child@full()', { x: 0, y: y + half, w: env.w, h: half, embedded: true, params: { tag: 'B' } });
  },
  destroy(env) {}
}
