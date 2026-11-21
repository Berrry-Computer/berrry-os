// dev fixture for ui.pager / ui.header / ui.pagerIndicator / uiPaintTree.
// state.mode 'tree' (layers) or 'paint' (uiPaintTree into ctx); state.pages
// sets the page count (>6 shows "N / M"). Each page has a button that counts
// taps (a captured zone -> layer hit); the header has a 'Reset' action.
var COUNT = 5;

function tree(env) {
  var s = env.state, n = s.pages || COUNT;
  var top = uiHeaderHeight(env), ih = uiPagerHeight(env);
  var bandH = env.h - top - ih - uiFooterBottomPad(env);
  return env.ui.zstack({ key: 'fx' }, [
    env.ui.header(env, 'Pager ' + ((s.page || 0) + 1), { actions: [{ id: 'reset', label: 'Reset' }] }),
    env.ui.pager(env, { key: 'pg', count: n, x: 0, y: top, w: env.w, h: bandH, indicator: true },
      function (i) {
        var taps = (s.taps && s.taps[i]) || 0;
        return env.ui.canvas({
          key: 'page', x: 0, y: top, w: env.w, h: bandH, origin: 'widget', zones: true,
          deps: [i, taps, env.w, bandH],
          draw: function (c) {
            c.setColor('#FFFFFF'); c.fillRect(0, top, env.w, bandH);
            c.setColor('#000000'); c.setFont(FONT.title, 'bold');
            centerText(c, 'Page ' + (i + 1), top + PAD * 2, env.w);
            c.setFont(FONT.body);
            centerText(c, 'taps: ' + taps, top + PAD * 2 + FONT.title + GAP * 2, env.w);
            drawButton(c, env, 'Tap me', PAD * 3, top + Math.floor(bandH / 2), env.w - PAD * 6, 72, 'tap_' + i);
          }
        });
      })
  ]);
}

module.exports = {
  init(env) { initState(env, { page: 0, mode: 'tree', taps: {} }); },
  layout(env) { return env.state.mode === 'paint' ? null : tree(env); },
  onInput(events, env) {
    var s = env.state;
    return eachInputEvent(env, events, function (env) {
      var hit = env.input.hit;
      if (hit === 'reset') { s.taps = {}; s.page = 0; return true; }
      if (hit && hit.indexOf('tap_') === 0) {
        var i = +hit.slice(4); s.taps = Object.assign({}, s.taps); s.taps[i] = (s.taps[i] || 0) + 1;
        return true;
      }
      var pg = uiPagerInput(env, 'pg');
      if (pg && (pg.handled || pg.changed)) return { handled: pg.handled, repaint: pg.repaint };
      return false;
    });
  },
  render(ctx, env) {
    ctx.clear('#FFFFFF');
    if (env.state.mode === 'paint') uiPaintTree(ctx, env, tree(env));
  }
};
