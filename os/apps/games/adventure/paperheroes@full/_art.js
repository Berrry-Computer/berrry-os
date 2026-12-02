// Paper Heroes art: creature silhouettes, terrain and map pieces, all as
// polygons in a unit box so they scale with the hex size. Two styles:
//   'cut'  — cut-paper: white shapes, black outline, solid offset shadow
//   'ink'  — woodcut: solid black shapes, terrain hexes filled black
// Every draw takes (ctx, cx, cy, s) where s is the box size in px.

// Unit-box polygons (0..1 coords), drawn mirrored for the enemy side.
var SIL = {
  // paper soldier holding a blade up
  cut: [[0.38,0.30, 0.62,0.30, 0.66,0.62, 0.60,0.62, 0.58,0.92, 0.52,0.92, 0.50,0.66, 0.48,0.92, 0.42,0.92, 0.40,0.62, 0.34,0.62],
        [0.66,0.36, 0.72,0.36, 0.78,0.06, 0.72,0.04]],
  // hooded archer + bow (bow is a stroked arc, see drawCreature)
  arch: [[0.40,0.30, 0.58,0.30, 0.62,0.62, 0.58,0.92, 0.50,0.92, 0.48,0.66, 0.44,0.92, 0.36,0.92, 0.38,0.62, 0.34,0.44]],
  // blocky card golem: stacked cards
  golem: [[0.26,0.28, 0.74,0.28, 0.80,0.62, 0.70,0.62, 0.68,0.92, 0.56,0.92, 0.54,0.68, 0.46,0.68, 0.44,0.92, 0.32,0.92, 0.30,0.62, 0.20,0.62],
          [0.36,0.08, 0.64,0.08, 0.64,0.28, 0.36,0.28]],
  // wolf in profile, facing right
  wolf: [[0.08,0.46, 0.20,0.40, 0.56,0.40, 0.68,0.26, 0.72,0.14, 0.78,0.24, 0.92,0.32, 0.94,0.40, 0.78,0.44,
          0.74,0.56, 0.76,0.88, 0.68,0.88, 0.64,0.62, 0.36,0.62, 0.30,0.88, 0.22,0.88, 0.24,0.58, 0.14,0.56]],
  // robed mage, pointed hat, staff
  mage: [[0.50,0.02, 0.62,0.30, 0.56,0.30, 0.70,0.92, 0.30,0.92, 0.44,0.30, 0.38,0.30],
         [0.76,0.10, 0.80,0.10, 0.80,0.92, 0.76,0.92]],
  // dragon: body, raised wing, tail
  dragon: [[0.06,0.80, 0.30,0.66, 0.40,0.42, 0.20,0.10, 0.48,0.30, 0.58,0.06, 0.62,0.36, 0.78,0.30, 0.94,0.20,
            0.90,0.34, 0.78,0.44, 0.74,0.70, 0.80,0.92, 0.68,0.92, 0.62,0.74, 0.46,0.74, 0.40,0.92, 0.30,0.92, 0.32,0.76]]
};
var SIL_BY_CID = ['cut', 'arch', 'golem', 'wolf', 'mage', 'dragon'];
// Head circles (cx, cy, r) in the unit box, for the humanoids.
var HEAD = { cut: [0.50, 0.20, 0.10], arch: [0.48, 0.20, 0.11], mage: null, golem: null, wolf: null, dragon: null };

function poly(pts, cx, cy, s, flip, dx, dy) {
  var o = [];
  for (var i = 0; i < pts.length; i += 2) {
    var u = flip ? 1 - pts[i] : pts[i];
    o.push(cx - s / 2 + u * s + (dx || 0), cy - s / 2 + pts[i + 1] * s + (dy || 0));
  }
  return o;
}
function arcLine(ctx, cx, cy, r, a0, a1) {
  var n = 10, px = cx + Math.cos(a0) * r, py = cy + Math.sin(a0) * r;
  for (var i = 1; i <= n; i++) { var a = a0 + (a1 - a0) * i / n, nx = cx + Math.cos(a) * r, ny = cy + Math.sin(a) * r; ctx.drawLine(px, py, nx, ny); px = nx; py = ny; }
}
function outline(ctx, p, lw) {
  ctx.setLineWidth(lw);
  for (var i = 0; i < p.length; i += 2) {
    var j = (i + 2) % p.length; ctx.drawLine(p[i], p[i + 1], p[j], p[j + 1]);
  }
  ctx.setLineWidth(1);
}

// One creature silhouette. side 1 = enemy (mirrored). invert draws white on
// a black background (enemy stacks on a filled hex).
function drawCreature(ctx, cid, cx, cy, s, opt) {
  opt = opt || {};
  var key = SIL_BY_CID[cid] || 'cut', parts = SIL[key], flip = !!opt.flip;
  var style = opt.style || 'cut';
  if (style === 'cut' && s < 40) style = 'ink'; // outlines + shadow turn to mush when tiny
  var fg = opt.invert ? '#FFFFFF' : '#000000', bg = opt.invert ? '#000000' : '#FFFFFF';
  var lw = Math.max(2, Math.round(s / 22));
  var sh = style === 'cut' && !opt.invert ? Math.max(2, Math.round(s / 16)) : 0;
  var head = HEAD[key];
  function hx() { return cx - s / 2 + (flip ? 1 - head[0] : head[0]) * s; }
  if (sh) { // solid offset shadow first: the "cut out and laid on paper" look
    ctx.setColor('#000000');
    for (var i = 0; i < parts.length; i++) ctx.fillPolygon(poly(parts[i], cx, cy, s, flip, sh, sh));
    if (head) ctx.fillCircle(hx() + sh, cy - s / 2 + head[1] * s + sh, head[2] * s);
  }
  for (var j = 0; j < parts.length; j++) {
    var p = poly(parts[j], cx, cy, s, flip);
    if (style === 'cut' && !opt.invert) { ctx.setColor(bg); ctx.fillPolygon(p); ctx.setColor(fg); outline(ctx, p, lw); }
    else { ctx.setColor(fg); ctx.fillPolygon(p); }
  }
  if (head) {
    var hy = cy - s / 2 + head[1] * s, hr = head[2] * s;
    if (style === 'cut' && !opt.invert) { ctx.setColor(bg); ctx.fillCircle(hx(), hy, hr); ctx.setColor(fg); ctx.setLineWidth(lw); ctx.drawCircle(hx(), hy, hr); ctx.setLineWidth(1); }
    else { ctx.setColor(fg); ctx.fillCircle(hx(), hy, hr); }
  }
  ctx.setColor(fg);
  if (key === 'arch') { // bow: arc + string
    var bx = cx - s / 2 + (flip ? 1 - 0.66 : 0.66) * s, by = cy - s / 2 + 0.50 * s, br = 0.30 * s;
    ctx.setLineWidth(lw);
    var a0 = flip ? Math.PI * 0.62 : -Math.PI * 0.38;
    arcLine(ctx, bx, by, br, a0, a0 + Math.PI * 0.76);
    var ex = bx + (flip ? -1 : 1) * Math.cos(Math.PI * 0.38) * br;
    ctx.setLineWidth(1);
    ctx.drawLine(ex, by - Math.sin(Math.PI * 0.38) * br, ex, by + Math.sin(Math.PI * 0.38) * br);
  }
  if (key === 'wolf') { // eye
    ctx.setColor(style === 'cut' && !opt.invert ? fg : bg);
    ctx.fillCircle(cx - s / 2 + (flip ? 1 - 0.80 : 0.80) * s, cy - s / 2 + 0.32 * s, Math.max(1.5, s * 0.03));
  }
  ctx.setColor('#000000');
}

// ── Terrain (inside a hex whose box is x,y,w,h) ─────────────────────────
function pine(ctx, cx, by, h, style) {
  var w = h * 0.62;
  var p = [cx, by - h, cx + w / 2, by - h * 0.18, cx + w * 0.12, by - h * 0.18, cx + w * 0.12, by,
           cx - w * 0.12, by, cx - w * 0.12, by - h * 0.18, cx - w / 2, by - h * 0.18];
  if (style === 'cut') {
    var sh = Math.max(2, Math.round(h / 12));
    ctx.setColor('#000000'); ctx.fillPolygon(p.map(function (v, i) { return v + sh; }));
    ctx.setColor('#FFFFFF'); ctx.fillPolygon(p); ctx.setColor('#000000'); outline(ctx, p, 2);
  } else { ctx.setColor(style === 'ink' ? '#FFFFFF' : '#000000'); ctx.fillPolygon(p); }
}
function drawForest(ctx, x, y, w, h, style) {
  var t = h * 0.42;
  pine(ctx, x + w * 0.32, y + h * 0.58, t, style);
  pine(ctx, x + w * 0.68, y + h * 0.60, t * 0.9, style);
  pine(ctx, x + w * 0.50, y + h * 0.80, t, style);
}
function drawMountain(ctx, x, y, w, h, style) {
  var b = y + h * 0.78;
  var big = [x + w * 0.16, b, x + w * 0.48, y + h * 0.20, x + w * 0.80, b];
  var small = [x + w * 0.50, b, x + w * 0.68, y + h * 0.42, x + w * 0.88, b];
  var cap = [x + w * 0.48, y + h * 0.20, x + w * 0.58, y + h * 0.36, x + w * 0.52, y + h * 0.33, x + w * 0.46, y + h * 0.39, x + w * 0.38, y + h * 0.36];
  if (style === 'cut') {
    var sh = Math.max(2, Math.round(h / 16));
    ctx.setColor('#000000');
    ctx.fillPolygon(small.map(function (v) { return v + sh; })); ctx.fillPolygon(big.map(function (v) { return v + sh; }));
    ctx.setColor('#FFFFFF'); ctx.fillPolygon(small); ctx.setColor('#000000'); outline(ctx, small, 2);
    ctx.setColor('#FFFFFF'); ctx.fillPolygon(big); ctx.setColor('#000000'); outline(ctx, big, 2);
    ctx.fillPolygon(cap);
  } else {
    ctx.setColor('#FFFFFF'); ctx.fillPolygon(small); ctx.fillPolygon(big);
    ctx.setColor('#000000'); ctx.setLineWidth(2);
    ctx.drawLine(x + w * 0.48, y + h * 0.20, x + w * 0.56, b); ctx.setLineWidth(1);
  }
}
function waves(ctx, x, y, w, h, color) {
  ctx.setColor(color); ctx.setLineWidth(2);
  for (var k = 0; k < 3; k++) {
    var wy = y + h * (0.36 + k * 0.16), x0 = x + w * (k === 1 ? 0.30 : 0.20), x1 = x + w * (k === 1 ? 0.80 : 0.70);
    var px = x0, py = wy;
    for (var j = 1; j <= 12; j++) { var nx = x0 + (x1 - x0) * j / 12, ny = wy - Math.sin(j / 12 * Math.PI * 3) * h * 0.04; ctx.drawLine(px, py, nx, ny); px = nx; py = ny; }
  }
  ctx.setLineWidth(1); ctx.setColor('#000000');
}
// Terrain kinds match index.js: 1 tree, 2 rock, 3 water. hexPoly = filled hex outline.
function drawTerrain(ctx, kind, x, y, w, h, hexPoly, style) {
  if (style === 'ink' && kind) { ctx.setColor('#000000'); ctx.fillPolygon(hexPoly); }
  if (kind === 1) drawForest(ctx, x, y, w, h, style);
  else if (kind === 2) drawMountain(ctx, x, y, w, h, style);
  else if (kind === 3) {
    if (style === 'cut') { // light dotted water fill keeps text-free decoration gray-free
      ctx.setColor('#000000');
      for (var r = 0.3; r < 0.8; r += 0.16) for (var c = 0.25; c < 0.8; c += 0.16) ctx.fillRect(x + w * c, y + h * r, 1, 1);
      waves(ctx, x, y, w, h, '#000000');
    } else waves(ctx, x, y, w, h, '#FFFFFF');
  }
}
// Grass tuft decoration, placed deterministically from (c, r).
function drawTuft(ctx, x, y, w, h, c, r) {
  var hsh = (c * 7 + r * 13) % 5;
  if (hsh > 1) return;
  var tx = x + w * (0.3 + hsh * 0.3), ty = y + h * 0.66;
  ctx.setColor('#000000'); ctx.setLineWidth(1);
  ctx.drawLine(tx - 5, ty, tx - 7, ty - 5); ctx.drawLine(tx, ty, tx, ty - 7); ctx.drawLine(tx + 5, ty, tx + 7, ty - 5);
}

// ── Map pieces ──────────────────────────────────────────────────────────
function drawCoins(ctx, cx, cy, s) {
  for (var i = 0; i < 3; i++) {
    var ex = cx - s * 0.16 + i * s * 0.16, ey = cy + s * 0.12 - i * s * 0.12;
    ctx.setColor('#000000'); ctx.fillCircle(ex + 2, ey + 2, s * 0.17);
    ctx.setColor('#FFFFFF'); ctx.fillCircle(ex, ey, s * 0.17);
    ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.drawCircle(ex, ey, s * 0.17); ctx.setLineWidth(1);
    ctx.fillRect(ex - 1, ey - s * 0.08, 2, s * 0.16);
  }
}
function drawChest(ctx, cx, cy, s) {
  var w = s * 0.62, h = s * 0.42, x = cx - w / 2, y = cy - h / 2 + s * 0.06;
  ctx.setColor('#000000'); ctx.fillRect(x + 3, y + 3, w, h);
  ctx.setColor('#FFFFFF'); ctx.fillRect(x, y, w, h);
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.strokeRect(x, y, w, h);
  ctx.setColor("#FFFFFF"); ctx.fillPolygon([x, y, x + w * 0.15, y - h * 0.28, x + w * 0.5, y - h * 0.38, x + w * 0.85, y - h * 0.28, x + w, y]);
  ctx.setColor("#000000"); outline(ctx, [x, y, x + w * 0.15, y - h * 0.28, x + w * 0.5, y - h * 0.38, x + w * 0.85, y - h * 0.28, x + w, y], 2); ctx.setLineWidth(2);
  ctx.drawLine(x, y + h * 0.35, x + w, y + h * 0.35); ctx.setLineWidth(1);
  ctx.fillRect(cx - s * 0.05, y + h * 0.25, s * 0.10, h * 0.25);
}
function drawMine(ctx, cx, cy, s, owned) {
  var w = s * 0.7, b = cy + s * 0.28;
  var hill = [cx - w / 2, b, cx - w * 0.2, cy - s * 0.22, cx + w * 0.2, cy - s * 0.22, cx + w / 2, b];
  ctx.setColor('#000000'); ctx.fillPolygon(hill);
  ctx.setColor('#FFFFFF');
  ctx.fillPolygon([cx - s * 0.12, b, cx - s * 0.12, cy - s * 0.02, cx, cy - s * 0.10, cx + s * 0.12, cy - s * 0.02, cx + s * 0.12, b]);
  ctx.setColor('#000000');
  if (owned) { // pennant on the hill
    ctx.setLineWidth(2); ctx.drawLine(cx + w * 0.18, cy - s * 0.22, cx + w * 0.18, cy - s * 0.48); ctx.setLineWidth(1);
    ctx.fillPolygon([cx + w * 0.18, cy - s * 0.48, cx + w * 0.18 + s * 0.18, cy - s * 0.41, cx + w * 0.18, cy - s * 0.34]);
  }
}
function drawKeep(ctx, cx, cy, s, enemy) {
  var bw = s * 0.62, bh = s * 0.44, bx = cx - bw / 2, by = cy - bh / 2 + s * 0.12;
  var tw = bw * 0.28, th = s * 0.66;
  var shape = [bx, by + bh, bx, by - s * 0.06, bx + tw * 0.33, by - s * 0.06, bx + tw * 0.33, by - s * 0.14, bx + tw * 0.66, by - s * 0.14,
               bx + tw * 0.66, by - s * 0.06, bx + tw, by - s * 0.06, bx + tw, by + bh - th,
               bx + tw + (bw - 2 * tw) / 2, by + bh - th - s * 0.12, bx + bw - tw, by + bh - th,
               bx + bw - tw, by - s * 0.06, bx + bw - tw * 0.66, by - s * 0.06, bx + bw - tw * 0.66, by - s * 0.14,
               bx + bw - tw * 0.33, by - s * 0.14, bx + bw - tw * 0.33, by - s * 0.06, bx + bw, by - s * 0.06, bx + bw, by + bh];
  var ksh = Math.max(3, Math.round(s / 20));
  ctx.setColor('#000000'); ctx.fillPolygon(shape.map(function (v) { return v + ksh; }));
  ctx.setColor(enemy ? '#000000' : '#FFFFFF'); ctx.fillPolygon(shape);
  ctx.setColor('#000000'); outline(ctx, shape, Math.max(2, Math.round(s / 30)));
  ctx.setColor(enemy ? '#FFFFFF' : '#000000');
  var dw = bw * 0.2; // arched door
  ctx.fillRect(cx - dw / 2, by + bh - bh * 0.42, dw, bh * 0.42);
  ctx.fillCircle(cx, by + bh - bh * 0.42, dw / 2);
  ctx.setColor('#000000');
  var px = bx + tw + (bw - 2 * tw) / 2, py = by + bh - th - s * 0.12;
  ctx.setLineWidth(2); ctx.drawLine(px, py, px, py - s * 0.2); ctx.setLineWidth(1);
  ctx.fillPolygon([px, py - s * 0.2, px + s * 0.2, py - s * 0.14, px, py - s * 0.08]);
}
function drawHero(ctx, cx, cy, s, color) {
  // mounted knight banner-bearer: horse body + rider + banner
  var u = function (a, b) { return [cx - s / 2 + a * s, cy - s / 2 + b * s]; };
  var horse = [0.18,0.52, 0.30,0.46, 0.64,0.46, 0.72,0.34, 0.80,0.30, 0.88,0.40, 0.80,0.46, 0.78,0.60,
               0.76,0.90, 0.68,0.90, 0.66,0.66, 0.36,0.66, 0.32,0.90, 0.24,0.90, 0.26,0.62, 0.14,0.66];
  var rider = [0.40,0.46, 0.44,0.24, 0.56,0.24, 0.58,0.46];
  function P(a) { var o = []; for (var i = 0; i < a.length; i += 2) { var q = u(a[i], a[i + 1]); o.push(q[0], q[1]); } return o; }
  ctx.setColor(color || '#000000'); ctx.fillPolygon(P(horse)); ctx.fillPolygon(P(rider));
  var hd = u(0.50, 0.16); ctx.fillCircle(hd[0], hd[1], s * 0.08);
  var p0 = u(0.36, 0.60), p1 = u(0.36, 0.0);
  ctx.setLineWidth(2); ctx.drawLine(p0[0], p0[1], p1[0], p1[1]); ctx.setLineWidth(1);
  var f = P([0.36,0.0, 0.10,0.06, 0.18,0.10, 0.10,0.16, 0.36,0.16]);
  ctx.fillPolygon(f);
  ctx.setColor('#000000');
}

module.exports = {
  drawCreature: drawCreature, drawTerrain: drawTerrain, drawTuft: drawTuft,
  drawCoins: drawCoins, drawChest: drawChest, drawMine: drawMine,
  drawKeep: drawKeep, drawHero: drawHero
};

// ── Small stat icons for the header (box s, top-left x,y) ────────────────
function drawStatIcon(ctx, kind, x, y, s) {
  var cx = x + s / 2, cy = y + s / 2, r = s / 2;
  ctx.setColor('#000000');
  if (kind === 'day') { // sun: disc + 8 rays
    ctx.fillCircle(cx, cy, r * 0.42);
    ctx.setLineWidth(2);
    for (var i = 0; i < 8; i++) { var a = i * Math.PI / 4; ctx.drawLine(cx + Math.cos(a) * r * 0.62, cy + Math.sin(a) * r * 0.62, cx + Math.cos(a) * r * 0.95, cy + Math.sin(a) * r * 0.95); }
    ctx.setLineWidth(1);
  } else if (kind === 'moves') { // boot
    ctx.fillPolygon([x + s * 0.30, y + s * 0.08, x + s * 0.58, y + s * 0.08, x + s * 0.58, y + s * 0.56, x + s * 0.92, y + s * 0.70,
                     x + s * 0.92, y + s * 0.92, x + s * 0.24, y + s * 0.92, x + s * 0.30, y + s * 0.56]);
  } else if (kind === 'gold') { // coin
    ctx.fillCircle(cx, cy, r * 0.88); ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, r * 0.62);
    ctx.setColor('#000000'); ctx.fillRect(cx - Math.max(1, s * 0.07), cy - r * 0.4, Math.max(2, s * 0.14), r * 0.8);
  } else if (kind === 'army') { // pennant on pole
    ctx.fillRect(x + s * 0.18, y + s * 0.06, Math.max(2, s * 0.1), s * 0.88);
    ctx.fillPolygon([x + s * 0.26, y + s * 0.08, x + s * 0.92, y + s * 0.26, x + s * 0.26, y + s * 0.48]);
  } else if (kind === 'level') { // 5-point star
    var p = [];
    for (var k = 0; k < 10; k++) { var ang = -Math.PI / 2 + k * Math.PI / 5, rr = k & 1 ? r * 0.42 : r * 0.98; p.push(cx + Math.cos(ang) * rr, cy + Math.sin(ang) * rr); }
    ctx.fillPolygon(p);
  } else if (kind === 'mana') { // drop
    ctx.fillCircle(cx, cy + r * 0.25, r * 0.6);
    ctx.fillPolygon([cx, y + s * 0.04, cx + r * 0.56, cy + r * 0.12, cx - r * 0.56, cy + r * 0.12]);
  } else if (kind === 'round') { // crossed swords
    ctx.setLineWidth(Math.max(2, Math.round(s / 9)));
    ctx.drawLine(x + s * 0.12, y + s * 0.12, x + s * 0.88, y + s * 0.88); ctx.drawLine(x + s * 0.88, y + s * 0.12, x + s * 0.12, y + s * 0.88);
    ctx.setLineWidth(1);
    ctx.fillRect(x + s * 0.06, y + s * 0.62, s * 0.3, Math.max(2, s * 0.1)); ctx.fillRect(x + s * 0.64, y + s * 0.62, s * 0.3, Math.max(2, s * 0.1));
  }
}
// Waymarker shrine: obelisk on a plinth.
function drawShrine(ctx, cx, cy, s, used) {
  var sh = Math.max(2, Math.round(s / 16));
  var ob = [cx - s * 0.12, cy + s * 0.26, cx - s * 0.08, cy - s * 0.24, cx, cy - s * 0.36, cx + s * 0.08, cy - s * 0.24, cx + s * 0.12, cy + s * 0.26];
  ctx.setColor('#000000'); ctx.fillPolygon(ob.map(function (v) { return v + sh; }));
  ctx.setColor(used ? '#000000' : '#FFFFFF'); ctx.fillPolygon(ob);
  ctx.setColor('#000000'); outline(ctx, ob, 2);
  ctx.fillRect(cx - s * 0.24, cy + s * 0.26, s * 0.48, Math.max(3, s * 0.08));
  if (!used) { ctx.fillCircle(cx, cy - s * 0.06, Math.max(2, s * 0.05)); }
}
module.exports.drawStatIcon = drawStatIcon;
module.exports.drawShrine = drawShrine;

// Artifact icons in a box (x,y,s), cut-paper: white shape, black outline, shadow.
function drawArtifact(ctx, id, x, y, s) {
  var u = function (pts) { var o = []; for (var i = 0; i < pts.length; i += 2) o.push(x + pts[i] * s, y + pts[i + 1] * s); return o; };
  var P;
  if (id === 'boots') P = u([0.30,0.10, 0.56,0.10, 0.56,0.56, 0.90,0.68, 0.90,0.90, 0.22,0.90, 0.30,0.56]);
  else if (id === 'crown') P = u([0.12,0.78, 0.12,0.30, 0.32,0.52, 0.50,0.18, 0.68,0.52, 0.88,0.30, 0.88,0.78]);
  else if (id === 'ink') P = u([0.38,0.10, 0.62,0.10, 0.62,0.30, 0.84,0.48, 0.84,0.90, 0.16,0.90, 0.16,0.48, 0.38,0.30]);
  else if (id === 'sword') P = u([0.46,0.06, 0.54,0.06, 0.56,0.62, 0.74,0.62, 0.74,0.70, 0.56,0.70, 0.56,0.92, 0.44,0.92, 0.44,0.70, 0.26,0.70, 0.26,0.62, 0.44,0.62]);
  else if (id === 'shield') P = u([0.16,0.12, 0.84,0.12, 0.84,0.50, 0.50,0.92, 0.16,0.50]);
  var sh = Math.max(2, Math.round(s / 16)), lw = Math.max(2, Math.round(s / 22));
  if (id === 'lens') {
    var cx = x + s * 0.42, cy = y + s * 0.42, r = s * 0.28;
    ctx.setColor('#000000'); ctx.setLineWidth(Math.max(3, Math.round(s / 10)));
    ctx.drawLine(cx + r * 0.7, cy + r * 0.7, x + s * 0.88, y + s * 0.88); ctx.setLineWidth(1);
    ctx.fillCircle(cx + sh, cy + sh, r);
    ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy, r);
    ctx.setColor('#000000'); ctx.setLineWidth(lw); ctx.drawCircle(cx, cy, r); ctx.setLineWidth(1);
    ctx.drawLine(cx - r * 0.4, cy - r * 0.1, cx - r * 0.1, cy - r * 0.4);
    return;
  }
  if (!P) return;
  ctx.setColor('#000000'); ctx.fillPolygon(P.map(function (v) { return v + sh; }));
  ctx.setColor('#FFFFFF'); ctx.fillPolygon(P);
  ctx.setColor('#000000'); outline(ctx, P, lw);
  if (id === 'ink') ctx.fillRect(x + s * 0.16, y + s * 0.66, s * 0.68, s * 0.24);
  if (id === 'crown') { ctx.fillCircle(x + s * 0.5, y + s * 0.62, s * 0.06); }
  if (id === 'shield') ctx.fillRect(x + s * 0.47, y + s * 0.16, s * 0.06, s * 0.6);
}
module.exports.drawArtifact = drawArtifact;

// ── Biomes ──────────────────────────────────────────────────────────────
// meadow | snow | desert | swamp | badlands. Ground texture, then terrain
// pieces swap per biome (pine/round trees, snowy pines, cacti, reeds, dead
// trees; peaks, snowy peaks, mesas; lakes, ice, oasis, bog).
function hsh(c, r, k) { return ((c * 73856093) ^ (r * 19349663) ^ (k * 83492791)) >>> 0; }
function drawGround(ctx, biome, x, y, w, h, c, r) {
  var v = hsh(c, r, 1) % 7, cx = x + w / 2, cy = y + h / 2;
  ctx.setColor('#000000'); ctx.setLineWidth(1);
  if (biome === 'snow') {
    for (var i = 0; i < 4; i++) { var px = x + w * (0.22 + ((hsh(c, r, i) % 60) / 100)), py = y + h * (0.28 + ((hsh(c, r, i + 9) % 46) / 100)); ctx.fillRect(px, py, 2, 2); }
  } else if (biome === 'desert') {
    if (v < 4) for (var d = 0; d < 2; d++) { var dy = y + h * (0.45 + d * 0.2), dx = x + w * (0.22 + d * 0.16); arcLine(ctx, dx + w * 0.16, dy + h * 0.1, w * 0.18, Math.PI * 1.15, Math.PI * 1.85); }
  } else if (biome === 'swamp') {
    for (var s2 = 0; s2 < 3; s2++) { var sy = y + h * (0.4 + s2 * 0.14), sx = x + w * (0.25 + (s2 & 1) * 0.12); ctx.drawLine(sx, sy, sx + w * 0.3, sy); }
    if (v < 3) { var rx = x + w * 0.7, ry = y + h * 0.66; ctx.drawLine(rx, ry, rx - 2, ry - 10); ctx.drawLine(rx + 3, ry, rx + 4, ry - 12); ctx.fillRect(rx + 2, ry - 15, 3, 6); }
  } else if (biome === 'badlands') {
    if (v < 4) { ctx.drawLine(cx - w * 0.2, cy, cx - w * 0.05, cy + h * 0.06); ctx.drawLine(cx - w * 0.05, cy + h * 0.06, cx + w * 0.04, cy - h * 0.04); ctx.drawLine(cx + w * 0.04, cy - h * 0.04, cx + w * 0.2, cy + h * 0.02); }
  } else { // meadow: tufts and the odd flower
    if (v < 2) { var tx = x + w * (0.3 + v * 0.3), ty = y + h * 0.66; ctx.drawLine(tx - 5, ty, tx - 7, ty - 5); ctx.drawLine(tx, ty, tx, ty - 7); ctx.drawLine(tx + 5, ty, tx + 7, ty - 5); }
    else if (v === 2) { var fx = x + w * 0.62, fy = y + h * 0.42; ctx.drawLine(fx, fy, fx, fy + 8); ctx.fillCircle(fx, fy, 3); ctx.setColor('#FFFFFF'); ctx.fillCircle(fx, fy, 1); ctx.setColor('#000000'); }
  }
}
function roundTree(ctx, cx, by, h) {
  var r = h * 0.3, sh = Math.max(2, Math.round(h / 12));
  ctx.setColor('#000000'); ctx.fillRect(cx - h * 0.05, by - h * 0.4, h * 0.1, h * 0.4);
  ctx.fillCircle(cx + sh, by - h * 0.62 + sh, r);
  ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, by - h * 0.62, r);
  ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.drawCircle(cx, by - h * 0.62, r); ctx.setLineWidth(1);
  ctx.drawLine(cx - r * 0.4, by - h * 0.6, cx - r * 0.1, by - h * 0.72);
}
function cactus(ctx, cx, by, h) {
  var w = h * 0.16, sh = Math.max(2, Math.round(h / 14));
  var P = [cx - w / 2, by, cx - w / 2, by - h * 0.9, cx + w / 2, by - h * 0.9, cx + w / 2, by - h * 0.55, cx + w * 1.6, by - h * 0.55,
           cx + w * 1.6, by - h * 0.78, cx + w * 2.4, by - h * 0.78, cx + w * 2.4, by - h * 0.42, cx + w / 2, by - h * 0.42, cx + w / 2, by];
  ctx.setColor('#000000'); ctx.fillPolygon(P.map(function (v) { return v + sh; }));
  ctx.setColor('#FFFFFF'); ctx.fillPolygon(P); ctx.setColor('#000000'); outline(ctx, P, 2);
}
function reed(ctx, cx, by, h) {
  ctx.setColor('#000000'); ctx.setLineWidth(2);
  for (var i = -1; i <= 1; i++) { ctx.drawLine(cx + i * h * 0.12, by, cx + i * h * 0.2, by - h * (0.7 + (i === 0 ? 0.2 : 0))); }
  ctx.setLineWidth(1);
  ctx.fillRect(cx - h * 0.04, by - h * 0.95, h * 0.08, h * 0.22);
}
function deadTree(ctx, cx, by, h) {
  ctx.setColor('#000000'); ctx.setLineWidth(Math.max(2, Math.round(h / 12)));
  ctx.drawLine(cx, by, cx, by - h * 0.75);
  ctx.drawLine(cx, by - h * 0.45, cx - h * 0.25, by - h * 0.7); ctx.drawLine(cx, by - h * 0.55, cx + h * 0.22, by - h * 0.85);
  ctx.drawLine(cx - h * 0.12, by - h * 0.58, cx - h * 0.1, by - h * 0.8);
  ctx.setLineWidth(1);
}
function snowPine(ctx, cx, by, h) {
  var w = h * 0.62;
  var p = [cx, by - h, cx + w / 2, by - h * 0.18, cx - w / 2, by - h * 0.18];
  var sh = Math.max(2, Math.round(h / 12));
  ctx.setColor('#000000'); ctx.fillPolygon(p.map(function (v) { return v + sh; }));
  ctx.fillPolygon(p);
  ctx.setColor('#FFFFFF'); // snow bands
  ctx.fillPolygon([cx, by - h, cx + w * 0.18, by - h * 0.7, cx - w * 0.18, by - h * 0.7]);
  ctx.fillPolygon([cx - w * 0.3, by - h * 0.45, cx + w * 0.3, by - h * 0.45, cx + w * 0.36, by - h * 0.38, cx - w * 0.36, by - h * 0.38]);
  ctx.setColor('#000000'); ctx.fillRect(cx - w * 0.08, by - h * 0.18, w * 0.16, h * 0.18);
}
function mesa(ctx, x, y, w, h) {
  var b = y + h * 0.76, P = [x + w * 0.12, b, x + w * 0.26, y + h * 0.36, x + w * 0.74, y + h * 0.36, x + w * 0.88, b];
  var sh = Math.max(2, Math.round(h / 16));
  ctx.setColor('#000000'); ctx.fillPolygon(P.map(function (v) { return v + sh; }));
  ctx.setColor('#FFFFFF'); ctx.fillPolygon(P); ctx.setColor('#000000'); outline(ctx, P, 2);
  for (var i = 0; i < 2; i++) ctx.drawLine(x + w * (0.22 + i * 0.04), y + h * (0.5 + i * 0.12), x + w * (0.78 - i * 0.04), y + h * (0.5 + i * 0.12));
}
// Biome-aware terrain. Falls back to drawTerrain for meadow.
function drawBiomeTerrain(ctx, biome, kind, x, y, w, h, hexPoly, c, r) {
  var t = h * 0.42, v = hsh(c, r, 3) % 2;
  if (kind === 1) {
    if (biome === 'snow') { snowPine(ctx, x + w * 0.34, y + h * 0.6, t); snowPine(ctx, x + w * 0.66, y + h * 0.62, t * 0.9); snowPine(ctx, x + w * 0.5, y + h * 0.82, t); return; }
    if (biome === 'desert') { cactus(ctx, x + w * 0.36, y + h * 0.78, h * 0.5); cactus(ctx, x + w * 0.62, y + h * 0.7, h * 0.36); return; }
    if (biome === 'swamp') { reed(ctx, x + w * 0.3, y + h * 0.72, h * 0.4); deadTree(ctx, x + w * 0.62, y + h * 0.8, h * 0.56); return; }
    if (biome === 'badlands') { deadTree(ctx, x + w * 0.4, y + h * 0.8, h * 0.6); deadTree(ctx, x + w * 0.68, y + h * 0.74, h * 0.42); return; }
    if (v) { roundTree(ctx, x + w * 0.34, y + h * 0.66, t * 1.1); roundTree(ctx, x + w * 0.64, y + h * 0.82, t * 1.1); return; }
  }
  if (kind === 2) {
    if (biome === 'desert' || biome === 'badlands') { mesa(ctx, x, y, w, h); return; }
    if (biome === 'snow') { drawMountain(ctx, x, y, w, h, 'cut'); ctx.setColor('#000000');
      ctx.fillPolygon([x + w * 0.48, y + h * 0.20, x + w * 0.62, y + h * 0.44, x + w * 0.34, y + h * 0.44]);
      ctx.setColor('#FFFFFF'); ctx.fillPolygon([x + w * 0.48, y + h * 0.24, x + w * 0.58, y + h * 0.42, x + w * 0.38, y + h * 0.42]); ctx.setColor('#000000'); return; }
  }
  if (kind === 3) {
    if (biome === 'snow') { // ice: white with crack lines
      ctx.setColor('#000000'); ctx.setLineWidth(1);
      ctx.drawLine(x + w * 0.3, y + h * 0.4, x + w * 0.5, y + h * 0.5); ctx.drawLine(x + w * 0.5, y + h * 0.5, x + w * 0.46, y + h * 0.7);
      ctx.drawLine(x + w * 0.5, y + h * 0.5, x + w * 0.72, y + h * 0.44); return;
    }
    if (biome === 'swamp') { // bog: dense horizontal hatch
      ctx.setColor('#000000');
      for (var k = 0.3; k < 0.75; k += 0.08) ctx.drawLine(x + w * 0.18, y + h * k, x + w * 0.82, y + h * k);
      return;
    }
  }
  drawTerrain(ctx, kind, x, y, w, h, hexPoly, 'cut');
}

// ── Landmarks (decor props, no gameplay) ─────────────────────────────────
function shadowPoly(ctx, P, s, fill) {
  var sh = Math.max(2, Math.round(s / 18));
  ctx.setColor('#000000'); ctx.fillPolygon(P.map(function (v) { return v + sh; }));
  ctx.setColor(fill || '#FFFFFF'); ctx.fillPolygon(P); ctx.setColor('#000000'); outline(ctx, P, Math.max(2, Math.round(s / 26)));
}
function drawLandmark(ctx, kind, cx, cy, s) {
  var u = function (pts) { var o = []; for (var i = 0; i < pts.length; i += 2) o.push(cx + (pts[i] - 0.5) * s, cy + (pts[i + 1] - 0.5) * s); return o; };
  if (kind === 'house') {
    shadowPoly(ctx, u([0.2,0.9, 0.2,0.5, 0.5,0.22, 0.8,0.5, 0.8,0.9]), s);
    ctx.fillPolygon(u([0.14,0.52, 0.5,0.18, 0.86,0.52, 0.8,0.56, 0.5,0.28, 0.2,0.56]));
    ctx.fillRect(cx - s * 0.06, cy + s * 0.15, s * 0.12, s * 0.25);
  } else if (kind === 'windmill') {
    shadowPoly(ctx, u([0.36,0.92, 0.42,0.42, 0.58,0.42, 0.64,0.92]), s);
    var hx = cx, hy = cy - s * 0.1; ctx.setLineWidth(Math.max(2, Math.round(s / 18)));
    for (var a = 0; a < 4; a++) { var ang = Math.PI / 4 + a * Math.PI / 2; ctx.drawLine(hx, hy, hx + Math.cos(ang) * s * 0.4, hy + Math.sin(ang) * s * 0.4); }
    ctx.setLineWidth(1); ctx.fillCircle(hx, hy, s * 0.05);
  } else if (kind === 'ruins') {
    shadowPoly(ctx, u([0.18,0.9, 0.18,0.34, 0.3,0.34, 0.3,0.9]), s);
    shadowPoly(ctx, u([0.44,0.9, 0.44,0.5, 0.52,0.44, 0.56,0.52, 0.56,0.9]), s);
    shadowPoly(ctx, u([0.7,0.9, 0.7,0.62, 0.82,0.62, 0.82,0.9]), s);
    ctx.fillRect(cx - s * 0.36, cy + s * 0.38, s * 0.72, Math.max(2, s * 0.04));
  } else if (kind === 'stones') {
    shadowPoly(ctx, u([0.16,0.86, 0.18,0.46, 0.3,0.42, 0.32,0.86]), s);
    shadowPoly(ctx, u([0.42,0.86, 0.42,0.32, 0.58,0.32, 0.58,0.86]), s);
    shadowPoly(ctx, u([0.68,0.86, 0.7,0.5, 0.82,0.48, 0.84,0.86]), s);
    ctx.fillRect(cx - s * 0.1, cy - s * 0.2, s * 0.2, s * 0.06);
  } else if (kind === 'sign') {
    ctx.fillRect(cx - s * 0.03, cy - s * 0.3, s * 0.06, s * 0.7);
    shadowPoly(ctx, u([0.24,0.24, 0.66,0.24, 0.76,0.32, 0.66,0.4, 0.24,0.4]), s);
    shadowPoly(ctx, u([0.76,0.46, 0.34,0.46, 0.24,0.54, 0.34,0.62, 0.76,0.62]), s);
  } else if (kind === 'bones') {
    ctx.setLineWidth(Math.max(2, Math.round(s / 14)));
    ctx.drawLine(cx - s * 0.3, cy + s * 0.2, cx + s * 0.3, cy - s * 0.05); ctx.drawLine(cx - s * 0.25, cy - s * 0.05, cx + s * 0.25, cy + s * 0.25);
    ctx.setLineWidth(1);
    shadowPoly(ctx, u([0.32,0.36, 0.5,0.18, 0.68,0.36, 0.62,0.5, 0.38,0.5]), s);
    ctx.fillCircle(cx - s * 0.07, cy - s * 0.17, s * 0.04); ctx.fillCircle(cx + s * 0.07, cy - s * 0.17, s * 0.04);
  } else if (kind === 'tent') {
    shadowPoly(ctx, u([0.14,0.86, 0.5,0.22, 0.86,0.86]), s);
    ctx.fillPolygon(u([0.44,0.86, 0.5,0.56, 0.56,0.86]));
    ctx.drawLine(cx, cy - s * 0.28, cx, cy - s * 0.42); ctx.fillPolygon(u([0.5,0.08, 0.66,0.12, 0.5,0.16]));
  } else if (kind === 'statue') {
    shadowPoly(ctx, u([0.3,0.92, 0.3,0.78, 0.7,0.78, 0.7,0.92]), s);
    shadowPoly(ctx, u([0.4,0.78, 0.42,0.4, 0.58,0.4, 0.6,0.78]), s);
    ctx.setColor('#FFFFFF'); ctx.fillCircle(cx, cy - s * 0.18, s * 0.09); ctx.setColor('#000000'); ctx.setLineWidth(2); ctx.drawCircle(cx, cy - s * 0.18, s * 0.09); ctx.setLineWidth(1);
    ctx.drawLine(cx + s * 0.08, cy - s * 0.04, cx + s * 0.2, cy - s * 0.24);
  }
  ctx.setColor('#000000');
}
// Banner with a region name, centred at (cx, cy).
function drawBanner(ctx, text, cx, cy, size) {
  ctx.setFont(size, 'bold');
  var m = ctx.measureText(text), w = m.width + size * 1.4, h = size + 10, x = cx - w / 2, y = cy - h / 2;
  var P = [x, y, x + w, y, x + w - size * 0.4, y + h / 2, x + w, y + h, x, y + h, x + size * 0.4, y + h / 2];
  ctx.setColor('#000000'); ctx.fillPolygon(P.map(function (v) { return v + 3; }));
  ctx.setColor('#FFFFFF'); ctx.fillPolygon(P); ctx.setColor('#000000'); outline(ctx, P, 2);
  ctx.fillText(text, cx - m.width / 2, y + 5);
}
module.exports.drawGround = drawGround;
module.exports.drawBiomeTerrain = drawBiomeTerrain;
module.exports.drawLandmark = drawLandmark;
module.exports.drawBanner = drawBanner;

// Torn map piece: a rolled scroll with a jagged torn edge.
function drawScroll(ctx, cx, cy, s) {
  var w = s * 0.7, h = s * 0.5, x = cx - w / 2, y = cy - h / 2;
  var P = [x, y, x + w, y, x + w * 0.92, y + h * 0.25, x + w, y + h * 0.5, x + w * 0.9, y + h * 0.75, x + w, y + h, x, y + h];
  shadowPoly(ctx, P, s);
  ctx.setLineWidth(Math.max(2, Math.round(s / 30)));
  ctx.drawLine(x + w * 0.15, y + h * 0.3, x + w * 0.5, y + h * 0.55); ctx.drawLine(x + w * 0.5, y + h * 0.55, x + w * 0.7, y + h * 0.35);
  ctx.setLineWidth(1);
  ctx.fillPolygon([x + w * 0.62, y + h * 0.6, x + w * 0.74, y + h * 0.72, x + w * 0.62, y + h * 0.84, x + w * 0.5, y + h * 0.72]);
  ctx.setColor('#000000'); ctx.fillRect(x - s * 0.04, y - s * 0.04, s * 0.08, h + s * 0.08);
}
module.exports.drawScroll = drawScroll;
