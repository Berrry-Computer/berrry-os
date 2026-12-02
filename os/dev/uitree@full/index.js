// Fixture for the retained tree: layout() only (no render), a text card,
// a canvas card and two child widgets placed by the tree (ui.widget).
module.exports = {
  layout(env) {
    var ui = env.ui;
    return ui.vstack({ pad: PAD, gap: GAP }, [
      ui.text('ui.widget fixture', { key: 'title', h: 48, fill: '#FFFFFF', fontSize: FONT.title }),
      ui.canvas({ key: 'band', h: 40, deps: [env.w], draw: function (ctx, env, item) {
        ctx.setColor('#000000'); ctx.fillRect(0, item.h / 2 - 2, item.w, 4);
      } }),
      ui.hstack({ key: 'kids', gap: GAP }, [
        ui.widget('display.clock@small(format~str)', { key: 'clock', params: { format: 'HH:mm' } }),
        ui.widget('view.counter@small', { key: 'counter' })
      ])
    ]);
  }
};
