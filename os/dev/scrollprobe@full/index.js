// Probe for the handled-vs-repaint split. A 3-item list in a viewport that
// shows all 3, so a swipe is always RECOGNISED (handled) and can never MOVE
// anything (no repaint). Before the split those two answers shared one bool and
// the swipe reported false -- which under bubbling reads as "not mine", and the
// parent handles the same swipe a second time.
var ITEMS = ['alpha', 'beta', 'gamma'];

module.exports = {
  name: 'app.scrollprobe',
  init(env) { initState(env, { scroll: 0 }) },
  onInput(events, env) {
    return eachInputEvent(env, events, function (env) {
      return scrollListInput(env, { stateKey: 'scroll', count: ITEMS.length, visibleCount: ITEMS.length });
    });
  },
  render(ctx, env) {
    ctx.clear('#FFFFFF'); ctx.setColor('#000000');
    var y = drawHeader(ctx, env, 'scroll probe');
    scrollList(ctx, env, {
      items: ITEMS, y: y, h: env.h - y, rowH: 80, stateKey: 'scroll', managed: true,
      renderItem: function (i, x, iy, w) { ctx.setFont(FONT.body); ctx.fillText(ITEMS[i], x + PAD, iy + 20); }
    });
  },
  destroy(env) {}
}
