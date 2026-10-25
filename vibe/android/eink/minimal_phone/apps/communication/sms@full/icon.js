module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 22));
  ctx.setColor('#000000');
  // Speech bubble — thick outline
  var bw = Math.round(S * 0.74), bh = Math.round(S * 0.52);
  var bx = cx - Math.floor(bw / 2), by = cy - Math.floor(bh / 2) - Math.round(S * 0.04);
  ctx.setLineWidth(t);
  ctx.strokeRect(bx, by, bw, bh);
  // Tail — solid filled triangle (reads bolder than a 1px line), 45-degree edge
  var tailX = bx + Math.round(bw * 0.28), tl = Math.round(S * 0.16);
  ctx.fillPolygon([tailX, by + bh - t, tailX + tl + t, by + bh - t, tailX, by + bh + tl]);
  // Lines inside
  ctx.setLineWidth(1);
  var lx = bx + Math.round(bw * 0.16);
  ctx.fillRect(lx, by + Math.round(bh * 0.33), Math.round(bw * 0.68), t);
  ctx.fillRect(lx, by + Math.round(bh * 0.60), Math.round(bw * 0.46), t);
};
