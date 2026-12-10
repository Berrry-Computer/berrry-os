// Throwaway: onInput spins 2500 ms per batch; render is quick. The pager band
// lets the engine start the slide before JS reaches the drag.
module.exports = {
  init: function (env) { initState(env, { page: 0 }); },
  onInput: function (events, env) {
    var end = Date.now() + 2500; while (Date.now() < end) {}
    return pageListInput(env, { stateKey: 'page' });
  },
  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    var y = drawHeader(ctx, env, 'Input stall');
    var items = []; for (var i = 0; i < 60; i++) items.push(i);
    pageList(ctx, env, {
      items: items, y: y, h: env.h - y - 120, rowH: Math.round((env.h - y - 120) / 10),
      stateKey: 'page', managed: true,
      renderItem: function (i, x, ry) {
        ctx.setColor('#000000'); ctx.setFont(FONT.title);
        ctx.fillText('Page ' + (Math.floor(i / 10) + 1) + '  row ' + i, x + PAD, ry + 8);
      },
    });
  },
};
