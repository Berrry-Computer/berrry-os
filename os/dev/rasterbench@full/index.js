// rasterbench -- the raster's per-primitive cost, and a fixed scene to prove
// a raster change is pixel-identical.
//
//   params {mode: 'bench'} (default): each case draws its primitive in a loop
//   for ~250 ms and logs `rasterbench: <case> <us per call>`, then
//   `rasterbench: total <ms>` and `rasterbench: done`.
//   params {mode: 'scene'}: one deterministic frame of every primitive, with
//   and without antialias, alpha and clip, partly off screen. Render it before
//   and after a change and compare the PNGs byte for byte (params.seed
//   picks another scene).
//
//   hosts/kindle/artifacts/berrry-js-runner-host ... dev/rasterbench@full/index.js
//   tools/baremetal/mk-image.sh --boot 'app.rasterbench@full()'

var seed = 1;
function rnd(n) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; }
function color(ctx) {
  ctx.setColor('#' + (0x1000000 + rnd(0xffffff)).toString(16).slice(1));
}

var CASES = [
  ['fillRect 40x40', function (ctx, w, h) { ctx.fillRect(rnd(w), rnd(h), 40, 40); }],
  ['fillRect 40x40 a.5', function (ctx, w, h) { ctx.setAlpha(0.5); ctx.fillRect(rnd(w), rnd(h), 40, 40); ctx.setAlpha(1); }],
  ['fillCircle r20', function (ctx, w, h) { ctx.fillCircle(rnd(w), rnd(h), 20); }],
  ['fillCircle r20 a.5', function (ctx, w, h) { ctx.setAlpha(0.5); ctx.fillCircle(rnd(w), rnd(h), 20); ctx.setAlpha(1); }],
  ['fillCircle r20 aa', function (ctx, w, h) { ctx.setAntialias(true); ctx.fillCircle(rnd(w), rnd(h), 20); ctx.setAntialias(false); }],
  ['drawCircle r20 lw3', function (ctx, w, h) { ctx.setLineWidth(3); ctx.drawCircle(rnd(w), rnd(h), 20); ctx.setLineWidth(1); }],
  ['drawCircle r20 aa', function (ctx, w, h) { ctx.setAntialias(true); ctx.drawCircle(rnd(w), rnd(h), 20); ctx.setAntialias(false); }],
  ['drawLine 1px 100', function (ctx, w, h) { var x = rnd(w), y = rnd(h); ctx.drawLine(x, y, x + 80, y + 60); }],
  ['drawLine 3px 100', function (ctx, w, h) { ctx.setLineWidth(3); var x = rnd(w), y = rnd(h); ctx.drawLine(x, y, x + 80, y + 60); ctx.setLineWidth(1); }],
  ['fillPolygon tri 40', function (ctx, w, h) { var x = rnd(w), y = rnd(h); ctx.fillPolygon([x, y, x + 40, y + 10, x + 15, y + 40]); }],
  ['fillPolygon tri aa', function (ctx, w, h) { ctx.setAntialias(true); var x = rnd(w), y = rnd(h); ctx.fillPolygon([x, y, x + 40, y + 10, x + 15, y + 40]); ctx.setAntialias(false); }],
  ['fillText 18px', function (ctx, w, h) { ctx.setFont(18); ctx.fillText('Berrry raster', rnd(w), rnd(h)); }],
  ['clear', function (ctx) { ctx.clear('#ffffff'); }]
];

function bench(ctx, env) {
  var w = env.w, h = env.h, t0 = Date.now();
  for (var c = 0; c < CASES.length; c++) {
    var f = CASES[c][1], n = 0, start = Date.now(), el = 0;
    seed = 1;
    while (el < 250) {
      for (var k = 0; k < 50; k++) { color(ctx); f(ctx, w, h); }
      n += 50;
      el = Date.now() - start;
    }
    env.log('rasterbench: ' + CASES[c][0] + ' ' + (el * 1000 / n).toFixed(2) + ' us');
  }
  env.log('rasterbench: total ' + (Date.now() - t0) + ' ms');
  env.log('rasterbench: done');
}

function scene(ctx, env) {
  var w = env.w, h = env.h;
  seed = (env.params && env.params.seed) || 7;
  ctx.clear('#ffffff');
  for (var pass = 0; pass < 8; pass++) {
    var aa = pass & 1, alpha = pass & 2, clip = pass & 4;
    ctx.setAntialias(!!aa);
    ctx.setAlpha(alpha ? 0.37 + rnd(50) / 100 : 1);
    if (clip) ctx.clip(rnd(w / 3), rnd(h / 3), w / 2, h / 2); else ctx.unclip();
    for (var i = 0; i < 12; i++) {
      // -60 .. w+60: some shapes straddle the screen edges.
      var x = rnd(w + 120) - 60, y = rnd(h + 120) - 60, r = 1 + rnd(40);
      color(ctx); ctx.fillCircle(x, y, r);
      color(ctx); ctx.setLineWidth(1 + rnd(5)); ctx.drawCircle(rnd(w + 120) - 60, rnd(h + 120) - 60, 1 + rnd(40));
      color(ctx); ctx.fillRect(rnd(w + 120) - 60, rnd(h + 120) - 60, rnd(90), rnd(90));
      color(ctx); ctx.setLineWidth(1 + rnd(4));
      ctx.drawLine(rnd(w + 120) - 60, rnd(h + 120) - 60, rnd(w + 120) - 60, rnd(h + 120) - 60);
      ctx.setLineWidth(1);
      color(ctx); ctx.drawLine(rnd(w + 120) - 60, rnd(h + 120) - 60, rnd(w + 120) - 60, rnd(h + 120) - 60);
      color(ctx);
      ctx.fillPolygon([rnd(w), rnd(h), rnd(w), rnd(h), rnd(w), rnd(h), rnd(w), rnd(h)]);
      color(ctx); ctx.fillRoundRect(rnd(w), rnd(h), 10 + rnd(80), 10 + rnd(80), rnd(20));
      color(ctx); ctx.strokeRect(rnd(w), rnd(h), 10 + rnd(80), 10 + rnd(80));
      color(ctx); ctx.setFont(12 + rnd(20)); ctx.fillText('Raster ' + i, rnd(w), rnd(h));
    }
  }
  ctx.unclip(); ctx.setAlpha(1); ctx.setAntialias(false);
}

module.exports = {
  render: function (ctx, env) {
    var mode = (env.params && env.params.mode) || 'bench';
    if (mode === 'scene') { scene(ctx, env); return; }
    ctx.clear('#ffffff');
    if (env.scratch('ran')) return;
    env.scratch('ran', 1);
    bench(ctx, env);
  }
};
