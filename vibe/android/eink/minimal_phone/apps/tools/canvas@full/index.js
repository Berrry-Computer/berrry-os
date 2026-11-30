// Canvas demo: one page per group of the ctx drawing API, so every call has a
// place where it can be seen working (and a regression shows up as a picture).
//
//   Shapes     fillRect, strokeRect, fillRoundRect, circles, fillPolygon, alpha, antialias
//   Strokes    setLineCap / setLineJoin / setMiterLimit, setLineDash, strokePolyline
//   Paths      moveTo/lineTo, quadratic + bezier curves, arc, ellipse, roundRect,
//              fill('nonzero') vs fill('evenodd'), stroke()
//   Transform  translate / scale / save / restore, hit zones through the transform
//   Text       setTextAlign, setTextBaseline, fillText maxWidth, fillTextRotated, measureText
//   Images     drawImage (3/5/9 args), setImageSmoothing, getImageData / putImageData
//   Color      setColor swatches, alpha over color, ramps, text on color, rgb/rgba images
//              (shown on e-ink too: there it shows what the panel does with color)
//
// Each page is drawn in a fixed 560 x 600 design box, fitted to the screen
// with ctx.translate + ctx.scale: the demo uses the transform it shows off.
// Fonts and line widths do not scale with the transform, so they are sized
// by hand (fs / lw below).

var DW = 560, DH = 600;
var PAGES = ['Shapes', 'Strokes', 'Paths', 'Transform', 'Text', 'Images', 'Color'];

function supported(ctx) {
  return !!(ctx.save && ctx.beginPath && ctx.drawImage && ctx.setTextAlign);
}

// The design box -> screen fit for the area below the header.
function fit(env, top, bottom) {
  var aw = env.w - PAD * 2, ah = bottom - top;
  var k = Math.min(aw / DW, ah / DH);
  return { k: k, x: Math.floor((env.w - DW * k) / 2), y: Math.floor(top + (ah - DH * k) / 2) };
}

function fs(f, n) { return Math.max(12, Math.round(n * f.k)); }
function lw(f, n) { return Math.max(1, Math.round(n * f.k)); }

function label(ctx, f, text, x, y) {
  ctx.setFont(fs(f, 15));
  ctx.setColor('#000000');
  ctx.fillText(text, x, y);
}

// ---- pages -----------------------------------------------------------------

function pageShapes(ctx, env, f) {
  var s = env.state;
  label(ctx, f, 'fillRect  strokeRect  fillRoundRect', 0, 0);
  ctx.fillRect(0, 26, 120, 70);
  ctx.setLineWidth(lw(f, 3));
  ctx.strokeRect(140, 26, 120, 70);
  ctx.fillRoundRect(280, 26, 120, 70, 18);
  ctx.setLineWidth(1);

  label(ctx, f, 'fillCircle  drawCircle  fillPolygon', 0, 112);
  ctx.fillCircle(50, 185, 40);
  ctx.setLineWidth(lw(f, 4));
  ctx.drawCircle(170, 185, 40);
  ctx.setLineWidth(1);
  ctx.fillPolygon([240, 225, 280, 145, 320, 225, 300, 225, 280, 185, 260, 225]);
  ctx.fillPolygon(new Int16Array([340, 145, 420, 145, 380, 225]));

  label(ctx, f, 'setAlpha: overlaps blend', 0, 244);
  ctx.setColor('#000000');
  ctx.setAlpha(0.35);
  ctx.fillCircle(60, 320, 45);
  ctx.fillCircle(115, 320, 45);
  ctx.fillCircle(88, 280 + 75, 45);
  ctx.setAlpha(1);

  label(ctx, f, 'setAntialias (tap to flip): ' + (s.aa ? 'on' : 'off'), 220, 244);
  ctx.setAntialias(!!s.aa);
  ctx.setLineWidth(lw(f, 3));
  for (var i = 0; i < 6; i++) ctx.drawLine(220 + i * 10, 400, 300 + i * 40, 280);
  ctx.fillCircle(470, 330, 40);
  ctx.setAntialias(false);
  ctx.setLineWidth(1);
  env.hitZone(210, 240, 350, 170, 'aa');

  label(ctx, f, 'clip(): the bar is cut to the box', 0, 430);
  ctx.save();
  ctx.setLineWidth(lw(f, 2));
  ctx.strokeRect(0, 460, 260, 100);
  ctx.clip(0, 460, 260, 100);
  ctx.setColor('#000000');
  ctx.fillRect(-40, 490, 400, 40);
  ctx.restore();
  ctx.setLineWidth(1);
}

function pageStrokes(ctx, env, f) {
  var w = lw(f, 22);
  label(ctx, f, 'setLineCap: butt / round / square', 0, 0);
  var caps = ['butt', 'round', 'square'];
  for (var i = 0; i < 3; i++) {
    var y = 50 + i * 40;
    ctx.setLineCap(caps[i]);
    ctx.setLineWidth(w);
    ctx.drawLine(40, y, 220, y);
    ctx.setLineWidth(1);
    ctx.setLineCap('butt');
    ctx.setColor('#888888');
    ctx.drawLine(40, y - 20, 40, y + 20);
    ctx.drawLine(220, y - 20, 220, y + 20);
    ctx.setColor('#000000');
    label(ctx, f, caps[i], 250, y - 9);
  }

  label(ctx, f, 'setLineJoin: miter / round / bevel', 0, 180);
  var joins = ['miter', 'round', 'bevel'];
  for (var j = 0; j < 3; j++) {
    var x = 20 + j * 180;
    ctx.setLineJoin(joins[j]);
    ctx.setLineWidth(lw(f, 18));
    ctx.strokePolyline([x, 300, x + 40, 220, x + 80, 300, x + 120, 220]);
    label(ctx, f, joins[j], x + 30, 312);
  }
  ctx.setLineJoin('miter');

  label(ctx, f, 'setLineDash  [24, 12]  [4, 10] round  [30, 8, 4, 8]', 0, 350);
  ctx.setLineWidth(lw(f, 6));
  ctx.setLineDash([24, 12]);
  ctx.drawLine(0, 395, 540, 395);
  ctx.setLineCap('round');
  ctx.setLineDash([lw(f, 1), lw(f, 14)]);
  ctx.drawLine(0, 425, 540, 425);
  ctx.setLineCap('butt');
  ctx.setLineDash([30, 8, 4, 8]);
  ctx.drawLine(0, 455, 540, 455);

  label(ctx, f, 'dashed closed strokePolyline, offset ' + (env.state.dashOff || 0), 0, 480);
  ctx.setLineDashOffset(env.state.dashOff || 0);
  ctx.setLineDash([16, 10]);
  ctx.setLineWidth(lw(f, 4));
  ctx.strokePolyline(new Float32Array([20, 520, 260, 510, 240, 590, 40, 580]), true);
  ctx.setLineDash([]);
  ctx.setLineDashOffset(0);
  ctx.setLineWidth(1);
  env.hitZone(0, 476, 560, 124, 'dash');
}

function star(ctx, cx, cy, r) {
  ctx.beginPath();
  for (var i = 0; i < 5; i++) {
    var a = -Math.PI / 2 + i * 4 * Math.PI / 5;
    if (i === 0) ctx.moveTo(cx + r * Math.cos(a), cy + r * Math.sin(a));
    else ctx.lineTo(cx + r * Math.cos(a), cy + r * Math.sin(a));
  }
  ctx.closePath();
}

function pagePaths(ctx, env, f) {
  label(ctx, f, 'quadraticCurveTo  bezierCurveTo  stroke()', 0, 0);
  ctx.setLineWidth(lw(f, 4));
  ctx.beginPath();
  ctx.moveTo(10, 120);
  ctx.quadraticCurveTo(110, 10, 210, 120);
  ctx.moveTo(240, 120);
  ctx.bezierCurveTo(280, 0, 420, 200, 540, 40);
  ctx.stroke();

  label(ctx, f, 'arc  (pie, ring)  ellipse(rotated)  roundRect', 0, 150);
  ctx.beginPath();
  ctx.moveTo(70, 250);
  ctx.arc(70, 250, 60, -Math.PI / 2, Math.PI);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.arc(210, 250, 60, 0, Math.PI * 2);
  ctx.arc(210, 250, 32, 0, Math.PI * 2, true);
  ctx.fill();
  ctx.beginPath();
  ctx.ellipse(350, 250, 70, 30, Math.PI / 6, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.roundRect(450, 190, 100, 120, 24);
  ctx.stroke();

  label(ctx, f, "fill('nonzero')  vs  fill('evenodd')", 0, 330);
  star(ctx, 90, 450, 90);
  ctx.fill();
  star(ctx, 300, 450, 90);
  ctx.fill('evenodd');
  ctx.setColor('#888888');
  ctx.beginPath();
  ctx.rect(420, 380, 120, 140);
  ctx.rect(450, 410, 60, 80);
  ctx.fill('evenodd');
  ctx.setColor('#000000');
  ctx.beginPath();
  ctx.rect(420, 380, 120, 140);
  ctx.stroke();
  ctx.setLineWidth(1);
}

function badge(ctx, f, n) {
  // Drawn in local coords; the caller's transform places and sizes it.
  ctx.fillRoundRect(0, 0, 100, 60, 12);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(30, 30, 16);
  ctx.setColor('#000000');
  ctx.fillRect(56, 18, 34, 8);
  ctx.fillRect(56, 34, 24, 8);
}

function pageTransform(ctx, env, f) {
  var s = env.state;
  label(ctx, f, 'the same badge: scale 0.5, 1, 2, and scale(-1, 1)', 0, 0);
  var at = [[0, 50, 0.5], [70, 40, 1], [190, 30, 2]];
  for (var i = 0; i < at.length; i++) {
    ctx.save();
    ctx.translate(at[i][0], at[i][1]);
    ctx.scale(at[i][2]);
    badge(ctx, f);
    ctx.restore();
  }
  ctx.save();
  ctx.translate(540, 40);
  ctx.scale(-1, 1);
  badge(ctx, f);
  ctx.restore();

  label(ctx, f, 'save/restore nest: color + transform come back', 0, 180);
  ctx.save();
  ctx.translate(20, 210);
  ctx.setColor('#888888');
  ctx.fillRect(0, 0, 160, 80);
  ctx.save();
  ctx.translate(40, 20);
  ctx.scale(0.5);
  ctx.setColor('#000000');
  ctx.fillRect(0, 0, 160, 80);
  ctx.restore();
  ctx.fillRect(170, 0, 40, 80);  // gray again, at the outer translate
  ctx.restore();
  ctx.fillRect(250, 210, 40, 80); // black, untransformed
  var t = ctx.getTransform();
  label(ctx, f, 'getTransform() after: a=' + t.a.toFixed(3) + ' e=' + t.e, 300, 240);

  label(ctx, f, 'hitZone under scale(1.6): tap it -> ' + (s.taps || 0), 0, 320);
  ctx.save();
  ctx.translate(20, 360);
  ctx.scale(1.6);
  ctx.setColor('#000000');
  ctx.setLineWidth(lw(f, 3));
  ctx.strokeRect(0, 0, 200, 80);
  ctx.setFont(fs(f, 22 * 1.6));
  ctx.setTextAlign('center');
  ctx.setTextBaseline('middle');
  ctx.fillText('Tap ' + (s.taps || 0), 100, 40);
  env.hitZone(0, 0, 200, 80, 'tap');
  ctx.restore();
}

function guide(ctx, x0, y0, x1, y1) {
  ctx.setColor('#888888');
  ctx.drawLine(x0, y0, x1, y1);
  ctx.setColor('#000000');
}

function pageText(ctx, env, f) {
  label(ctx, f, 'setTextAlign about the line', 0, 0);
  guide(ctx, 280, 26, 280, 130);
  ctx.setFont(fs(f, 22));
  var al = ['left', 'center', 'right'];
  for (var i = 0; i < 3; i++) {
    ctx.setTextAlign(al[i]);
    ctx.fillText(al[i] + ' aligned', 280, 34 + i * 32);
  }
  ctx.setTextAlign('left');

  label(ctx, f, 'setTextBaseline on the line: top middle alphabetic bottom', 0, 150);
  guide(ctx, 0, 210, 560, 210);
  ctx.setFont(fs(f, 30));
  var bl = ['top', 'middle', 'alphabetic', 'bottom'];
  for (var j = 0; j < 4; j++) {
    ctx.setTextBaseline(bl[j]);
    ctx.fillText('Hxg', 10 + j * 140, 210);
  }
  ctx.setTextBaseline('top');

  label(ctx, f, 'fillText(text, x, y, maxWidth) ends in an ellipsis', 0, 270);
  ctx.setFont(fs(f, 20));
  ctx.setLineWidth(1);
  ctx.strokeRect(0, 300, 260, 34);
  ctx.fillText('A sentence that is much too long to fit', 6, 306, 250);

  label(ctx, f, 'fillTextRotated', 0, 360);
  ctx.setFont(fs(f, 20));
  ctx.fillTextRotated('-90 degrees', 30, 590, -Math.PI / 2);
  ctx.fillTextRotated('30 degrees', 80, 400, Math.PI / 6);
  ctx.setTextBaseline('middle');
  for (var a = 0; a < 8; a++) ctx.fillTextRotated('   spoke ' + a, 420, 470, a * Math.PI / 4);
  ctx.setTextBaseline('top');

  var m = ctx.measureText('Hxg');
  label(ctx, f, 'measureText: w ' + m.width + ' h ' + m.height + ' asc ' + m.ascent + ' desc ' + m.descent, 60, 560);
}

// A 32 x 32 RGBA test card: quadrants, a diagonal, a transparent hole.
function testImage() {
  var n = 32, d = new Uint8Array(n * n * 4);
  for (var y = 0; y < n; y++) {
    for (var x = 0; x < n; x++) {
      var v = ((x < 16) !== (y < 16)) ? 0 : 255;
      if (Math.abs(x - y) <= 1) v = 128;
      var o = (y * n + x) * 4, dx = x - 16, dy = y - 16;
      d[o] = d[o + 1] = d[o + 2] = v;
      d[o + 3] = dx * dx + dy * dy < 25 ? 0 : 255;
    }
  }
  return { width: n, height: n, format: 'rgba', data: d };
}

function lumaRamp() {
  var w = 64, h = 16, d = new Uint8Array(w * h);
  for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) d[y * w + x] = Math.floor(x / (w - 1) * 255);
  return { width: w, height: h, format: 'luma', data: d };
}

var _img = null, _ramp = null;

function pageImages(ctx, env, f) {
  _img = _img || testImage();
  _ramp = _ramp || lumaRamp();
  label(ctx, f, 'drawImage(img, x, y)   (img, x, y, w, h) smooth / nearest', 0, 0);
  ctx.setColor('#888888');
  ctx.fillRect(0, 30, 560, 170);   // the hole shows this through
  ctx.drawImage(_img, 10, 40);
  ctx.setImageSmoothing(true);
  ctx.drawImage(_img, 60, 40, 150, 150);
  ctx.setImageSmoothing(false);
  ctx.drawImage(_img, 230, 40, 150, 150);
  ctx.setImageSmoothing(true);

  label(ctx, f, '9-arg crop: top-right quadrant', 400, 210);
  ctx.drawImage(_img, 16, 0, 16, 16, 400, 40, 150, 150);

  label(ctx, f, 'luma image (env.imagePixels shape)', 0, 210);
  ctx.drawImage(_ramp, 0, 240, 380, 60);

  label(ctx, f, 'getImageData -> putImageData copy', 0, 320);
  ctx.setColor('#000000');
  ctx.setLineWidth(lw(f, 3));
  ctx.beginPath();
  ctx.arc(80, 420, 60, 0, Math.PI * 2);
  ctx.moveTo(30, 470);
  ctx.lineTo(130, 370);
  ctx.stroke();
  // get/put are widget-local pixels (the transform does not apply).
  var x0 = Math.floor(f.x + 10 * f.k), y0 = Math.floor(f.y + 350 * f.k);
  var size = Math.ceil(140 * f.k);
  var px = ctx.getImageData(x0, y0, size, size);
  ctx.putImageData(px, Math.floor(f.x + 200 * f.k), y0);
  label(ctx, f, 'copy ->', 160, 410);
  label(ctx, f, px.width + 'x' + px.height + ' ' + px.format, 360, 410);
}

function hex(r, g, b) {
  return '#' + [r, g, b].map(function (v) {
    v = Math.max(0, Math.min(255, Math.round(v)));
    return (v < 16 ? '0' : '') + v.toString(16);
  }).join('').toUpperCase();
}

// h in 0..1, full saturation and value.
function hue(h) {
  var i = Math.floor(h * 6) % 6, t = h * 6 - Math.floor(h * 6), u = 255 * t, d = 255 - u;
  return [[255, u, 0], [d, 255, 0], [0, 255, u], [0, d, 255], [u, 0, 255], [255, 0, d]][i];
}

// 16 x 16: red grows left -> right, green top -> bottom, blue on a checker.
// Swapped channels (the engine is ABGR inside) show as a mirrored picture.
function colorImage(alpha) {
  var n = 16, d = new Uint8Array(n * n * (alpha ? 4 : 3)), c = alpha ? 4 : 3;
  for (var y = 0; y < n; y++) {
    for (var x = 0; x < n; x++) {
      var o = (y * n + x) * c;
      d[o] = x * 17; d[o + 1] = y * 17; d[o + 2] = ((x >> 2) + (y >> 2)) & 1 ? 255 : 0;
      if (alpha) d[o + 3] = Math.min(255, (x + y) * 9);
    }
  }
  return { width: n, height: n, format: alpha ? 'rgba' : 'rgb', data: d };
}

var SWATCHES = [['R', 255, 0, 0], ['G', 0, 255, 0], ['B', 0, 0, 255], ['C', 0, 255, 255],
                ['M', 255, 0, 255], ['Y', 255, 255, 0], ['K', 0, 0, 0], ['W', 255, 255, 255]];
var _rgb = null, _rgba = null;

function pageColor(ctx, env, f) {
  _rgb = _rgb || colorImage(false);
  _rgba = _rgba || colorImage(true);
  label(ctx, f, 'setColor: primaries, secondaries, black, white', 0, 0);
  ctx.setLineWidth(1);
  SWATCHES.forEach(function (sw, i) {
    var x = i * 70;
    ctx.setColor(hex(sw[1], sw[2], sw[3]));
    ctx.fillRect(x, 26, 62, 50);
    ctx.setColor('#000000');
    ctx.strokeRect(x, 26, 62, 50);
    ctx.setFont(fs(f, 15));
    ctx.fillText(sw[0], x + 4, 80);
  });

  label(ctx, f, 'setAlpha(0.5): R, G, B overlap', 0, 110);
  ctx.setAntialias(true);
  ctx.setAlpha(0.5);
  [[255, 0, 0, 60, 190], [0, 200, 0, 130, 190], [0, 0, 255, 95, 250]].forEach(function (c) {
    ctx.setColor(hex(c[0], c[1], c[2]));
    ctx.fillCircle(c[3], c[4], 48);
  });
  ctx.setAlpha(1);
  ctx.setAntialias(false);

  label(ctx, f, 'text on color', 260, 110);
  [[255, 0, 0], [0, 128, 0], [0, 0, 255], [255, 220, 0]].forEach(function (c, i) {
    var y = 136 + i * 40, bg = hex(c[0], c[1], c[2]);
    var dark = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] < 140;
    ctx.setColor(bg);
    ctx.fillRect(260, y, 300, 34);
    ctx.setColor(dark ? '#FFFFFF' : '#000000');
    ctx.setFont(fs(f, 18));
    ctx.fillText('Text on ' + bg, 270, y + 7);
  });

  label(ctx, f, 'ramps: hue, red -> blue, black -> white', 0, 310);
  var steps = 32, sw = 560 / steps;
  for (var i = 0; i < steps; i++) {
    var t = i / (steps - 1), x = Math.floor(i * sw), w = Math.floor((i + 1) * sw) - x;
    var h = hue(i / steps);
    ctx.setColor(hex(h[0], h[1], h[2]));
    ctx.fillRect(x, 336, w, 30);
    ctx.setColor(hex(255 * (1 - t), 0, 255 * t));
    ctx.fillRect(x, 370, w, 30);
    ctx.setColor(hex(255 * t, 255 * t, 255 * t));
    ctx.fillRect(x, 404, w, 30);
  }
  ctx.setColor('#000000');
  ctx.strokeRect(0, 336, 560, 98);

  label(ctx, f, 'drawImage rgba over color   rgb smooth   rgb nearest', 0, 448);
  ctx.setColor('#00A0FF');
  ctx.fillRect(0, 474, 120, 120);
  ctx.drawImage(_rgba, 0, 474, 120, 120);
  ctx.setImageSmoothing(true);
  ctx.drawImage(_rgb, 150, 474, 120, 120);
  ctx.setImageSmoothing(false);
  ctx.drawImage(_rgb, 300, 474, 120, 120);
  ctx.setImageSmoothing(true);
  ctx.setColor('#000000');
  label(ctx, f, 'red: right', 440, 490);
  label(ctx, f, 'green: down', 440, 520);
  label(ctx, f, 'blue: checker', 440, 550);
}

var DRAW = [pageShapes, pageStrokes, pagePaths, pageTransform, pageText, pageImages, pageColor];


// Everything a page's pixels depend on.
function pageVersion(env, n, f) {
  var s = env.state;
  return [n, env.w, env.h, f.k, !!s.aa, s.taps || 0, s.dashOff || 0];
}

module.exports = {
  init: function (env) {
    initState(env, { page: 0, aa: false, taps: 0, dashOff: 0 });
  },

  onInput: function (events, env) {
    var s = env.state;
    return eachInputEvent(env, events, function (env) {
      var hit = env.input && env.input.hit;
      if (hit === 'aa') { s.aa = !s.aa; return claimed(); }
      if (hit === 'tap') { s.taps = (s.taps || 0) + 1; return claimed(); }
      if (hit === 'dash') { s.dashOff = ((s.dashOff || 0) + 6) % 26; return claimed(); }
      // The tree's ui.pager: on an LCD the band follows the finger and the
      // neighbour's kept page slides in; on e-ink a swipe turns on release.
      var r = uiPagerInput(env, 'page');
      if (r) return { handled: r.handled, repaint: r.repaint };
      return pageListInput(env, { totalPages: PAGES.length, stateKey: 'page', wrap: false });
    });
  },

  // Retained tree (uiTreeMode): header card, the pages as a ui.pager (one
  // kept card per page, the neighbours prewarmed so a swipe starts from their
  // pixels) and its indicator. Without a layer engine render() paints the
  // same tree.
  layout: function (env) { return uiTreeMode(env) ? canvasTree(env) : null; },

  render: function (ctx, env) {
    ctx.clear('#FFFFFF');
    if (!uiTreeMode(env)) uiPaintTree(ctx, env, canvasTree(env));
  }
};

function canvasTree(env) {
  var s = env.state;
  if (!(s.page >= 0 && s.page < PAGES.length)) s.page = 0;
  var W = env.w, H = env.h;
  var title = 'Canvas: ' + PAGES[s.page];
  var top = uiHeaderSlots(env, title).top;
  var header = ui.header(env, title);
  if (!supported(env._ctx)) {
    return ui.zstack({ key: 'canvas' }, [header, ui.canvas({
      key: 'old', x: 0, y: top, w: W, h: H - top, origin: 'widget', deps: [W, H], transition: _UI_CUT,
      draw: function (ctx) {
        ctx.setColor('#FFFFFF');
        ctx.fillRect(0, top, W, H - top);
        ctx.setColor('#000000');
        ctx.setFont(FONT.body);
        centerText(ctx, 'This engine is older than the canvas API.', top + PAD * 2, W);
        centerText(ctx, 'Update the app to see the demo.', top + PAD * 2 + FONT.body + GAP, W);
      }
    }).enter({ opacity: 1, scale: 1 })]);
  }
  var pagerH = uiCompactPagerHeight(env);
  var bottom = H - pagerH - GAP * 2;
  var f = fit(env, top + GAP, bottom);
  var band = { x: 0, y: top, w: W, h: bottom + GAP - top };
  var pager = ui.pager(env, {
    key: 'page', stateKey: 'page', count: PAGES.length, wrap: false,
    x: band.x, y: band.y, w: band.w, h: band.h,
    indicator: { x: PAD, y: H - GAP - pagerH, w: W - PAD * 2, h: pagerH }
  }, function (n) {
    // Each card spans from the widget's top (transparent above the band,
    // under the header card): its texture then starts where the widget does,
    // so get/putImageData's widget-local pixels and the transform's rounding
    // are the same as drawing straight into the frame.
    return ui.canvas({
      key: 'page', x: 0, y: 0, w: band.w, h: band.y + band.h, origin: 'widget', zones: true,
      deps: pageVersion(env, n, f),
      draw: function (ctx) {
        ctx.setColor('#FFFFFF');
        ctx.fillRect(band.x, band.y, band.w, band.h);
        ctx.save();
        ctx.translate(f.x, f.y);
        ctx.scale(f.k);
        DRAW[n](ctx, env, f);
        ctx.restore();
      }
    });
  });
  return ui.zstack({ key: 'canvas' }, [header, pager]);
}
