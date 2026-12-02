// Shared drawing for the directions design previews. Two modes:
//   Overview  (dev.dirover, dev.dirsplit): the whole route, pick a mode, Start
//   Navigate  (dev.dirsheet, dev.dirnav):  turn by turn, live or stepped
// Data is a cleaned real OSRM foot route (Union Square -> The Chapel); the raw
// one has ~20 steps, half of them unnamed 5-20 m kinks to merge.

var ROUTE = [[0.62, 0.08], [0.62, 0.22], [0.48, 0.22], [0.48, 0.40], [0.30, 0.40],
             [0.30, 0.78], [0.38, 0.78], [0.38, 0.92]];

var SUMMARY = { time: '49 min', dist: '3.7 km', eta: '9:42 PM', from: 'My location',
                to: 'The Chapel', via: 'via Mission St', left: '41 min', leftDist: '3.2 km' };

var MODES = [{ name: 'Walk', time: '49 min' }, { name: 'Bike', time: '16 min' },
             { name: 'Car', time: '12 min' }];

var STEPS = [
  { turn: 'start', verb: 'Head south on', street: 'Powell St', dist: '200 m' },
  { turn: 'right', verb: 'Turn right onto', street: 'Market St', dist: '180 m' },
  { turn: 'left',  verb: 'Turn left onto', street: '5th St', dist: '420 m' },
  { turn: 'right', verb: 'Turn right onto', street: 'Mission St', dist: '1.7 km' },
  { turn: 'slight-left', verb: 'Bear left onto', street: 'Valencia St', dist: '480 m' },
  { turn: 'left',  verb: 'Turn left onto', street: '19th St', dist: '160 m' },
  { turn: 'right', verb: 'Turn right onto', street: 'Valencia St', dist: '360 m' },
  { turn: 'arrive', verb: 'Arrive at', street: 'The Chapel', dist: '' }
];

function px(r, p) { return [r.x + p[0] * r.w, r.y + p[1] * r.h]; }

// Point `t` along the route, t = segment index + fraction.
function along(r, t) {
  var i = Math.min(Math.floor(t), ROUTE.length - 2), f = t - i;
  var a = px(r, ROUTE[i]), b = px(r, ROUTE[i + 1]);
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, Math.atan2(b[1] - a[1], b[0] - a[0])];
}

function routePts(r, from, to) {
  var pts = [], a = along(r, from);
  pts.push(a[0], a[1]);
  for (var i = Math.floor(from) + 1; i <= Math.min(to, ROUTE.length - 1); i++) {
    var q = px(r, ROUTE[i]); pts.push(q[0], q[1]);
  }
  if (to < ROUTE.length - 1 && to !== Math.floor(to)) { var e = along(r, to); pts.push(e[0], e[1]); }
  return pts;
}

// Gray street grid, one park, two arterials; the route on top.
// opts.progress: where you are (route behind turns gray, an arrow marks you);
// opts.done: gray up to there, no arrow; opts.focus: ring a maneuver point.
function drawMap(ctx, r, opts) {
  opts = opts || {};
  var v = opts.view || r;
  ctx.save();
  ctx.clip(v.x, v.y, v.w, v.h);
  ctx.setColor('#FFFFFF');
  ctx.fillRect(v.x, v.y, v.w, v.h);
  ctx.setColor('#E2E2E2');
  ctx.fillRect(r.x + r.w * 0.66, r.y + r.h * 0.50, r.w * 0.26, r.h * 0.20);
  ctx.setColor('#B8B8B8');
  ctx.setLineWidth(2);
  // The grid runs past the route's box, over the whole view (zoomed maps).
  var x0 = v.x - 40, x1 = v.x + v.w + 40, y0 = v.y - 40, y1 = v.y + v.h + 40;
  for (var n = -12; n < 20; n++) {
    var gx = r.x + r.w * (0.06 + 0.12 * n), gy = r.y + r.h * (0.04 + 0.09 * n);
    if (gx > x0 && gx < x1) ctx.drawLine(gx + (y0 - r.y) * 20 / r.h, y0, gx + (y1 - r.y) * 20 / r.h, y1);
    if (gy > y0 && gy < y1) ctx.drawLine(x0, gy - (x0 - r.x) * 10 / r.w, x1, gy - (x1 - r.x) * 10 / r.w);
  }
  ctx.setLineWidth(6);
  ctx.drawLine(x0, r.y + r.h * 0.22 - (x0 - r.x) * 0.04 * r.h / r.w, x1, r.y + r.h * 0.22 - (x1 - r.x) * 0.04 * r.h / r.w);
  ctx.drawLine(r.x + r.w * 0.30 + (y0 - r.y) * 0.02 * r.w / r.h, y0, r.x + r.w * 0.30 + (y1 - r.y) * 0.02 * r.w / r.h, y1);
  ctx.setLineWidth(1);
  ctx.setFont(FONT.small);
  label(ctx, 'Market St', r.x + r.w * 0.70, r.y + r.h * 0.13);
  label(ctx, 'Mission St', r.x + r.w * 0.04, r.y + r.h * 0.55);

  var last = ROUTE.length - 1, p = opts.progress != null ? opts.progress : opts.done;
  if (opts.noRoute) { var e = px(r, ROUTE[last]); pin(ctx, e[0], e[1]); ctx.restore(); return; }
  ctx.setLineJoin('round'); ctx.setLineCap('round');
  if (p != null) {
    var done = routePts(r, 0, p);
    ctx.setColor('#FFFFFF'); ctx.setLineWidth(12); ctx.strokePolyline(done, false);
    ctx.setColor('#9A9A9A'); ctx.setLineWidth(6); ctx.strokePolyline(done, false);
  }
  var ahead = routePts(r, p || 0, last);
  ctx.setColor('#FFFFFF'); ctx.setLineWidth(13); ctx.strokePolyline(ahead, false);
  ctx.setColor('#000000'); ctx.setLineWidth(8); ctx.strokePolyline(ahead, false);
  ctx.setLineWidth(1);
  if (opts.focus != null) {
    var f = px(r, ROUTE[Math.min(opts.focus, last)]);
    ctx.setColor('#000000'); ctx.setLineWidth(4); ctx.drawCircle(f[0], f[1], 20); ctx.setLineWidth(1);
  }
  var b = px(r, ROUTE[last]);
  pin(ctx, b[0], b[1]);
  if (opts.progress != null) you(ctx, along(r, opts.progress));
  else if (p == null) startDot(ctx, px(r, ROUTE[0]));
  ctx.restore();
}

function label(ctx, t, x, y) {
  var m = ctx.measureText(t);
  ctx.setColor('#FFFFFF'); ctx.fillRect(x - 2, y - 1, m.width + 4, m.height + 2);
  ctx.setColor('#000000'); ctx.fillText(t, x, y);
}

function startDot(ctx, a) {
  ctx.setColor('#000000'); ctx.fillCircle(a[0], a[1], 11);
  ctx.setColor('#FFFFFF'); ctx.fillCircle(a[0], a[1], 7);
  ctx.setColor('#000000'); ctx.fillCircle(a[0], a[1], 4);
}

// You: a white-ringed black arrowhead pointing along the route.
function you(ctx, a) {
  var x = a[0], y = a[1], th = a[2], s = 16;
  function pt(r, ang) { return [x + Math.cos(th + ang) * r, y + Math.sin(th + ang) * r]; }
  ctx.setColor('#FFFFFF'); ctx.fillCircle(x, y, s + 5);
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.drawCircle(x, y, s + 5); ctx.setLineWidth(1);
  var t = pt(s, 0), l = pt(s, 2.5), m = pt(s * 0.35, Math.PI), rr = pt(s, -2.5);
  ctx.fillPolygon([t[0], t[1], l[0], l[1], m[0], m[1], rr[0], rr[1]]);
}

function pin(ctx, x, y) {
  var cy = y - 18;
  ctx.setColor('#FFFFFF'); ctx.fillCircle(x, cy, 14);
  ctx.setColor('#000000');
  ctx.fillCircle(x, cy, 11);
  ctx.fillPolygon([x - 8, cy + 5, x + 8, cy + 5, x, y]);
  ctx.setColor('#FFFFFF');
  ctx.fillCircle(x, cy, 4);
  ctx.setColor('#000000');
}

// Maneuver arrow in an s x s box at (x, y), in `color`.
function arrow(ctx, turn, x, y, s, color) {
  var cx = x + s / 2, lw = Math.max(3, Math.round(s / 8)), hd = s * 0.22;
  color = color || '#000000';
  ctx.setColor(color);
  ctx.setLineCap('butt'); ctx.setLineJoin('miter');
  ctx.setLineWidth(lw);
  if (turn === 'arrive') {
    var cy = y + s * 0.4;
    ctx.fillCircle(cx, cy, s * 0.22);
    ctx.fillPolygon([cx - s * 0.17, cy + s * 0.12, cx + s * 0.17, cy + s * 0.12, cx, y + s * 0.92]);
    ctx.setColor(color === '#000000' ? '#FFFFFF' : '#000000');
    ctx.fillCircle(cx, cy, s * 0.08);
    ctx.setColor(color); ctx.setLineWidth(1); return;
  }
  if (turn === 'start') {
    ctx.drawLine(cx, y + s * 0.92, cx, y + s * 0.3);
    ctx.fillPolygon([cx - hd, y + s * 0.32, cx + hd, y + s * 0.32, cx, y + s * 0.08]);
    ctx.setLineWidth(1); return;
  }
  var dir = turn.indexOf('left') >= 0 ? -1 : 1, slight = turn.indexOf('slight') === 0;
  var bx = cx - dir * s * 0.14, by = y + s * 0.5;
  ctx.drawLine(bx, y + s * 0.95, bx, by);
  if (slight) {
    var ex = bx + dir * s * 0.26, ey = y + s * 0.24;
    ctx.drawLine(bx, by + lw / 2, ex, ey);
    var ux = dir * 0.69, uy = -0.72;   // unit along the bend
    ctx.fillPolygon([ex + ux * hd * 1.3, ey + uy * hd * 1.3,
                     ex - uy * hd, ey + ux * hd, ex + uy * hd, ey - ux * hd]);
  } else {
    var tx = bx + dir * s * 0.3;
    ctx.drawLine(bx - dir * lw / 2, by, tx, by);
    ctx.fillPolygon([tx, by - hd, tx, by + hd, tx + dir * hd * 1.2, by]);
  }
  ctx.setLineWidth(1);
}

// Walk / Bike / Car, each with its own time; the active one filled.
function modeChips(ctx, x, y, w, h, active) {
  var n = MODES.length, cw = Math.floor((w - GAP * (n - 1)) / n);
  for (var i = 0; i < n; i++) {
    var cx = x + i * (cw + GAP), on = MODES[i].name === active;
    ctx.setColor(on ? '#000000' : '#FFFFFF');
    ctx.fillRect(cx, y, cw, h);
    ctx.setColor('#000000');
    ctx.setLineWidth(RULE); ctx.strokeRect(cx, y, cw, h); ctx.setLineWidth(1);
    ctx.setColor(on ? '#FFFFFF' : '#000000');
    ctx.setFont(FONT.small);
    var a = MODES[i].name, am = ctx.measureText(a);
    ctx.setFont(FONT.body, 'bold');
    var b = MODES[i].time, bm = ctx.measureText(b);
    var top = y + (h - am.height - bm.height - 2) / 2;
    ctx.setFont(FONT.small); ctx.fillText(a, cx + (cw - am.width) / 2, top);
    ctx.setFont(FONT.body, 'bold'); ctx.fillText(b, cx + (cw - bm.width) / 2, top + am.height + 2);
  }
  ctx.setColor('#000000');
}

// From / To card with a swap key on the right.
function fromTo(ctx, x, y, w, rowH) {
  var sw = 56;
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, rowH * 2);
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, rowH * 2); ctx.setLineWidth(1);
  ctx.fillRect(x + 44, y + rowH - 1, w - 44 - sw, RULE);
  startDot(ctx, [x + 22, y + rowH / 2]);
  pin(ctx, x + 22, y + rowH * 1.5 + 14);
  ctx.setFont(FONT.body);
  ctx.fillText(SUMMARY.from, x + 44, y + (rowH - 20) / 2);
  ctx.setFont(FONT.body, 'bold');
  ctx.fillText(SUMMARY.to, x + 44, y + rowH + (rowH - 20) / 2);
  var sx = x + w - sw;
  ctx.fillRect(sx, y, RULE, rowH * 2);
  // Swap: an up arrow and a down arrow side by side.
  var cx = sx + sw / 2, cy = y + rowH, a = 14, hd = 7;
  ctx.setLineWidth(3);
  ctx.drawLine(cx - 7, cy + a, cx - 7, cy - a + 4);
  ctx.fillPolygon([cx - 7 - hd, cy - a + 6, cx - 7 + hd, cy - a + 6, cx - 7, cy - a - 4]);
  ctx.drawLine(cx + 7, cy - a, cx + 7, cy + a - 4);
  ctx.fillPolygon([cx + 7 - hd, cy + a - 6, cx + 7 + hd, cy + a - 6, cx + 7, cy + a + 4]);
  ctx.setLineWidth(1);
}

// Draw the map zoomed `k`x so that route point `t` (progress) lands at view
// point (fx, fy): what Navigate shows, the map following you or a turn.
function drawMapAt(ctx, view, t, k, fx, fy, opts) {
  var p = along({ x: 0, y: 0, w: 1, h: 1 }, t);
  var rw = view.w * k, rh = view.h * k;
  var r = { x: fx - p[0] * rw, y: fy - p[1] * rh, w: rw, h: rh };
  opts = opts || {};
  opts.view = view;
  drawMap(ctx, r, opts);
}

function plate(ctx, x, y, w, h) {
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
}

function button(ctx, t, x, y, w, h, filled) {
  ctx.setColor(filled ? '#000000' : '#FFFFFF');
  ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000');
  ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
  ctx.setFont(FONT.body, 'bold');
  ctx.setColor(filled ? '#FFFFFF' : '#000000');
  var m = ctx.measureText(t);
  ctx.fillText(t, x + (w - m.width) / 2, y + (h - m.height) / 2);
  ctx.setColor('#000000');
  ctx.setFont(FONT.body);
}

// The black maneuver banner of Navigate: arrow, distance, street; returns height.
// opts.then: a white "Then" line under it, inside the same plate.
function banner(ctx, x, y, w, st, opts) {
  opts = opts || {};
  var bh = 104, side = opts.stepper ? 56 : 0, th = opts.then ? 44 : 0, h = bh + th;
  ctx.setColor('#000000'); ctx.fillRect(x, y, w, bh);
  var ax = x + side + GAP;
  arrow(ctx, st.turn, ax, y + 10, 84, '#FFFFFF');
  var tx = ax + 84 + PAD, tw = x + w - side - tx - GAP;
  ctx.setColor('#FFFFFF');
  ctx.setFont(34, 'bold');
  ctx.fillText(st.dist || 'Here', tx, y + 8);
  ctx.setFont(FONT.small);
  ctx.fillText(st.verb, tx, y + 50, tw);
  ctx.setFont(FONT.title, 'bold');
  ctx.fillText(st.street, tx, y + 70, tw);
  if (th) {
    var n = opts.then;
    ctx.setColor('#FFFFFF'); ctx.fillRect(x, y + bh, w, th);
    ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h); ctx.setLineWidth(1);
    ctx.setFont(FONT.body);
    ctx.fillText('Then', x + GAP * 2, y + bh + 11);
    arrow(ctx, n.turn, x + GAP * 2 + 50, y + bh + 6, 32);
    ctx.setFont(FONT.body, 'bold');
    ctx.fillText(n.street + (n.dist ? '  ·  ' + n.dist : ''), x + GAP * 2 + 94, y + bh + 11, w - 110);
    ctx.setColor('#FFFFFF');
  }
  if (side) {
    ctx.setFont(FONT.title, 'bold');
    ctx.fillText('◀', x + 16, y + (bh - 24) / 2);
    ctx.fillText('▶', x + w - side + 16, y + (bh - 24) / 2);
    ctx.fillRect(x + side, y + 16, RULE, bh - 32);
    ctx.fillRect(x + w - side, y + 16, RULE, bh - 32);
  }
  ctx.setColor('#000000');
  return h;
}

// Floating key over the map, the map app's style: white plate, ink border,
// a drawn icon ('back', 'list', 'close', 'recenter', 'prev', 'next') or text.
var KEY = 72, INSET = 16;

function floatKey(ctx, what, x, y, w, h, filled) {
  h = h || w;
  ctx.setColor(filled ? '#000000' : '#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(x, y, w, h);
  var c = filled ? '#FFFFFF' : '#000000', cx = x + w / 2, cy = y + h / 2;
  ctx.setColor(c); ctx.setLineWidth(4); ctx.setLineCap('butt'); ctx.setLineJoin('miter');
  if (what === 'back' || what === 'prev' || what === 'next') {
    var d = what === 'next' ? 1 : -1;
    ctx.strokePolyline([cx - d * 6, cy - 14, cx + d * 8, cy, cx - d * 6, cy + 14], false);
  } else if (what === 'list') {
    for (var i = -1; i <= 1; i++) ctx.fillRect(cx - 16, cy + i * 10 - 2, 32, 4);
  } else if (what === 'close') {
    ctx.drawLine(cx - 12, cy - 12, cx + 12, cy + 12); ctx.drawLine(cx + 12, cy - 12, cx - 12, cy + 12);
  } else if (what === 'recenter') {
    ctx.setLineWidth(3); ctx.drawCircle(cx, cy, 12); ctx.fillCircle(cx, cy, 4);
    ctx.fillRect(cx - 2, cy - 22, 4, 8); ctx.fillRect(cx - 2, cy + 14, 4, 8);
    ctx.fillRect(cx - 22, cy - 2, 8, 4); ctx.fillRect(cx + 14, cy - 2, 8, 4);
  } else {
    ctx.setFont(FONT.body, 'bold');
    var m = ctx.measureText(what);
    ctx.fillText(what, cx - m.width / 2, cy - m.height / 2);
  }
  ctx.setLineWidth(1); ctx.setColor('#000000');
}

module.exports = { ROUTE: ROUTE, SUMMARY: SUMMARY, MODES: MODES, STEPS: STEPS, drawMap: drawMap, drawMapAt: drawMapAt,
                   arrow: arrow, modeChips: modeChips, fromTo: fromTo, plate: plate,
                   button: button, banner: banner, pin: pin, floatKey: floatKey, KEY: KEY, INSET: INSET };
