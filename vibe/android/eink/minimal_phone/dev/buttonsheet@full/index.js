// Renders every named drawIcon glyph in outlined buttons so stroke-vs-fill
// visual weight and left/right symmetry can be compared.
//   - full screen: two size groups (64px + 40px)
//   - embedded (inline terminal widget): one compact responsive grid; supports
//     _rows=auto by publishing its natural height during the measure pass.
var NAMES = ['back','chevron_left','chevron_right','up','down','close','delete',
  'plus','minus','play','stop','pause','prev','next','skip_prev','skip_next',
  'search','menu'];

function grid(ctx, env, W, bs, gap, top, draw) {
  var m = 12;
  var cols = Math.max(1, Math.floor((W - 2 * m + gap) / (bs + gap)));
  var rows = Math.ceil(NAMES.length / cols);
  var rowH = bs + 16;            // glyph + label
  if (!draw) return top + rows * rowH + 4;
  for (var i = 0; i < NAMES.length; i++) {
    var col = i % cols, row = Math.floor(i / cols);
    var x = m + col * (bs + gap), y = top + row * rowH;
    ctx.setColor('#000000');
    drawIconButton(ctx, env, NAMES[i], x, y, bs, bs, null);
    ctx.setColor('#000000');
    ctx.setFont(9);
    var lbl = NAMES[i], mt = ctx.measureText(lbl);
    ctx.fillText(lbl, x + Math.floor((bs - mt.width) / 2), y + bs + 1);
  }
  return top + rows * rowH + 4;
}

module.exports = {
  name: 'dev.buttonsheet',
  render: function(ctx, env) {
    var W = env.w;
    var embedded = !!env.embedded || W < 560;

    if (embedded) {
      var bs = 44, gap = 14, top = 10;
      var measuring = env.cacheShared('_inlineMeasuring');
      if (measuring) { env.cacheShared(measuring, grid(ctx, env, W, bs, gap, top, false)); return; }
      ctx.clear('#FFFFFF');
      grid(ctx, env, W, bs, gap, top, true);
      return;
    }

    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var sizes = [64, 40], y = 16;
    for (var si = 0; si < sizes.length; si++) {
      var s = sizes[si];
      ctx.setColor('#000000'); ctx.setFont(12);
      ctx.fillText(s + 'px buttons', 16, y); y += 18;
      y = grid(ctx, env, W, s, 20, y, true) + 18;
    }
  }
};
