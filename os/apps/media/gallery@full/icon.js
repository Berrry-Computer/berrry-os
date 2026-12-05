// Photo frame with a sun and two mountains. Whole-pixel coordinates; the
// mountain flanks are 45 degrees (run = rise) so they step evenly on a 1-bit
// panel.
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var cx = Math.floor(w / 2), cy = Math.floor(h / 2);
  var S = Math.min(w, h);
  var t = Math.max(2, Math.floor(S / 32));
  ctx.setColor(THEME.ink);
  // Photo frame — thick outline
  var fw = Math.round(S * 0.70), fh = Math.round(S * 0.56);
  var fx = cx - Math.floor(fw / 2), fy = cy - Math.floor(fh / 2);
  ctx.setLineWidth(t);
  ctx.strokeRect(fx, fy, fw, fh);
  // Contents clipped inside the frame
  ctx.clip(fx + t, fy + t, fw - t * 2, fh - t * 2);
  // Sun
  ctx.fillCircle(fx + Math.round(fw * 0.28), fy + Math.round(fh * 0.32), Math.round(S * 0.07));
  // Mountains — solid 45-degree triangles read bold (vs 1px polylines)
  var b = fy + fh;
  function peak(px, py) {
    var d = b - py;
    ctx.fillPolygon([px - d, b, px, py, px + d, b]);
  }
  peak(fx + Math.round(fw * 0.44), fy + Math.round(fh * 0.42));
  peak(fx + Math.round(fw * 0.80), fy + Math.round(fh * 0.58));
  ctx.unclip();
  ctx.setLineWidth(1);
};
