// Three Catan-style hex tiles meeting at a corner, with a settlement on the
// shared vertex: the board game read at a glance. Pixel-art hexes: the
// slanted edges are exact 1:2 slopes on whole pixels, so they step evenly.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  var a = Math.floor(s * 0.1) * 2;          // half-width, even
  var H = Math.round(a * 1.15);             // centre to top vertex
  var cx = Math.floor(w / 2), top = Math.floor(h / 2 - H * 0.75);
  function hex(hx, hy, aa, hh) {
    return [hx, hy - hh, hx + aa, hy - hh + aa / 2, hx + aa, hy + hh - aa / 2,
            hx, hy + hh, hx - aa, hy + hh - aa / 2, hx - aa, hy - hh + aa / 2];
  }
  var tiles = [[cx - a, top, 'solid'], [cx + a, top, 'token'], [cx, top + 2 * H - a / 2, 'plain']];
  for (var k = 0; k < tiles.length; k++) {
    var hx = tiles[k][0], hy = tiles[k][1], kind = tiles[k][2];
    ctx.setColor('#000000');
    ctx.fillPolygon(hex(hx, hy, a, H));
    if (kind === 'solid') continue;
    ctx.setColor('#ffffff');
    ctx.fillPolygon(hex(hx, hy, a - t, H - Math.round(t * 1.12)));
    ctx.setColor('#000000');
    if (kind === 'token') {
      ctx.fillCircle(hx, hy, Math.round(a * 0.4));
    } else {
      // A mountain at 45 degrees, low in the tile so it clears the settlement.
      var mb = hy + Math.round(H * 0.45), m = Math.round(a * 0.55);
      var p1 = Math.round(m * 0.9), d = Math.round(m * 0.3), u = Math.round(m * 0.15);
      var x1 = hx - m + p1, y1 = mb - p1;        // main peak
      var x2 = x1 + d, y2 = y1 + d;              // saddle
      var x3 = x2 + u, y3 = y2 - u;              // second peak
      ctx.fillPolygon([hx - m, mb, x1, y1, x2, y2, x3, y3, x3 + (mb - y3), mb]);
    }
  }
  // Settlement on the vertex all three tiles share, with a white halo. The
  // roof pitch is 45 degrees.
  var vx = cx, vy = top + H - a / 2, hs = Math.round(a * 0.3);
  function house(g) {
    var l = vx - hs - g, r = vx + hs + g, b = vy + hs + g, e = vy - Math.round(hs * 0.2) - g;
    return [l, b, l, e, vx, e - (hs + g), r, e, r, b];
  }
  ctx.setColor('#ffffff');
  ctx.fillPolygon(house(t));
  ctx.setColor('#000000');
  ctx.fillPolygon(house(0));
};
