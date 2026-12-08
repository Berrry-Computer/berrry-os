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
//   params {mode: 'math'}: Math.hypot/min/max on edge cases, logged as
//   `rasterbench: math <name> <hex bits>` to diff hosts' libm, then timings.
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
  // canvas 2D subset: paths, strokes, images, a scale transform.
  var img = { width: 13, height: 9, data: new Uint8Array(13 * 9 * 4), format: 'rgba' };
  for (var p = 0; p < 13 * 9; p++) {
    img.data[p * 4] = (p * 37) & 255; img.data[p * 4 + 1] = (p * 91) & 255;
    img.data[p * 4 + 2] = (p * 13) & 255; img.data[p * 4 + 3] = 128 + (p & 127);
  }
  for (var q = 0; q < 6; q++) {
    ctx.save();
    ctx.setAntialias(!!(q & 1));
    if (q & 2) { ctx.translate(rnd(40) + 0.5, rnd(40) + 0.25); ctx.scale(1 + rnd(10) / 7, 1 + rnd(10) / 9); }
    if (q & 4) ctx.setAlpha(0.6);
    color(ctx); ctx.beginPath(); ctx.arc(rnd(w), rnd(h), 10 + rnd(60), 0, 1 + rnd(6), false); ctx.closePath(); ctx.fill();
    color(ctx); ctx.beginPath(); ctx.ellipse(rnd(w), rnd(h), 10 + rnd(50), 5 + rnd(30), rnd(3), 0, 6.283, false); ctx.fill('evenodd');
    color(ctx); ctx.setLineWidth(1 + rnd(6)); ctx.beginPath(); ctx.moveTo(rnd(w), rnd(h));
    ctx.bezierCurveTo(rnd(w), rnd(h), rnd(w), rnd(h), rnd(w), rnd(h)); ctx.quadraticCurveTo(rnd(w), rnd(h), rnd(w), rnd(h)); ctx.stroke();
    color(ctx); ctx.setLineDash([4 + rnd(8), 3 + rnd(5)]); ctx.strokePolyline([rnd(w), rnd(h), rnd(w), rnd(h), rnd(w), rnd(h)], q & 1); ctx.setLineDash([]);
    color(ctx); ctx.beginPath(); ctx.roundRect(rnd(w), rnd(h), 20 + rnd(90), 20 + rnd(90), rnd(25)); ctx.fill();
    ctx.setImageSmoothing(!(q & 1));
    ctx.drawImage(img, rnd(w), rnd(h), 20 + rnd(150), 20 + rnd(150));
    ctx.drawImage(img, 2, 1, 9, 7, rnd(w), rnd(h), 30 + rnd(100), 30 + rnd(100));
    color(ctx); ctx.fillRect(rnd(w) + 0.5, rnd(h) + 0.3, 10 + rnd(60) + 0.4, 10 + rnd(60));
    color(ctx); ctx.fillCircle(rnd(w) + 0.5, rnd(h), 5 + rnd(30));
    color(ctx); ctx.setFont(14 + rnd(10)); ctx.fillTextRotated('rotated ' + q, rnd(w), rnd(h), rnd(628) / 100);
    ctx.restore();
  }
}

function bits(x) {
  var b = new DataView(new ArrayBuffer(8));
  b.setFloat64(0, x);
  return ('00000000' + b.getUint32(0).toString(16)).slice(-8) + ('00000000' + b.getUint32(4).toString(16)).slice(-8);
}

function math(env) {
  var v = [0, -0, 1, -1, 3, 4, 0.1, 0.7, 1e-300, 5e-324, 1e300, 1.7976931348623157e308,
           Infinity, -Infinity, NaN, 123456.789, -2.5, 1 / 3, Math.PI, 2.2250738585072014e-308];
  for (var i = 0; i < v.length; i++) {
    for (var j = 0; j < v.length; j++) {
      env.log('rasterbench: math h ' + i + ' ' + j + ' ' + bits(Math.hypot(v[i], v[j])));
      env.log('rasterbench: math min ' + i + ' ' + j + ' ' + bits(Math.min(v[i], v[j])));
      env.log('rasterbench: math max ' + i + ' ' + j + ' ' + bits(Math.max(v[i], v[j])));
    }
  }
  seed = 3;
  for (var k = 0; k < 2000; k++) {
    var a = (rnd(2000000) - 1000000) / (1 + rnd(997)), b = (rnd(2000000) - 1000000) / (1 + rnd(991));
    env.log('rasterbench: math r ' + k + ' ' + bits(Math.hypot(a, b)) + ' ' + bits(Math.hypot(a, b, a / 3)));
  }
  var t = Date.now(), acc = 0, n = 0;
  while (Date.now() - t < 250) { for (var q = 0; q < 100; q++) acc += Math.hypot(q + 0.5, 7.25); n += 100; }
  env.log('rasterbench: hypot ' + ((Date.now() - t) * 1000 / n).toFixed(2) + ' us');
  t = Date.now(); n = 0;
  while (Date.now() - t < 250) { for (var q2 = 0; q2 < 100; q2++) acc += Math.min(q2 + 0.5, 7.25) + Math.max(q2 * 0.5, 3.5); n += 100; }
  env.log('rasterbench: minmax ' + ((Date.now() - t) * 1000 / n).toFixed(2) + ' us');
  env.log('rasterbench: done ' + (acc > 0));
}

module.exports = {
  render: function (ctx, env) {
    var mode = (env.params && env.params.mode) || 'bench';
    if (mode === 'scene') { scene(ctx, env); return; }
    ctx.clear('#ffffff');
    if (env.scratch('ran')) return;
    env.scratch('ran', 1);
    if (mode === 'math') math(env); else bench(ctx, env);
  }
};
