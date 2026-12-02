// Paper City icon — building skyline
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  ctx.setColor('#000000');
  ctx.setLineWidth(t);

  // Ground line
  var gy = Math.floor(h * 0.82);
  ctx.fillRect(Math.floor(w * 0.08), gy, Math.floor(w * 0.84), Math.max(2, Math.floor(s / 30)));

  // Three buildings of varying heights, filled
  var bw = Math.floor(s * 0.18);
  var gap = Math.floor(s * 0.04);
  var groupW = bw * 4 + gap * 3;
  var startX = Math.floor((w - groupW) / 2);

  var heights = [0.35, 0.55, 0.42, 0.28];
  for (var i = 0; i < 4; i++) {
    var bx = startX + i * (bw + gap);
    var bh = Math.floor(s * heights[i]);
    var by = gy - bh;
    ctx.strokeRect(bx, by, bw, bh);
    // Window grid
    ctx.setColor('#000000');
    var ws = Math.max(2, Math.floor(s / 24));
    var pad = Math.max(2, Math.floor(s / 30));
    for (var wy = by + pad; wy + ws <= by + bh - pad; wy += ws + pad) {
      for (var wx = bx + pad; wx + ws <= bx + bw - pad; wx += ws + pad) {
        ctx.fillRect(wx, wy, ws, ws);
      }
    }
    ctx.setColor('#000000');
  }
};
