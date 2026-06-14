module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = w / 2, cy = h / 2;
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 22));
  ctx.setColor('#000000');
  // Photo frame — thick outline
  var fw = S * 0.70, fh = S * 0.56;
  var fx = cx - fw / 2, fy = cy - fh / 2;
  ctx.setLineWidth(t);
  ctx.strokeRect(fx, fy, fw, fh);
  // Contents clipped inside the frame
  ctx.clip(fx + t, fy + t, fw - t * 2, fh - t * 2);
  // Sun
  ctx.fillCircle(fx + fw * 0.28, fy + fh * 0.32, S * 0.07);
  // Mountains — solid triangles read bold (vs 1px polylines)
  ctx.fillPolygon([fx + fw * 0.06, fy + fh, fx + fw * 0.44, fy + fh * 0.42, fx + fw * 0.78, fy + fh]);
  ctx.fillPolygon([fx + fw * 0.50, fy + fh, fx + fw * 0.80, fy + fh * 0.58, fx + fw * 1.02, fy + fh]);
  ctx.unclip();
  ctx.setLineWidth(1);
};
