// Icon preview — renders an app icon at the sizes it actually appears on the
// home screen, so you can judge legibility before shipping a redesign.
// Repoint SPEC to any app whose dir has an icon.js. The native renderIcon
// loads and caches `apps/.../icon.js` for the given spec.
var SPEC = 'app.calendar@full()';

// (label, size) pairs: large proof + the real home tile / compact sizes.
var SIZES = [
  ['large', 220],
  ['tile', 110],
  ['small', 72],
  ['mini', 48]
];

module.exports = {
  render: function(ctx, env) {
    ctx.clear('#ffffff');
    var y = drawHeader(ctx, env, 'Icon Preview');

    ctx.setColor('#000000');
    ctx.setFont(FONT.small);
    ctx.fillText(SPEC, PAD, y + 6);
    y += FONT.small + GAP * 2;

    // Large proof, centered.
    var big = SIZES[0][1];
    env.renderIcon(SPEC, { x: (env.w - big) / 2, y: y, w: big, h: big });
    y += big + GAP * 3;

    // Row of the smaller real sizes with labels underneath.
    var x = PAD;
    for (var i = 1; i < SIZES.length; i++) {
      var label = SIZES[i][0], sz = SIZES[i][1];
      var cellW = (env.w - PAD * 2) / (SIZES.length - 1);
      var ix = x + (cellW - sz) / 2;
      env.renderIcon(SPEC, { x: ix, y: y, w: sz, h: sz });
      ctx.setColor('#000000');
      ctx.setFont(FONT.small);
      var lt = label + '  ' + sz + 'px';
      var tm = ctx.measureText(lt);
      ctx.fillText(lt, x + (cellW - tm.width) / 2, y + sz + GAP);
      x += cellW;
    }
  }
};
