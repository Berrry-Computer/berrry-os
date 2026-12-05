// Fixture for hosts/ios/Tests/PageSwipeStallTests.swift: a pageList whose
// onInput spins 2500 ms per batch, so the host's touch queue and the engine's
// native band swipe are tested against a JS thread that is badly behind. The
// zone stall_page_<n> tells a UI test which page is showing.
module.exports = {
  init: function (env) { initState(env, { page: 0 }); },
  onInput: function (events, env) {
    var end = Date.now() + 2500; while (Date.now() < end) {}
    return pageListInput(env, { stateKey: 'page' });
  },
  render: function (ctx, env) {
    ctx.clear(THEME.bg);
    var y = drawHeader(ctx, env, 'Input stall');
    var items = []; for (var i = 0; i < 60; i++) items.push(i);
    pageList(ctx, env, {
      items: items, y: y, h: env.h - y - 120, rowH: Math.round((env.h - y - 120) / 10),
      stateKey: 'page', managed: true,
      renderItem: function (i, x, ry) {
        ctx.setColor(THEME.ink); ctx.setFont(FONT.title);
        ctx.fillText('Page ' + (Math.floor(i / 10) + 1) + '  row ' + i, x + PAD, ry + 8);
      },
    });
    env.hitZone(0, env.h - 2, 2, 2, 'stall_page_' + (env.state.page | 0));
  },
};
