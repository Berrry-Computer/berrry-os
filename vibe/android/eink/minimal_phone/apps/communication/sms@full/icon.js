module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 18));
  ctx.setColor('#000000');
  // Speech bubble — thick outline
  var bw = S * 0.74, bh = S * 0.52;
  var bx = cx - bw / 2, by = cy - bh / 2 - S * 0.04;
  ctx.setLineWidth(t);
  ctx.strokeRect(bx, by, bw, bh);
  // Tail — solid filled triangle (reads bolder than a 1px line)
  var tailX = bx + bw * 0.28;
  ctx.fillPolygon([tailX, by + bh - 1, tailX + bw * 0.20, by + bh - 1, tailX, by + bh + S * 0.16]);
  // Lines inside
  ctx.setLineWidth(1);
  ctx.fillRect(bx + bw * 0.16, by + bh * 0.33, bw * 0.68, t);
  ctx.fillRect(bx + bw * 0.16, by + bh * 0.60, bw * 0.46, t);
};
