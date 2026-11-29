// Mock "world" for the directions v2 design screens: streets and a route in
// metres, drawn through a camera that rotates the map so your heading points
// up (what heading-up nav does in lib/_maprender.js: rotate every point,
// keep every label upright). Units are US: ft / mi.

var CITY = {
  // [x0, y0, x1, y1, width px, name]; y grows south, x east (metres)
  roads: (function () {
    var r = [];
    for (var x = -900; x <= 900; x += 150) r.push([x, -2000, x, 600, 2, '']);
    for (var y = -2000; y <= 600; y += 110) r.push([-900, y, 900, y, 2, '']);
    r.push([-900, 80, 900, -620, 7, 'Market St']);     // the diagonal arterial
    r.push([300, -2000, 300, 600, 5, 'Valencia St']);
    r.push([-900, 0, 900, 0, 5, 'Mission St']);
    return r;
  })(),
  parks: [[450, -420, 650, -260]],
  route: [[-450, 250], [-450, 0], [300, 0], [300, -900], [450, -900], [450, -1300]],
  dest: { x: 450, y: -1300, name: 'The Chapel' }
};

var HIGHWAY = {
  roads: (function () {
    var r = [];
    for (var x = -12000; x <= 12000; x += 3000) r.push([x, -40000, x + 800, 8000, 2, '']);
    for (var y = -40000; y <= 8000; y += 2600) r.push([-14000, y, 14000, y + 500, 2, '']);
    r.push([-1500, 8000, -400, -9000, 9, 'I-80 W']);
    r.push([-400, -9000, -3200, -20000, 9, 'I-80 W']);
    r.push([-3200, -20000, -3000, -40000, 9, '']);
    r.push([-900, -14000, 6000, -15500, 5, 'Ashby Ave']);
    return r;
  })(),
  parks: [[2000, -30000, 9000, -24000]],
  route: [[-1500, 8000], [-400, -9000], [-1800, -14500], [3000, -15000], [6000, -15500]],
  dest: { x: 6000, y: -15500, name: 'Berkeley' }
};

// Point along the route t = index + fraction, with its heading (radians,
// 0 = north, clockwise).
function along(route, t) {
  var i = Math.min(Math.floor(t), route.length - 2), f = t - i, a = route[i], b = route[i + 1];
  return { x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f,
           head: Math.atan2(b[0] - a[0], -(b[1] - a[1])) };
}

// cam: {x, y} metres at screen (ax, ay), mpp metres per px, rot = heading up.
function project(cam) {
  var c = Math.cos(-cam.rot), s = Math.sin(-cam.rot);
  return function (x, y) {
    var dx = (x - cam.x) / cam.mpp, dy = (y - cam.y) / cam.mpp;
    return [cam.ax + dx * c - dy * s, cam.ay + dx * s + dy * c];
  };
}

function draw(ctx, view, world, cam, opts) {
  opts = opts || {};
  var P = project(cam);
  ctx.save();
  ctx.clip(view.x, view.y, view.w, view.h);
  ctx.setColor('#FFFFFF'); ctx.fillRect(view.x, view.y, view.w, view.h);
  ctx.setColor('#E2E2E2');
  world.parks.forEach(function (p) {
    var a = P(p[0], p[1]), b = P(p[2], p[1]), c = P(p[2], p[3]), d = P(p[0], p[3]);
    ctx.fillPolygon([a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1]]);
  });
  ctx.setLineCap('round');
  var named = [];
  world.roads.forEach(function (r) {
    var a = P(r[0], r[1]), b = P(r[2], r[3]);
    ctx.setColor(r[4] > 2 ? '#000000' : '#B8B8B8');
    ctx.setLineWidth(r[4]);
    ctx.drawLine(a[0], a[1], b[0], b[1]);
    if (r[4] > 2) { ctx.setColor('#FFFFFF'); ctx.setLineWidth(r[4] - 4 > 0 ? r[4] - 4 : 0);
      if (r[4] > 4) ctx.drawLine(a[0], a[1], b[0], b[1]); }
    if (r[5]) named.push([r[5], a, b]);
  });
  ctx.setLineWidth(1);

  // Route: gray behind you, ink ahead.
  var rt = world.route, t = opts.progress || 0, me = along(rt, t);
  var behind = [], ahead = [];
  for (var i = 0; i <= Math.floor(t); i++) { var q = P(rt[i][0], rt[i][1]); behind.push(q[0], q[1]); }
  var m = P(me.x, me.y); behind.push(m[0], m[1]); ahead.push(m[0], m[1]);
  for (var j = Math.floor(t) + 1; j < rt.length; j++) { var q2 = P(rt[j][0], rt[j][1]); ahead.push(q2[0], q2[1]); }
  ctx.setLineJoin('round');
  if (behind.length >= 4) {
    ctx.setColor('#FFFFFF'); ctx.setLineWidth(16); ctx.strokePolyline(behind, false);
    ctx.setColor('#9A9A9A'); ctx.setLineWidth(8); ctx.strokePolyline(behind, false);
  }
  ctx.setColor('#FFFFFF'); ctx.setLineWidth(16); ctx.strokePolyline(ahead, false);
  ctx.setColor('#000000'); ctx.setLineWidth(10); ctx.strokePolyline(ahead, false);
  ctx.setLineWidth(1);

  // Labels stay upright: placed at the rotated midpoint of the visible part.
  ctx.setFont(FONT.small, 'bold');
  named.forEach(function (n) {
    var mx = (n[1][0] + n[2][0]) / 2, my = (n[1][1] + n[2][1]) / 2;
    var cx = Math.max(view.x + 10, Math.min(view.x + view.w - 90, mx));
    var cy = n[1][1] + (n[2][1] - n[1][1]) * (n[2][0] !== n[1][0] ? (cx - n[1][0]) / (n[2][0] - n[1][0]) : 0.5);
    if (cy < view.y + 20 || cy > view.y + view.h - 20) { cx = mx; cy = my; }
    var tm = ctx.measureText(n[0]);
    ctx.setColor('#FFFFFF'); ctx.fillRect(cx - 3, cy - tm.height / 2 - 2, tm.width + 6, tm.height + 4);
    ctx.setColor('#000000'); ctx.fillText(n[0], cx, cy - tm.height / 2);
  });

  var d = P(world.dest.x, world.dest.y);
  pin(ctx, d[0], d[1]);
  if (opts.offRoute) { m = [m[0] + 46, m[1] + 10]; }
  you(ctx, m[0], m[1], (opts.youRot != null ? opts.youRot : me.head - cam.rot));
  ctx.restore();
  return { you: m, dest: d };
}

function pin(ctx, x, y) {
  var cy = y - 18;
  ctx.setColor('#FFFFFF'); ctx.fillCircle(x, cy, 14);
  ctx.setColor('#000000'); ctx.fillCircle(x, cy, 11);
  ctx.fillPolygon([x - 8, cy + 5, x + 8, cy + 5, x, y]);
  ctx.setColor('#FFFFFF'); ctx.fillCircle(x, cy, 4);
  ctx.setColor('#000000');
}

// You: arrowhead, rot 0 = pointing up.
function you(ctx, x, y, rot) {
  var s = 18, th = rot - Math.PI / 2;
  function pt(r, a) { return [x + Math.cos(th + a) * r, y + Math.sin(th + a) * r]; }
  ctx.setColor('#FFFFFF'); ctx.fillCircle(x, y, s + 6);
  ctx.setColor('#000000'); ctx.setLineWidth(3); ctx.drawCircle(x, y, s + 6); ctx.setLineWidth(1);
  var t = pt(s, 0), l = pt(s, 2.5), m = pt(s * 0.35, Math.PI), r = pt(s, -2.5);
  ctx.fillPolygon([t[0], t[1], l[0], l[1], m[0], m[1], r[0], r[1]]);
}

// Compass key: N on a needle rotated to where north is on screen.
function compass(ctx, x, y, s, rot) {
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, s, s);
  ctx.setColor('#000000'); ctx.setLineWidth(RULE); ctx.strokeRect(x, y, s, s); ctx.setLineWidth(1);
  var cx = x + s / 2, cy = y + s / 2, r = s * 0.34, a = -rot - Math.PI / 2;
  var tip = [cx + Math.cos(a) * r, cy + Math.sin(a) * r], tail = [cx - Math.cos(a) * r, cy - Math.sin(a) * r];
  var w = [Math.cos(a + Math.PI / 2) * 7, Math.sin(a + Math.PI / 2) * 7];
  ctx.fillPolygon([tip[0], tip[1], cx + w[0], cy + w[1], cx - w[0], cy - w[1]]);
  ctx.setLineWidth(2);
  ctx.strokePolyline([tail[0], tail[1], cx + w[0], cy + w[1], cx - w[0], cy - w[1], tail[0], tail[1]], false);
  ctx.setLineWidth(1);
  ctx.setFont(FONT.small, 'bold');
  var nx = cx + Math.cos(a) * (r + 2), ny = cy + Math.sin(a) * (r + 2);
  var tm = ctx.measureText('N');
  ctx.setColor('#FFFFFF'); ctx.fillCircle(nx, ny, 9);
  ctx.setColor('#000000'); ctx.fillText('N', nx - tm.width / 2, ny - tm.height / 2);
}

module.exports = { CITY: CITY, HIGHWAY: HIGHWAY, along: along, draw: draw, compass: compass, pin: pin, you: you };
