// Renders every named drawIcon glyph at button sizes, in outlined buttons,
// so stroke-vs-fill visual weight can be compared.
var NAMES = ['back','chevron_right','close','delete','plus','minus','up','down',
  'play','stop','pause','prev','next','skip_prev','skip_next','search','menu'];

module.exports = {
  name: 'dev.buttonsheet',
  render: function(ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    ctx.setColor('#000000');
    var sizes = [64, 40];
    var y = 16;
    for (var si = 0; si < sizes.length; si++) {
      var bs = sizes[si];
      ctx.setFont(12);
      ctx.fillText(bs + 'px buttons', 16, y);
      y += 18;
      var x = 16, cols = 0;
      for (var i = 0; i < NAMES.length; i++) {
        if (x + bs > W - 16) { x = 16; y += bs + 26; }
        ctx.setColor('#000000');
        drawIconButton(ctx, env, NAMES[i], x, y, bs, bs, null);
        ctx.setColor('#000000');
        ctx.setFont(9);
        var m = ctx.measureText(NAMES[i]);
        ctx.fillText(NAMES[i], x + Math.floor((bs - m.width) / 2), y + bs + 2);
        x += bs + 20;
      }
      y += bs + 40;
    }
  }
};
