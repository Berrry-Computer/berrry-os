// Fixture for tools/kindle/layer-test.sh: a retained child hung under its
// host's layer (env.render {retained, parent}). The host has a clipped
// viewport group (y 100..500, fixed) and a body group inside it moved by
// state.off -- a clip is in its own layer's space, so a scroll clips with the
// still outer group and moves the inner one. The child (this same file,
// params.child) is one dark card with a hit, at host-local (50, 150). It must
// follow body's matrix, be cut by view's clip, and get its own taps.
function body(env) {
  var off = env.state.off || 0, t = { duration: 0 };
  return [
    ui.group({ key: 'view', x: 0, y: 100, w: env.w, h: 400, transition: t,
               clip: { x: 0, y: 0, w: env.w, h: 400 } }, []),
    ui.group({ key: 'body', parent: 'root/0/view', x: 0, y: 0, w: env.w, h: 400, transition: t,
               matrix: [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,off,0,1] }, [])
  ];
}

module.exports = {
  layout: function (env) {
    if (env.params && env.params.child) {
      return ui.canvas({ key: 'kid', x: 0, y: 0, w: 200, h: 100, hit: 'lp_kid',
                         transition: { duration: 0 }, enter: { opacity: 1, scale: 1 },
                         deps: [1], draw: function (ctx) { ctx.clear('#000000'); } });
    }
    var shared = env.cacheShared('lp_hit');
    if (shared && shared !== env.state.lastHit) env.state.lastHit = shared;
    return ui.zstack({}, [
      body(env),
      ui.widget(env.spec, { x: 50, y: 150, w: 200, h: 100, params: { child: 1 },
                            retained: true, parent: 'body' })
    ]);
  },
  onInput: function (events, env) {
    if (!(env.params && env.params.child)) return false;
    for (var i = 0; i < events.length; i++)
      if (events[i].hit === 'lp_kid') { env.cacheShared('lp_hit', 'lp_kid'); return true; }
    return false;
  },
  render: function () {}
};
