// Regression check for env.renderIcon placement (engine/widgets.c): the same
// icon drawn top-level, under ctx.translate, and inside an embedded child
// (draw offset != 0) must give identical pixels. Logs and draws PASS/FAIL.
//   vibe-testbed 'app.icontest@full()' --out out.png   (stdout: icontest: ...)
var ICON = 'app.clock@full()', S = 60;

function same(a, b) {
  if (!a || !b || a.data.length !== b.data.length) return false;
  for (var i = 0; i < a.data.length; i++) if (a.data[i] !== b.data[i]) return false;
  return true;
}

module.exports = { render: function (ctx, env) {
  ctx.clear('#FFFFFF');
  env.renderIcon(ICON, { x: 10, y: 10, w: S, h: S });               // A: top-level
  ctx.save(); ctx.translate(100, 0);
  env.renderIcon(ICON, { x: 10, y: 10, w: S, h: S });               // B: at 110,10
  ctx.restore();
  env.render('app.iconkid@full()', { x: 200, y: 0, w: 100, h: 100 }); // C: at 210,10
  var a = ctx.getImageData(10, 10, S, S);
  var b = ctx.getImageData(110, 10, S, S);
  var c = ctx.getImageData(210, 10, S, S);
  var blank = true;
  for (var i = 0; i < a.data.length; i += 4) if (a.data[i] < 128) { blank = false; break; }
  var res = blank ? 'FAIL (icon drew nothing)'
    : 'translate ' + (same(a, b) ? 'PASS' : 'FAIL') + ', child ' + (same(a, c) ? 'PASS' : 'FAIL');
  ctx.setColor('#000000'); ctx.setFont(FONT.body);
  ctx.fillText('icontest: ' + res, PAD, 120);
  env.log('icontest: ' + res);
  if (typeof console !== 'undefined') console.log('icontest: ' + res);
} };
