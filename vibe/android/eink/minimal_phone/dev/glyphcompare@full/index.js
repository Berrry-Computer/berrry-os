// Large side-by-side of the line-glyphs to judge weight + symmetry.
var NAMES = ['close', 'plus', 'minus', 'back', 'chevron_right', 'up', 'down', 'search'];
module.exports = {
  name: 'dev.glyphcompare',
  render: function(ctx, env) {
    var W = env.w, H = env.h;
    ctx.clear('#FFFFFF');
    var bs = 160, x = 20, y = 20, perRow = 3;
    for (var i = 0; i < NAMES.length; i++) {
      var col = i % perRow, row = Math.floor(i / perRow);
      var bx = 20 + col * (bs + 12), by = 20 + row * (bs + 30);
      ctx.setColor('#000000');
      ctx.setLineWidth(2);
      ctx.strokeRect(bx, by, bs, bs);
      drawIcon(ctx, NAMES[i], bx, by, bs, bs);
      ctx.setColor('#000000');
      ctx.setFont(12);
      ctx.fillText(NAMES[i], bx + 4, by + bs + 4);
    }
  }
};
