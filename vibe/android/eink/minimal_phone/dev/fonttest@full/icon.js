// Type specimen: "Aa" over a baseline rule. (The second line used to be two
// box-drawing glyphs, which render as "??" wherever the fallback chain lacks
// them.)
module.exports = function(ctx, env) {
  var w = env.w, h = env.h;
  var s = Math.min(w, h);
  var t = Math.max(2, Math.floor(s / 25));
  ctx.setColor('#000000');
  var fs = Math.floor(s * 0.5);
  ctx.setFont(fs);
  var m = ctx.measureText('Aa');
  var gap = Math.round(s * 0.06);
  var tx = Math.round((w - m.width) / 2);
  var ty = Math.round((h - (fs + gap + t)) / 2);
  ctx.fillText('Aa', tx, ty);
  ctx.fillText('Aa', tx + 1, ty);
  ctx.fillRect(tx - Math.round(s * 0.04), ty + fs + gap, Math.round(m.width) + 1 + 2 * Math.round(s * 0.04), t);
};
